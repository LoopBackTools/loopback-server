import { BUILD_HEADER, RELOAD_CODE, REVISION_HEADER, upgradeReply } from "@loopbacktools/contract";
import { openApiDocument } from "@loopbacktools/contract/document";
import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Result } from "effect";
import { type Context, Hono } from "hono";
import { RegExpRouter } from "hono/router/reg-exp-router";
import { unwrapTicket, uploadPath } from "./addresses.ts";
import type { EdgeCall } from "./call.ts";
import { cors } from "./cors.ts";
import { callFor, type Deployment } from "./deployment.ts";
import { registerRoutes } from "./generated/app.gen.ts";
import type { AppEnv, RouteDeps } from "./generated/runtime.gen.ts";
import { handlersFor } from "./handlers.ts";
import { llmsTxt } from "./llms.ts";
import type { Admitted, EdgeEnv, Refusal } from "./ports.ts";
import { problem, Refused } from "./problems.ts";
import { answerUnhandled, edgeRuntime, noCore, run } from "./run.ts";
import { forwardUpgrade, offeredTicket, ticketRefused } from "./sockets.ts";
import { feedFor, revisionOf } from "./upgrades.ts";
import { VERSION } from "../log/generated/version.gen.ts";

declare module "./generated/runtime.gen.ts" {
	interface AppEnv {
		readonly Bindings: EdgeEnv;
		readonly Variables: {
			readonly requestId: string;
			/** The deployment the request is served from: its ports, read from its environment. */
			readonly deployment: Deployment;
			/** Who the gate, and the deployment after it, let in. */
			readonly admitted?: Admitted;
			/** Why the deployment refused them new asks, when it did: their other calls are served. */
			readonly refusedNewAsks?: Refusal;
		};
	}
}

/**
 * The contract's document, naming the release that serves it, so a deployment can be checked from
 * outside. Serialised once, when the module loads.
 */
const DOCUMENT = JSON.stringify({
	...openApiDocument,
	info: { ...openApiDocument.info, version: VERSION },
});

/** Where a person replies to an ask: the one request a page on an older revision writes in an older shape. */
const REPLY_PATH = /^\/api\/v1\/asks\/[^/]+\/reply$/;

/**
 * A reply a page on an older revision of the contract wrote, upgraded to this one in place, before
 * the route reads it: an answer to the one question an ask held then becomes the answer to question
 * 1. A body that isn't JSON, or that needs nothing, goes on as it came, for the route to judge.
 */
const upgradeReplyBody = async (c: Context<AppEnv>, revision: number) => {
	if (c.req.method !== "POST" || !REPLY_PATH.test(c.req.path) || c.req.raw.body === null) return;
	const text = await c.req.raw.text();
	let body = text;
	try {
		const written: unknown = JSON.parse(text);
		const upgraded = upgradeReply(written, revision);
		if (upgraded !== written) body = JSON.stringify(upgraded);
	} catch {
		// Not JSON: the route refuses it as it would any other.
	}
	const headers = new Headers(c.req.raw.headers);
	headers.delete("Content-Length");
	c.req.raw = new Request(c.req.raw, { method: "POST", body, headers });
};

/** Where the MCP endpoint's protected resource metadata is (RFC 9728): the well-known path, then its path. */
const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

/**
 * What anyone may cache for a while: the same for every caller, and changed only by a deploy. Every
 * other answer is someone's own, or a refusal, and is never stored.
 */
const PUBLIC_DOCUMENTS: ReadonlySet<string> = new Set([
	"/api/v1/openapi.json",
	"/llms.txt",
	RESOURCE_METADATA_PATH,
	`${RESOURCE_METADATA_PATH}/mcp`,
]);

/**
 * A refused request's 401. When the gate takes credentials from an authorization server, the
 * challenge says where its protected resource metadata is, so an MCP client can go and sign in.
 */
const unauthorized = (message: string, resourceMetadata?: string) =>
	Response.json(problem("auth.unauthorized", message), {
		status: 401,
		headers: {
			"WWW-Authenticate":
				resourceMetadata === undefined
					? 'Bearer realm="loopback"'
					: `Bearer realm="loopback", resource_metadata="${resourceMetadata}"`,
		},
	});

/** Who a request is from, or the 401 its refusal is answered with. */
const authenticate = (c: Context<AppEnv>) => {
	const { gate } = c.get("deployment");
	return run(
		edgeRuntime,
		c.req.raw.signal,
		c.get("requestId"),
		gate.authenticate(c.req.raw).pipe(
			Effect.catchTag("Unauthorized", (refused) =>
				Effect.flatMap(gate.authorizationServers, (servers) =>
					Effect.fail(
						unauthorized(
							refused.reason,
							servers.length === 0
								? undefined
								: `${new URL(c.req.url).origin}${RESOURCE_METADATA_PATH}/mcp`,
						),
					),
				),
			),
			Effect.result,
		),
	);
};

/** The deployment's last word on a caller the gate let in: why it turns them away, if it does. */
const admit = (c: Context<AppEnv>, admitted: Admitted): Promise<Refusal | undefined> =>
	c.get("deployment").admit?.(admitted, c.req.raw) ?? Promise.resolve(undefined);

/**
 * Admits a route's caller: the refusal a route answers before it runs, which is a refusal of all,
 * if the deployment turns them away from every call. A refusal of new asks is kept on the request
 * instead, and the route is served: an operation that would open a new ask answers it.
 */
const admitRoute = async (c: Context<AppEnv>, admitted: Admitted): Promise<Refusal | undefined> => {
	const refused = await admit(c, admitted);
	if (refused?.kind !== "new asks") return refused;
	c.set("refusedNewAsks", refused);
	return undefined;
};

/**
 * A refusal, as a route answers it: its problem, at its status, with when to try again when it says.
 * `Retry-After` takes whole seconds, so a fraction is rounded up.
 */
const refusedWith = ({ status, code, message, retryAfterSeconds }: Refusal) =>
	Response.json(problem(code, message), {
		status,
		headers:
			retryAfterSeconds === undefined
				? {}
				: { "Retry-After": String(Math.ceil(retryAfterSeconds)) },
	});

const authorizationServers = (c: Context<AppEnv>) =>
	run(
		edgeRuntime,
		c.req.raw.signal,
		c.get("requestId"),
		c.get("deployment").gate.authorizationServers,
	);

/**
 * This request's call, for the caller the gate let in, or for no one, with why the deployment
 * refused them new asks, if it did.
 */
const callOf = (c: Context<AppEnv>, admitted: Admitted | null): EdgeCall => {
	const call = callFor(
		c.get("deployment"),
		c.req.raw,
		{
			requestId: c.get("requestId"),
			waitUntil: (promise) => c.executionCtx.waitUntil(promise),
		},
		admitted,
	);
	const refusedNewAsks = c.get("refusedNewAsks");
	return admitted === null || refusedNewAsks === undefined ? call : { ...call, refusedNewAsks };
};

const deps: RouteDeps<AppEnv, EdgeCall> = {
	authorize: (requirements) => async (c, next) => {
		// Every gated operation asks for a bearer token and nothing else; the gate decides what one is.
		if (!requirements.some((requirement) => "BearerAuth" in requirement)) {
			return unauthorized("This operation accepts no credentials Loopback can check.");
		}
		const admitted = await authenticate(c);
		if (Result.isFailure(admitted)) return admitted.failure;
		const refused = await admitRoute(c, admitted.success);
		if (refused !== undefined) return refusedWith(refused);
		c.set("admitted", admitted.success);
		await next();
		return undefined;
	},
	context: (c, authentication) => {
		if (authentication === "none") return callOf(c, null);
		const admitted = c.get("admitted");
		return admitted === undefined ? null : callOf(c, admitted);
	},
	noContext: () => unauthorized("A bearer token is required."),
	notAcceptable: (c, offered) =>
		c.json(problem("request.not_acceptable", `This responds with ${offered.join(", ")}.`), 406),
	invalid: (result, c) =>
		result.success
			? undefined
			: c.json(problem("request.invalid", "The request does not match the API contract."), 400),
};

/**
 * The edge's surface: the contract's routes, the event socket, the MCP endpoint agents connect to,
 * and the documents that describe them, each in front of the workspace's core. Built once; each
 * request is served from the deployment its environment reads as.
 */
export const makeApp = (deploymentOf: (env: EdgeEnv) => Deployment) => {
	const app = new Hono<AppEnv>({ router: new RegExpRouter() });

	// Middleware before `registerRoutes`: Hono applies it only to routes registered after it.
	app.use(async (c, next) => {
		c.set("requestId", c.req.header("cf-ray") ?? crypto.randomUUID());
		await next();
		// An upload answered without its body read, as a refusal is, would hold its connection open
		// to the end of the body. A body the core took is locked, and is left to it. The cancel is not
		// waited for: a source's cancel may be slow, and the answer is ready.
		const { body } = c.req.raw;
		if (c.req.method === "PUT" && c.req.path.startsWith("/api/v1/uploads/") && body !== null) {
			if (!body.locked) c.executionCtx.waitUntil(body.cancel().catch(() => undefined));
		}
	});
	// Nothing the edge answers is to be sniffed as another type, and only the public documents are
	// cached. Everything names the code that answered, so a client can tell when Loopback has been
	// updated under it. A WebSocket's 101 is the space's own response, and is left as it is.
	app.use(async (c, next) => {
		await next();
		if (c.res.status === 101) return;
		// A response the core sent through the binding, as a refused socket is, can't have its headers
		// changed, so each answer is one of the edge's own.
		c.res = new Response(c.res.body, c.res);
		c.res.headers.set("X-Content-Type-Options", "nosniff");
		c.res.headers.set("Referrer-Policy", "no-referrer");
		c.res.headers.set(
			"Cache-Control",
			c.res.status === 200 && PUBLIC_DOCUMENTS.has(c.req.path) ? "public, max-age=300" : "no-store",
		);
		c.res.headers.set(REVISION_HEADER, String(REVISION));
		const build = c.env.CF_VERSION_METADATA?.timestamp;
		if (build !== undefined) c.res.headers.set(BUILD_HEADER, build);
	});
	app.use(async (c, next) => {
		c.set("deployment", deploymentOf(c.env));
		await next();
	});
	// A browser client on the inbox's origin, when that is not the edge's own.
	app.use("/api/v1/*", cors);
	// A client writing a later revision of the contract than this code reads is from newer code, as a
	// page loaded before a rollback is: it is refused before anything runs, and reloads onto this code.
	// One writing an earlier revision is from older code, as a page loaded before a deploy is: what it
	// writes is upgraded to this revision before anything reads it. One that names no revision is
	// taken to write this one.
	app.use(async (c, next) => {
		const revision = Number(c.req.header(REVISION_HEADER));
		if (revision > REVISION) {
			return c.json(
				problem(
					RELOAD_CODE,
					"This is from a newer version of Loopback than the server. Reload it.",
				),
				409,
			);
		}
		if (Number.isInteger(revision) && revision < REVISION) await upgradeReplyBody(c, revision);
		await next();
		return undefined;
	});
	// A refused ask is the deployment's answer, at a status no operation declares, and not a failure.
	app.onError((error, c) =>
		error instanceof Refused
			? refusedWith(error.refusal)
			: answerUnhandled(error, c.get("requestId")),
	);
	app.notFound((c) => c.json(problem("not_found", "No such route."), 404));

	app.get("/api/v1/openapi.json", (c) =>
		c.body(DOCUMENT, 200, { "Content-Type": "application/json" }),
	);

	// Protected resource metadata for the MCP endpoint, when the gate takes credentials from an
	// authorization server: clients find it at the well-known path or under it, by the resource's path.
	const protectedResource = async (c: Context<AppEnv>) => {
		const servers = await authorizationServers(c);
		if (servers.length === 0) return c.json(problem("not_found", "No such route."), 404);
		return c.json({
			resource: `${new URL(c.req.url).origin}/mcp`,
			authorization_servers: servers,
			bearer_methods_supported: ["header"],
			resource_name: "Loopback",
		});
	};
	app.get(RESOURCE_METADATA_PATH, protectedResource);
	app.get(`${RESOURCE_METADATA_PATH}/mcp`, protectedResource);

	// How an agent connects itself and uses Loopback, for the way this deployment's agents sign in,
	// and where its person's inbox is.
	app.get("/llms.txt", async (c) => {
		const servers = await authorizationServers(c);
		const { origin } = new URL(c.req.url);
		return c.text(
			llmsTxt(
				origin,
				servers.length === 0 ? "token" : "oauth",
				c.get("deployment").inbox.home(origin),
			),
		);
	});

	// A caller naming revision 3 or older asks for an event ticket naming no feed, and means its own
	// (`feedFor`). It is named here, before the contract's validator, which requires one from
	// revision 4. The request is rebuilt with it; issuing a ticket waits on nothing, so its signal is
	// not needed.
	app.use("/api/v1/events/tickets", async (c, next) => {
		if (c.req.method === "POST" && c.req.query("feed") === undefined) {
			const feed = feedFor(null, revisionOf(c.req.raw));
			if (feed !== undefined) {
				const url = new URL(c.req.url);
				url.searchParams.set("feed", feed);
				c.req.raw = new Request(url, c.req.raw);
			}
		}
		await next();
	});

	app.get("/api/v1/events", async (c) => {
		if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
			return c.json(problem("events.upgrade_required", "Connect with a WebSocket."), 426);
		}
		// A browser's one-time pass: its workspace picks the core, which spends the rest.
		const offered = offeredTicket(c.req.raw);
		if (offered !== undefined) {
			const ticket = unwrapTicket(offered);
			if (ticket === undefined) return ticketRefused("The event ticket is not valid.");
			// A workspace with no core holds no ticket: refused as a ticket that isn't any core's is.
			try {
				const core = await callOf(c, null).core(ticket.workspace);
				return await forwardUpgrade(core, c.req.raw, ticket.ticket);
			} catch (error) {
				if (noCore(error) === undefined) throw error;
				return ticketRefused("The event ticket is not valid.");
			}
		}
		// A client the gate lets in by its header is issued a ticket for the feed it names, `?feed=`,
		// spent at once. One naming revision 3 or older names none, and follows its own.
		const admitted = await authenticate(c);
		if (Result.isFailure(admitted)) {
			return admitted.failure.status === 401
				? ticketRefused("A bearer token or an event ticket is required.")
				: admitted.failure;
		}
		const refused = await admitRoute(c, admitted.success);
		if (refused !== undefined) return refusedWith(refused);
		const feed = feedFor(c.req.query("feed") ?? null, revisionOf(c.req.raw));
		if (feed === undefined) {
			return c.json(
				problem("events.feed_required", "Name the feed to follow: feed=own or feed=workspace."),
				400,
			);
		}
		const call = callOf(c, admitted.success);
		const core = await call.core(admitted.success.access.workspace);
		const issued = await core.EventTickets_issue(call.caller, { feed });
		if (issued.status !== 201) return ticketRefused(issued.body.message);
		return forwardUpgrade(core, c.req.raw, issued.body.ticket);
	});

	// The agent's tools, over MCP, for a caller the gate let in. One the deployment turns away is
	// still served, so its agent stays connected: each tool call the refusal covers is told why, as a
	// tool error the agent reads, where refusing the request would only drop its connection.
	app.all("/mcp", async (c) => {
		const admitted = await authenticate(c);
		if (Result.isFailure(admitted)) return admitted.failure;
		const refused = await admit(c, admitted.success);
		return c
			.get("deployment")
			.mcp(c.req.raw, { ...callOf(c, admitted.success), access: admitted.success.access }, refused);
	});

	// A revision 2 upload address, `/uploads/<spaceId>/<token>`, names no workspace. It is read as the
	// workspace of the space's own name, as a revision 2 deployment routed it, and goes on as the
	// revision 3 address it is.
	app.put("/api/v1/uploads/:spaceId/:token", (c) => {
		const spaceId = c.req.param("spaceId");
		const url = new URL(c.req.url);
		url.pathname = uploadPath({ workspace: spaceId, spaceId, token: c.req.param("token") });
		return app.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
	});

	return registerRoutes(app, handlersFor, deps);
};
