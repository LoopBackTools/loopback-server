import {
	answeredRevision,
	BUILD_HEADER,
	EDGE_ROUTES,
	NO_ROUTE,
	problem,
	RELOAD_CODE,
	REVISION_HEADER,
	SOCKET_LASTS_HEADER,
	UPGRADE_REQUIRED,
	writeRevision,
} from "@loopbacktools/contract";
import type { AnsweredRevision, Problem, ServedRevisions } from "@loopbacktools/contract";
import { openApiDocument } from "@loopbacktools/contract/document";
import { Effect, Predicate, Result } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";
import { RegExpRouter } from "hono/router/reg-exp-router";
import { UPLOADS_PATH, unwrapTicket } from "./addresses.ts";
import { takeIn } from "./bodies.ts";
import type { EdgeCall } from "./call.ts";
import { API_CORS, cors, mountCors } from "./cors.ts";
import type { Deployment } from "./deployment.ts";
import type { MountHttp } from "./mount.ts";
import { registerRoutes } from "./generated/app.gen.ts";
import type { AppEnv, RouteDeps } from "./generated/runtime.gen.ts";
import { handlersFor } from "./handlers.ts";
import { llmsTxt } from "./llms.ts";
import { Unauthorized } from "./ports.ts";
import type { Admitted, EdgeEnv, Refusal, RequestScope } from "./ports.ts";
import { Refused } from "./problems.ts";
import { answerUnhandled, edgeRuntime, noCore, run, turnedAway } from "./run.ts";
import {
	bearerRefused,
	forwardUpgrade,
	offeredTicket,
	socketUntil,
	ticketRefused,
	ticketUpgrade,
} from "./sockets.ts";
import { VERSION } from "../log/generated/version.gen.ts";
import { buildOf } from "../restart.ts";

declare module "./generated/runtime.gen.ts" {
	interface AppEnv {
		readonly Bindings: EdgeEnv;
		readonly Variables: {
			readonly requestId: string;
			/** The mount whose paths take the request's, by its name, when one's do. */
			readonly mount?: string;
			/** Whether that mount takes the request's body itself, as it comes (`Mount.streams`). */
			readonly streams?: true;
			/** What the edge makes of the revision of the inbox's contract the request names. */
			readonly revision: AnsweredRevision;
			/** The deployment the request is served from: its ports, read from its environment. */
			readonly deployment: Deployment;
			/** Who the gate, and the deployment after it, let in. */
			readonly admitted?: Admitted;
			/**
			 * Why the deployment refused them new asks, when it did, or all, on the route of a hook
			 * that puts a decision to the person: their other calls are served.
			 */
			readonly refusedNewAsks?: Refusal;
			/** Why the deployment refused them all, on the route of a hook that only tells. */
			readonly refusedAll?: Refusal;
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

/**
 * What anyone may cache for a while: the same for every caller, and changed only by a deploy. Every
 * other answer is someone's own, or a refusal, and is never stored.
 */
const PUBLIC_DOCUMENTS: ReadonlySet<string> = new Set([
	EDGE_ROUTES.openApi,
	EDGE_ROUTES.llmsTxt,
	EDGE_ROUTES.resourceMetadata,
	EDGE_ROUTES.mcpResourceMetadata,
]);

/**
 * The paths the edge's own routes take, as `run_worker_first` patterns: the contract's API, with the
 * event socket and the OpenAPI document under it, the MCP server, `/llms.txt` and the MCP server's
 * protected resource metadata, each where the contract says (`EDGE_ROUTES`). The edge a deployment
 * makes serves these and its mounts' paths (`EdgePaths`).
 */
export const OWN_PATHS: ReadonlyArray<string> = [
	`${EDGE_ROUTES.api}/*`,
	EDGE_ROUTES.mcp,
	EDGE_ROUTES.llmsTxt,
	EDGE_ROUTES.resourceMetadata,
	EDGE_ROUTES.mcpResourceMetadata,
];

/**
 * A refused request's 401, with the challenge the gate named for it, or the edge's own `Bearer` one.
 * When the gate takes credentials from an authorization server, that says where its protected
 * resource metadata is, so an MCP client can go and sign in.
 */
const unauthorized = (message: string, resourceMetadata?: string, challenge?: string) =>
	Response.json(problem("auth.unauthorized", message), {
		status: 401,
		headers: {
			"WWW-Authenticate":
				challenge ??
				(resourceMetadata === undefined
					? 'Bearer realm="loopback"'
					: `Bearer realm="loopback", resource_metadata="${resourceMetadata}"`),
		},
	});

/**
 * The 401 a caller is answered whom the gate refuses, or who is no longer let in as their call goes on
 * (`turnedAway`): the reason, with the challenge named for it, or the edge's own.
 */
const refusedBy = (c: Context<AppEnv>, { reason, challenge }: Unauthorized) =>
	Effect.map(c.get("deployment").gate.authorizationServers, (servers) =>
		unauthorized(
			reason,
			servers.length === 0
				? undefined
				: `${new URL(c.req.url).origin}${EDGE_ROUTES.mcpResourceMetadata}`,
			challenge,
		),
	);

/** What a caller is told whose credential is for one mount alone, at any other path. */
const ONLY_THERE = "The token is for another part of Loopback than this.";

/**
 * Who a request is from, or the 401 its refusal is answered with. A credential for one mount alone
 * (`Admitted.only`) is refused at every other path, as one that has run out is (`stillIn`), with the
 * challenge the gate named for it: the inbox's API, its event socket, `/mcp`, and every other mount's
 * paths, as each asks here.
 */
const authenticate = (c: Context<AppEnv>) => {
	const { gate } = c.get("deployment");

	return run(
		edgeRuntime,
		c.req.raw.signal,
		c.get("requestId"),
		gate.authenticate(c.req.raw).pipe(
			Effect.flatMap((admitted) =>
				admitted.only === undefined || admitted.only === c.get("mount")
					? Effect.succeed(admitted)
					: Effect.fail(
							new Unauthorized(
								admitted.challenge === undefined
									? { reason: ONLY_THERE }
									: { reason: ONLY_THERE, challenge: admitted.challenge },
							),
						),
			),
			Effect.catchTag("Unauthorized", (refused) =>
				Effect.flatMap(refusedBy(c, refused), Effect.fail),
			),
			Effect.result,
		),
	);
};

/** What a request offers the deployment and its mounts: a way to do work after the answer, and its id. */
const scopeOf = (c: Context<AppEnv>): RequestScope => ({
	requestId: c.get("requestId"),
	waitUntil: (promise) => c.executionCtx.waitUntil(promise),
});

/** The deployment's last word on a caller the gate let in: why it turns them away, if it does. */
const admit = (c: Context<AppEnv>, admitted: Admitted): Promise<Refusal | undefined> =>
	c.get("deployment").admit?.(admitted, c.req.raw, scopeOf(c)) ?? Promise.resolve(undefined);

/**
 * The hooks' routes, which a refusal of all still serves, as a hook shows a refusal in the terminal
 * as its error: those that put a decision to the person, plan mode's plan (`review_plan`) and a tool
 * call's permission (`ask_permission`), as a refusal of new asks does, so a call that would open a
 * new ask is answered no decision and Claude Code's own prompt decides; and those that only tell,
 * an auto-mode block (`permission_denied`), a turn's end (`terminal_answered`) and a session's
 * project (`session_project`), with nothing, which no core hears of.
 */
const HOOKS_UNDER_ALL: ReadonlyMap<string, "new asks" | "nothing"> = new Map([
	[`${EDGE_ROUTES.api}/agent/plans`, "new asks"],
	[`${EDGE_ROUTES.api}/agent/permissions`, "new asks"],
	[`${EDGE_ROUTES.api}/agent/denials`, "nothing"],
	[`${EDGE_ROUTES.api}/agent/terminal`, "nothing"],
	[`${EDGE_ROUTES.api}/agent/projects`, "nothing"],
]);

/**
 * Admits a route's caller: the refusal a route answers before it runs, which is a refusal of all,
 * if the deployment turns them away from every call, but for the hooks' routes (`HOOKS_UNDER_ALL`).
 * A refusal of new asks, and a refusal of all on those routes, is kept on the request instead, and
 * the route is served: an operation that would open a new ask answers it, as `open_inbox` does, and
 * a hook that only tells answers nothing.
 */
const admitRoute = async (c: Context<AppEnv>, admitted: Admitted): Promise<Refusal | undefined> => {
	const refused = await admit(c, admitted);

	if (refused === undefined) {
		return undefined;
	}

	switch (refused.kind === "new asks" ? "new asks" : HOOKS_UNDER_ALL.get(c.req.path)) {
		case "new asks":
			c.set("refusedNewAsks", refused);

			return undefined;
		case "nothing":
			c.set("refusedAll", refused);

			return undefined;
		case undefined:
			return refused;
	}
};

/**
 * A refusal, as a route answers it: its problem, with the deployment's own code, at its status, with
 * when to try again when it says. `Retry-After` takes whole seconds, so a fraction is rounded up.
 */
const refusedWith = ({ status, code, message, retryAfterSeconds }: Refusal) =>
	Response.json({ code, message } satisfies Problem, {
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
 * refused them new asks, or all on a hook's route that only tells, if it did. It is made once the
 * request's body is in, as `Deployment.call` asks: a generated route asks for its context after it has
 * read and checked what it was sent.
 */
const callOf = (c: Context<AppEnv>, admitted: Admitted | null): EdgeCall => {
	const call = c.get("deployment").call(c.req.raw, scopeOf(c), admitted, c.get("revision").says);

	if (admitted === null) {
		return call;
	}

	// Admission keeps one of the two, or neither.
	const refusedNewAsks = c.get("refusedNewAsks");

	if (refusedNewAsks !== undefined) {
		return { ...call, refusedNewAsks };
	}

	const refusedAll = c.get("refusedAll");

	return refusedAll === undefined ? call : { ...call, refusedAll };
};

/**
 * Takes in this request's body (`takeIn`), and puts the request with it in memory in the place of the
 * one that came, as Hono's own body limit does, for whatever reads it next. The refusal to answer
 * with when the body is too large, too slow or broken off; otherwise nothing.
 */
const takeBody = async (c: Context<AppEnv>): Promise<Response | undefined> => {
	const taken = await takeIn(c.req.raw, c.get("deployment").bodyMs);

	if ("refused" in taken) {
		return c.json(problem("request.invalid", taken.refused.message), taken.refused.status);
	}

	c.req.raw = taken.request;

	return undefined;
};

const deps: RouteDeps<AppEnv, EdgeCall> = {
	authorize: (requirements) => async (c, next) => {
		// Every gated operation asks for a bearer token and nothing else; the gate decides what one is.
		if (!requirements.some((requirement) => "BearerAuth" in requirement)) {
			return unauthorized("This operation accepts no credentials Loopback can check.");
		}

		const admitted = await authenticate(c);

		if (Result.isFailure(admitted)) {
			return admitted.failure;
		}

		const refused = await admitRoute(c, admitted.success);

		if (refused !== undefined) {
			return refusedWith(refused);
		}

		// Only now, so nobody the gate or the deployment turns away has a body read. An upload asks for
		// no bearer token, so it never comes through here: its body stays a stream.
		const unread = await takeBody(c);

		if (unread !== undefined) {
			return unread;
		}

		c.set("admitted", admitted.success);
		await next();

		return undefined;
	},
	context: (c, authentication) => {
		if (authentication === "none") {
			return callOf(c, null);
		}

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

// Protected resource metadata for the MCP endpoint, when the gate takes credentials from an
// authorization server: clients find it at the well-known path or under it, by the resource's path.
const protectedResource = async (c: Context<AppEnv>) => {
	const servers = await authorizationServers(c);

	if (servers.length === 0) {
		return c.json(NO_ROUTE, 404);
	}

	return c.json({
		resource: `${new URL(c.req.url).origin}${EDGE_ROUTES.mcp}`,
		authorization_servers: servers,
		bearer_methods_supported: ["header"],
		resource_name: "Loopback",
	});
};

/** A Ray ID as Cloudflare writes one: sixteen hex digits, then the data center's three letters. */
const RAY = /^[0-9a-f]{16}-[A-Z]{3}$/;

/**
 * The request's Ray ID, which every edge line and incident names it by, when its `CF-Ray` is shaped
 * as Cloudflare writes one; otherwise none. A client can send the header itself, and what it wrote
 * would then be on every line of the request and quoted back in its incident, so anything else is
 * never taken for the request's id.
 */
const rayOf = (header: string | undefined): string | undefined =>
	header !== undefined && RAY.test(header) ? header : undefined;

/**
 * The edge's surface: the contract's routes, the event socket, the MCP endpoint agents connect to,
 * and the documents that describe them, each in front of the workspace's core, and each mount's
 * paths, `mountAt` naming the mount whose paths take a path (`EdgePaths`), with the headers each
 * mount's paths speak and the bodies it takes as they come, by its name (`mountHttp`), and
 * `revisions`, those of the inbox's contract it serves. Built once; each request is served from the
 * deployment its environment reads as.
 */
export const appOf = (
	deploymentOf: (env: EdgeEnv) => Deployment,
	mountAt: (pathname: string) => string | undefined,
	mounts: ReadonlyMap<string, MountHttp>,
	revisions: ServedRevisions,
) => {
	const app = new Hono<AppEnv>({ router: new RegExpRouter() });

	// Each mount's CORS, by its name, for the headers its paths speak.
	const mountsCors = new Map([...mounts].map(([mount, http]) => [mount, cors(mountCors(http))]));

	// Middleware before `registerRoutes`: Hono applies it only to routes registered after it.
	app.use(async (c, next) => {
		c.set("requestId", rayOf(c.req.header("cf-ray")) ?? crypto.randomUUID());
		// Decided once, before anything else runs: whether the client is served, and the revision every
		// answer to it says, so no two of them can disagree.
		c.set("revision", answeredRevision(c.req.header(REVISION_HEADER), revisions));
		// Which mount's path this is, if any's, and whether it takes the body as it comes, read once:
		// every middleware after asks it.
		const mount = mountAt(c.req.path);

		if (mount !== undefined) {
			c.set("mount", mount);

			if (mounts.get(mount)?.streams?.(c.req.method, c.req.path) === true) {
				c.set("streams", true);
			}
		}

		await next();
		// A body handed on unread, an upload's or one a mount takes as it comes, answered without being
		// read, as a refusal is, would hold its connection open to the end of the body. A body the core
		// or the mount took is locked, and is left to it. The cancel is not waited for: a source's
		// cancel may be slow, and the answer is ready.
		const { body } = c.req.raw;
		const upload = c.req.method === "PUT" && c.req.path.startsWith(`${UPLOADS_PATH}/`);

		if ((upload || c.get("streams") === true) && body !== null) {
			if (!body.locked) {
				c.executionCtx.waitUntil(body.cancel().catch(() => undefined));
			}
		}
	});
	// Nothing the edge answers is to be sniffed as another type, and only the public documents are
	// cached. Every answer names the code that answered, so a client can tell when it has been updated
	// under it: an answer to the inbox's paths the revision it answers the client in and the inbox's
	// build, and one to a mount's paths the headers the mount declares (`Mount.headers`), as its paths
	// speak a contract of their own: the mount's own answers and the edge's alike, its 401, 404, 500
	// and 503 among them. A WebSocket's 101 is the space's own response, or a mount's, and is left as
	// it is.
	app.use(async (c, next) => {
		await next();

		if (c.res.status === 101) {
			return;
		}

		// A response the core sent through the binding, as a refused socket is, can't have its headers
		// changed, so each answer is one of the edge's own.
		c.res = new Response(c.res.body, c.res);
		c.res.headers.set("X-Content-Type-Options", "nosniff");
		c.res.headers.set("Referrer-Policy", "no-referrer");
		c.res.headers.set(
			"Cache-Control",
			c.res.status === 200 && PUBLIC_DOCUMENTS.has(c.req.path) ? "public, max-age=300" : "no-store",
		);

		const mount = c.get("mount");

		if (mount !== undefined) {
			for (const [header, value] of Object.entries(mounts.get(mount)?.headers ?? {})) {
				c.res.headers.set(
					header,
					Predicate.isString(value)
						? value
						: writeRevision(answeredRevision(c.req.header(header), value).says),
				);
			}

			return;
		}

		c.res.headers.set(REVISION_HEADER, writeRevision(c.get("revision").says));
		const build = buildOf(c.env);

		if (build !== undefined) {
			c.res.headers.set(BUILD_HEADER, build);
		}
	});
	app.use(async (c, next) => {
		c.set("deployment", deploymentOf(c.env));
		await next();
	});
	// A browser client on the inbox's origin, when that is not the edge's own: of the API, and of a
	// mount's paths, which it calls as it calls the API.
	app.use(`${EDGE_ROUTES.api}/*`, cors(API_CORS));
	app.use(async (c, next) => {
		const mount = c.get("mount");
		const own = mount === undefined ? undefined : mountsCors.get(mount);

		return own === undefined ? next() : own(c, next);
	});
	// A client naming a revision of the contract this code doesn't serve, as a page loaded before a
	// rollback does, is refused before anything runs, and reloads onto this code. One naming an older
	// revision that is still served is served as any other: an installed app can't reload. One that
	// names none is taken to write the latest. A mount's paths speak a contract of their own, whose
	// revisions are the mount's to check.
	app.use(async (c, next) => {
		if (c.get("mount") === undefined && !c.get("revision").served) {
			return c.json(
				problem(
					RELOAD_CODE,
					"This is from another version of Loopback than the server. Reload it.",
				),
				409,
			);
		}

		await next();

		return undefined;
	});

	// A ticket's answer, a feed's or a room's, says how long its socket lasts.
	for (const tickets of ["/events/tickets", "/asks/:id/room"]) {
		app.post(`${EDGE_ROUTES.api}${tickets}`, async (c, next) => {
			await next();
			const admitted = c.get("admitted");
			const until = admitted === undefined ? null : socketUntil(admitted);

			if (c.res.status === 201 && until !== null) {
				const seconds = Math.max(0, Math.floor((until - Date.now()) / 1000));
				// In plain digits, however far off the end: `String` writes 1e21 and more with an exponent.
				c.res.headers.set(SOCKET_LASTS_HEADER, BigInt(seconds).toString());
			}
		});
	}

	// A refused ask is the deployment's answer, at a status no operation declares, and not a failure. Nor
	// is a caller no longer let in, who is answered as the gate answers one it refuses.
	app.onError(async (error, c) => {
		// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
		if (error instanceof Refused) {
			return refusedWith(error.refusal);
		}

		const requestId = c.get("requestId");
		const refused = turnedAway(error);

		if (refused === undefined) {
			return answerUnhandled(error, requestId);
		}

		try {
			return await run(edgeRuntime, c.req.raw.signal, requestId, refusedBy(c, refused));
		} catch (error_) {
			return answerUnhandled(error_, requestId);
		}
	});
	app.notFound((c) => c.json(NO_ROUTE, 404));

	app.get(EDGE_ROUTES.openApi, (c) =>
		c.body(DOCUMENT, 200, { "Content-Type": "application/json" }),
	);

	app.get(EDGE_ROUTES.resourceMetadata, protectedResource);
	app.get(EDGE_ROUTES.mcpResourceMetadata, protectedResource);

	// How an agent connects itself and uses Loopback, for the way this deployment's agents sign in,
	// and where its person's inbox is.
	app.get(EDGE_ROUTES.llmsTxt, async (c) => {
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

	app.get(EDGE_ROUTES.events, async (c) => {
		if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
			return c.json(UPGRADE_REQUIRED, 426);
		}

		// A browser's one-time pass: its workspace picks the core, which spends the rest.
		const offered = offeredTicket(c.req.raw);

		if (offered !== undefined) {
			const ticket = unwrapTicket(offered);

			if (ticket === undefined) {
				return ticketRefused();
			}

			// A workspace with no core holds no ticket: refused as a ticket that isn't any core's is.
			try {
				const call = callOf(c, null);
				const core = await call.core(ticket.workspace);

				return await forwardUpgrade(core, c.req.raw, ticket.ticket, call.build);
			} catch (error) {
				if (noCore(error) === undefined) {
					throw error;
				}

				return ticketRefused();
			}
		}

		// A client the gate lets in by its header is issued a ticket for the feed it names, `?feed=`,
		// spent at once.
		const admitted = await authenticate(c);

		if (Result.isFailure(admitted)) {
			return admitted.failure.status === 401
				? bearerRefused(
						problem("auth.unauthorized", "A bearer token or an event ticket is required."),
					)
				: admitted.failure;
		}

		const refused = await admitRoute(c, admitted.success);

		if (refused !== undefined) {
			return refusedWith(refused);
		}

		const feed = c.req.query("feed");

		if (feed !== "own" && feed !== "workspace") {
			return c.json(
				problem("events.feed_required", "Name the feed to follow: feed=own or feed=workspace."),
				400,
			);
		}

		const call = callOf(c, admitted.success);
		const core = await call.core(admitted.success.access.workspace);

		const issued = await core.EventTickets_issue(call.caller, { feed, until: socketUntil(call) });

		if (issued.status !== 201) {
			return bearerRefused(issued.body);
		}

		return forwardUpgrade(core, c.req.raw, issued.body.ticket, call.build);
	});

	// The agent's tools, over MCP, for a caller the gate let in, and each mount's part for a caller it
	// serves and offers it, after them: one connection serves them all. One the deployment turns away is still
	// served, so its agent stays connected: each inbox tool call the refusal covers is told why, as a
	// tool error the agent reads, where refusing the request would only drop its connection. Its
	// refusals are the inbox's: a mount's part is served as to any caller the mount serves. A
	// website's client is served none of the plugin's tools (`Admitted.website`).
	app.all(EDGE_ROUTES.mcp, async (c) => {
		const admitted = await authenticate(c);

		if (Result.isFailure(admitted)) {
			return admitted.failure;
		}

		const refused = await admit(c, admitted.success);
		const deployment = c.get("deployment");

		return deployment.mcp(
			c.req.raw,
			() => ({
				...callOf(c, admitted.success),
				access: admitted.success.access,
				website: admitted.success.website === true,
			}),
			refused,
			async (body) => {
				// All at once, as each may have to ask someone whom it serves.
				const parts = await Promise.all(
					[...deployment.mounts].map(async ([mount, { part }]) => ({
						mount,
						mcp: await part(admitted.success, scopeOf(c), body),
					})),
				);

				return parts.flatMap(({ mount, mcp }) => (mcp === undefined ? [] : [{ mount, mcp }]));
			},
		);
	});

	// Each mount's paths, for a caller the gate let in: one it refuses is answered the edge's 401, and
	// one the mount serves nothing, as a path no one serves, or as the mount says (`Mount.unserved`). The
	// deployment's admission isn't asked: its refusals are the inbox's. What a mount throws is answered as
	// what a route throws (`answerUnhandled`). Its body is taken in first, but where the mount takes it as it comes
	// (`Mount.streams`): then the mount is handed the request as it came. A browser's upgrade with a
	// ticket goes to a mount that opens its sockets (`Mount.opens`), and no gate is asked.
	app.use(async (c, next) => {
		const mount = c.get("mount");

		if (mount === undefined) {
			await next();

			return undefined;
		}

		const opens = c.get("deployment").opens.get(mount);
		const upgrade = opens === undefined ? undefined : ticketUpgrade(c.req.raw);

		if (opens !== undefined && upgrade !== undefined) {
			// A ticket the edge can't read and one whose workspace has no core are refused alike, as the
			// event socket refuses them, so a made-up ticket tells no one which workspaces there are.
			if (unwrapTicket(upgrade.ticket) === undefined) {
				return ticketRefused();
			}

			try {
				return await opens()(upgrade.ticket, upgrade.request, c.get("requestId"));
			} catch (error) {
				if (noCore(error) === undefined) {
					throw error;
				}

				return ticketRefused();
			}
		}

		const admitted = await authenticate(c);

		if (Result.isFailure(admitted)) {
			return admitted.failure;
		}

		const served = await c.get("deployment").mounts.get(mount)?.paths(admitted.success, scopeOf(c));

		if (served === undefined) {
			const { code, message } = mounts.get(mount)?.unserved ?? NO_ROUTE;

			return c.json({ code, message } satisfies Problem, 404);
		}

		if (c.get("streams") === true) {
			return served.fetch(c.req.raw);
		}

		return (await takeBody(c)) ?? served.fetch(c.req.raw);
	});

	return registerRoutes(app, handlersFor, deps);
};
