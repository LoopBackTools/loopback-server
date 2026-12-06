import { NotConfigured, RETRY_AFTER_SECONDS, RetryLater } from "@loopbacktools/server/edge";
import type { Admitted, Budgets, Gate } from "@loopbacktools/server/edge";
import { log, loggerLayer, SafeMessage } from "@loopbacktools/server/log";
import { Cause, Effect, Exit, ManagedRuntime, Result } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";
import { RegExpRouter } from "hono/router/reg-exp-router";
import {
	API_PATH,
	MCP_PATH,
	NO_ROUTE,
	PREFIX,
	problem,
	RESOURCE_METADATA,
} from "../contract/index.ts";
import { EVENTS, MESSAGES_EDGE } from "../log.ts";
import { registerRoutes } from "./generated/app.gen.ts";
import type { AppEnv, RouteDeps } from "./generated/runtime.gen.ts";
import { CoreDied, operations } from "./handlers.ts";
import type { MessagesCall } from "./handlers.ts";
import { openLive } from "./live.ts";
import type { MessagesCores, MessagesEnv, MessagesPorts, MessagesUnit } from "./ports.ts";
import { mcpOf, refusalText } from "./tools.ts";
import { waitOn } from "./waiting.ts";

/**
 * Messages' edge unit (`@loopbacktools/messages/edge`): the contract's routes under /messages/v1,
 * the live socket, and the Messages MCP server at /messages/mcp (./tools.ts), with MCP Events
 * (./events.ts), in front of the core of each caller's workspace, for any deployment to mount
 * in its own Worker (docs/architecture.md, "The ports"). The deployment's gate says who is calling,
 * as the server's edge takes one; each call goes to the core as that caller, and comes back as what
 * the core answered, or as its refusal, at its status, as JSON with its code (`refusalOf`). A caller
 * it refuses is answered 401 with the gate's challenge, which, when the gate takes credentials from
 * an authorization server, names the Messages MCP server's protected resource metadata (RFC 9728),
 * which the unit serves too, as the server's edge does for its own (packages/server/src/edge/http.ts).
 *
 * A request that died is answered as the server's edge answers one: a 503 asking for a retry while
 * the workspace's core is made or updated, a 500 naming a missing setting, or a 500 with an incident
 * id, each logged once, where it is answered, under the request's id, with nothing of what an agent
 * wrote. An MCP call that died is answered the same, as the refusal an agent reads (`failedFor`).
 */

export { messagesCoreOf } from "./ports.ts";

export type { MessagesCores, MessagesEnv, MessagesPorts, MessagesUnit } from "./ports.ts";

export { refusalOf } from "./refusals.ts";

export type { RefusalAnswer, RefusalStatus } from "./refusals.ts";

/** A deployment's ports, as one environment reads as them, and its MCP endpoint, built for its budgets. */
interface Deployment {
	readonly gate: Gate;
	readonly budgets: Budgets;
	readonly cores: MessagesCores;
	readonly mcp: ReturnType<typeof mcpOf>;
}

/**
 * What the unit's app is handed for each request: its deployment, read from the request's
 * environment as it is first asked for, inside the app, so a port that can't be read is answered as
 * any request that died is.
 */
interface Mounting {
	readonly deployment: () => Deployment;
}

declare module "./generated/runtime.gen.ts" {
	interface AppEnv {
		readonly Bindings: Mounting;
		readonly Variables: {
			readonly requestId: string;
			readonly deployment: Deployment;
			/** Who the gate let in. */
			readonly admitted?: Admitted;
		};
	}
}

/**
 * The runtime the unit's effects run on, the gate's: it holds the logger and nothing else. It is
 * built on first use.
 */
const runtime = ManagedRuntime.make(loggerLayer(MESSAGES_EDGE));

/** The unit's writer for code that isn't Effect. */
const write = log(MESSAGES_EDGE);

/**
 * An effect that died rather than failing with a declared error, thrown past the route to
 * `answerUnhandled`, holding what died and saying nothing of it.
 */
class Died extends Error {
	static readonly [SafeMessage] = "A request died.";
	override readonly name = "Died";
	readonly died: Cause.Cause<unknown>;
	constructor(died: Cause.Cause<unknown>) {
		super(Died[SafeMessage]);
		this.died = died;
	}
}

/** What died, beneath a `Died`, or the failure itself, when it is a `kind`. */
const defectOf = <E>(cause: unknown, kind: abstract new (...args: never) => E): E | undefined => {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const defect = cause instanceof Died ? Cause.squash(cause.died) : cause;

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for the named class's own instances; a tag or name test would also take another class's error, or a copy
	return defect instanceof kind ? defect : undefined;
};

/** What the caller of a request that died is told: only its id. */
const incident = (requestId: string): string =>
	`Something went wrong in Loopback. Incident ${requestId}.`;

/** What a request that died is answered: its status, and the refusal its caller reads. */
interface Unhandled {
	readonly status: 500 | 503;
	readonly code: "server.defect" | "core.retry_later" | "server.not_configured";
	readonly message: string;
}

/**
 * Logs a request that died, once, where it is answered, under the request's id, and says how it is
 * answered:
 * - one its client abandoned, only interrupted, isn't logged;
 * - a call the core died of (`CoreDied`) as a warning naming the call and its workspace: the core
 *   logged what failed where it happened;
 * - a workspace's core being made or updated (`RetryLater`) as a warning, answered 503, to retry;
 * - a deployment that isn't configured (`NotConfigured`) as an error, answered 500 naming it;
 * - anything else as an error, with its type and frames, answered 500 with the incident.
 */
const unhandled = (cause: unknown, requestId: string): Unhandled => {
	const ids = { "loopback.request.id": requestId };
	const answered: Unhandled = { status: 500, code: "server.defect", message: incident(requestId) };

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	if (cause instanceof Died && Cause.hasInterruptsOnly(cause.died)) {
		return answered;
	}

	const died = defectOf(cause, CoreDied);

	if (died !== undefined) {
		write.warn(EVENTS.coreFailed, "A call to the core died, which the core logged", {
			...ids,
			"loopback.call": died.call,
			"loopback.space.id": died.workspace,
		});

		return answered;
	}

	const later = defectOf(cause, RetryLater);

	if (later !== undefined) {
		write.warn(
			EVENTS.retryLater,
			"A request was asked to retry while its workspace's core is made or updated",
			ids,
			later,
		);

		return { status: 503, code: "core.retry_later", message: later.message };
	}

	const missing = defectOf(cause, NotConfigured);

	if (missing !== undefined) {
		write.error(EVENTS.notConfigured, "The deployment isn't configured", ids, missing);

		return { status: 500, code: "server.not_configured", message: missing.message };
	}

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const failure = cause instanceof Died ? cause.died : cause;

	write.error(EVENTS.requestDied, "A request died", ids, failure);

	return answered;
};

/** A request that died, logged once (`unhandled`), answered as JSON, a 503 with a `Retry-After`. */
const answerUnhandled = (cause: unknown, requestId: string): Response => {
	const { status, code, message } = unhandled(cause, requestId);

	return Response.json(
		{ code, message },
		status === 503
			? { status, headers: { "Retry-After": String(RETRY_AFTER_SECONDS) } }
			: { status },
	);
};

/**
 * An MCP call that died, logged once (`unhandled`), thrown as the refusal an agent reads, which the
 * MCP server answers as the tool's error, or the request's: a retry with the seconds to wait first,
 * as the server's edge answers one (`failedFor` in packages/server/src/edge/mcp/server.ts).
 */
const failedFor =
	(requestId: string) =>
	(cause: unknown): never => {
		const { code, message } = unhandled(cause, requestId);

		throw new Error(
			refusalText(
				code === "core.retry_later"
					? { code, message, retryAfterSeconds: RETRY_AFTER_SECONDS }
					: { code, message },
			),
		);
	};

/**
 * A refused request's 401, with the challenge the gate named for it, as a gate that takes bound
 * tokens names its own, or the unit's `Bearer` one. When the gate takes credentials from an
 * authorization server, that says where the protected resource metadata is, `resourceMetadata`, so
 * an MCP client can go and sign in.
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

/** Runs `effect` on the unit's runtime, under the request's id, ending when the request does. */
const run = <A>(c: Context<AppEnv>, effect: Effect.Effect<A>) =>
	runtime.runPromiseExit(
		effect.pipe(Effect.annotateLogs({ "loopback.request.id": c.get("requestId") })),
		{ signal: c.req.raw.signal },
	);

/** Who a request is from, as the deployment's gate says, or the 401 its refusal is answered with. */
const authenticate = async (c: Context<AppEnv>): Promise<Result.Result<Admitted, Response>> => {
	const { gate } = c.get("deployment");

	const exit = await run(
		c,
		gate.authenticate(c.req.raw).pipe(
			Effect.catchTag("Unauthorized", (refused) =>
				Effect.flatMap(gate.authorizationServers, (servers) =>
					Effect.fail(
						unauthorized(
							refused.reason,
							servers.length === 0 ? undefined : `${new URL(c.req.url).origin}${RESOURCE_METADATA}`,
							refused.challenge,
						),
					),
				),
			),
			Effect.result,
		),
	);

	if (Exit.isSuccess(exit)) {
		return exit.value;
	}

	throw new Died(exit.cause);
};

/**
 * The call a request makes, for the caller the gate let in: their workspace, the person, and
 * whether through the person's own credential or one of their agents', with the core of the
 * workspace and how long they may wait.
 */
const callOf = (c: Context<AppEnv>, { access, expiresAt }: Admitted): MessagesCall => {
	const { id, name } = access.actor;
	const deployment = c.get("deployment");

	const call: Omit<MessagesCall, "wait"> = {
		caller: {
			space: access.space,
			person: name === undefined ? { id } : { id, name },
			as: access.as,
		},
		workspace: access.workspace,
		core: deployment.cores.of(access.workspace),
		budgets: deployment.budgets,
		expiresAt,
		signal: c.req.raw.signal,
	};

	// Over HTTP a wait tells its client nothing until it answers.
	return { ...call, wait: () => waitOn(call) };
};

const deps: RouteDeps<AppEnv, MessagesCall> = {
	authorize: (requirements) => async (c, next) => {
		// Every operation asks for a bearer token and nothing else; the gate decides what one is.
		if (!requirements.some((requirement) => "BearerAuth" in requirement)) {
			return unauthorized("This operation accepts no credentials Loopback can check.");
		}

		const admitted = await authenticate(c);

		if (Result.isFailure(admitted)) {
			return admitted.failure;
		}

		c.set("admitted", admitted.success);
		await next();

		return undefined;
	},
	context: (c) => {
		const admitted = c.get("admitted");

		return admitted === undefined ? null : callOf(c, admitted);
	},
	noContext: () => unauthorized("A bearer token is required."),
	notAcceptable: (c, offered) =>
		c.json(problem("request.invalid", `This answers with ${offered.join(" or ")}.`), 406),
	invalid: (result, c) =>
		result.success
			? undefined
			: c.json(problem("request.invalid", "The request does not match the API contract."), 400),
};

/** A Ray ID as Cloudflare writes one: sixteen hex digits, then the data center's three letters. */
const RAY = /^[0-9a-f]{16}-[A-Z]{3}$/;

/**
 * The request's Ray ID, which every line and incident names it by, when its `CF-Ray` is shaped as
 * Cloudflare writes one; otherwise none, so nothing a client wrote is taken for the request's id.
 */
const rayOf = (header: string | undefined): string | undefined =>
	header !== undefined && RAY.test(header) ? header : undefined;

/** The unit's routes, built once, each request served from the deployment its environment reads as. */
const app = new Hono<AppEnv>({ router: new RegExpRouter() });

// Middleware before the routes: Hono applies it only to routes registered after it.
app.use(async (c, next) => {
	c.set("requestId", rayOf(c.req.header("cf-ray")) ?? crypto.randomUUID());
	c.set("deployment", c.env.deployment());
	await next();
});

// Nothing the unit answers is to be sniffed as another type, or cached. A live socket's 101 is the
// board's own response, and is left as it is.
app.use(async (c, next) => {
	await next();

	if (c.res.status === 101) {
		return;
	}

	// A response that came through a binding can't have its headers changed, so each answer is the
	// unit's own.
	c.res = new Response(c.res.body, c.res);
	c.res.headers.set("X-Content-Type-Options", "nosniff");
	c.res.headers.set("Referrer-Policy", "no-referrer");
	c.res.headers.set("Cache-Control", "no-store");
});

app.onError((error, c) => answerUnhandled(error, c.get("requestId")));

app.notFound((c) => c.json(NO_ROUTE, 404));

// The live socket, before the generated routes: one that isn't an upgrade is refused before the gate
// is asked, as the server's event socket is.
app.get(`${API_PATH}/boards/:board/live`, async (c) => {
	if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
		return c.json(
			problem("live.upgrade_required", "Open the live socket as a WebSocket upgrade."),
			426,
		);
	}

	const admitted = await authenticate(c);

	if (Result.isFailure(admitted)) {
		return admitted.failure;
	}

	return openLive(c.req.raw, c.req.param("board"), callOf(c, admitted.success));
});

// The Messages MCP server, behind the gate: a caller it refuses is answered 401 with its challenge,
// which names the protected resource metadata when the gate takes credentials from an authorization
// server, so an MCP client can go and sign in.
app.on(["GET", "POST", "DELETE"], MCP_PATH, async (c) => {
	const admitted = await authenticate(c);

	if (Result.isFailure(admitted)) {
		return admitted.failure;
	}

	const requestId = c.get("requestId");

	return c
		.get("deployment")
		.mcp(c.req.raw, callOf(c, admitted.success), { failed: failedFor(requestId), requestId });
});

registerRoutes(app, () => operations, deps);

// The Messages MCP server's protected resource metadata, when the gate takes credentials from an
// authorization server, shaped as the server's edge shapes its own; with none, nothing is there.
app.get(RESOURCE_METADATA, async (c) => {
	const exit = await run(c, c.get("deployment").gate.authorizationServers);

	if (Exit.isFailure(exit)) {
		throw new Died(exit.cause);
	}

	if (exit.value.length === 0) {
		return c.json(NO_ROUTE, 404);
	}

	return c.json({
		resource: `${new URL(c.req.url).origin}${MCP_PATH}`,
		authorization_servers: exit.value,
		bearer_methods_supported: ["header"],
		resource_name: "Loopback",
	});
});

/**
 * Messages' edge unit, for a deployment's ports: it answers every path under /messages/, and the
 * Messages MCP server's protected resource metadata, at `RESOURCE_METADATA`, and null for any other
 * path, so a mounting edge serves it. Each environment is read as the deployment's ports once, on its
 * first request, as the server's edge reads them (`createEdge`).
 */
export const createMessages = <E extends MessagesEnv>(ports: MessagesPorts<E>): MessagesUnit<E> => {
	const deployments = new WeakMap<E, Deployment>();

	const deploymentOf = (env: E): Deployment => {
		const known = deployments.get(env);

		if (known !== undefined) {
			return known;
		}

		const budgets = ports.budgets(env);

		const deployment: Deployment = {
			gate: ports.caller(env),
			budgets,
			cores: ports.boards(env),
			mcp: mcpOf(budgets),
		};

		deployments.set(env, deployment);

		return deployment;
	};

	return {
		fetch: async (request, env, ctx) => {
			const { pathname } = new URL(request.url);

			return pathname.startsWith(PREFIX) || pathname === RESOURCE_METADATA
				? app.fetch(request, { deployment: () => deploymentOf(env) }, ctx)
				: null;
		},
	};
};
