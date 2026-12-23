import { MAX_HOLD_MS, revisionCheck, waitOn } from "@loopbacktools/server/edge";
import type { Budgets, EdgeEnv, Mount, MountCall } from "@loopbacktools/server/edge";
import { Hono } from "hono";
import { RegExpRouter } from "hono/router/reg-exp-router";
import {
	answeredRevision,
	API_PATH,
	NO_ROUTE,
	OLDEST_SERVED,
	PREFIX,
	problem,
	RELOAD_CODE,
	REVISION_HEADER,
} from "../contract/index.ts";
import type { ServedRevisions } from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import { messagesCalls } from "../rpc/calls.ts";
import type { MessagesCoreCalls } from "../rpc/types.ts";
import { EVENTS, MESSAGES_EDGE } from "../log/index.ts";
import { EVENTS_EXTENSION } from "./events.ts";
import { registerRoutes } from "./generated/app.gen.ts";
import { TOOL_NAMES } from "./generated/mcp.gen.ts";
import { SKILL_FILES } from "./generated/skills.gen.ts";
import type { AppEnv, RouteDeps } from "./generated/runtime.gen.ts";
import { LIVE_UPGRADE_REQUIRED, operations } from "./handlers.ts";
import type { MessagesCall, Served } from "./handlers.ts";
import { openLive } from "./live.ts";
import type { MessagesMountPorts } from "./ports.ts";
import { partFor } from "./tools.ts";

/**
 * What the mount's app is handed for each request: the caller as the mount serves them, and the
 * deployment's budgets, which a call over HTTP waits as long as.
 */
interface Serving {
	readonly served: Served;
	readonly budgets: Budgets;
	/** The revisions of Messages' contract its paths serve over HTTP. */
	readonly revisions: ServedRevisions;
}

declare module "./generated/runtime.gen.ts" {
	interface AppEnv {
		readonly Bindings: Serving;
	}
}

/**
 * A request's call, for the caller the mount serves: over HTTP, a wait tells its client nothing
 * until it answers, and hears it go from the request's signal, as the edge's own routes' waits do. It
 * is made once the request's body is in, as a wait is counted from then.
 */
const callOf = (request: Request, { served, budgets }: Serving): MessagesCall => {
	// A held wait is answered within 50 s of the call's arrival, or by the credential's end.
	const until = Math.min(Date.now() + MAX_HOLD_MS, served.expiresAt);

	return {
		...served,
		surface: "http",
		wait: () => ({
			...waitOn({ signal: request.signal, budgets, expiresAt: served.expiresAt }),
			until,
		}),
	};
};

const deps: RouteDeps<AppEnv, MessagesCall> = {
	// Every operation takes a bearer token, as the contract declares, which the edge's gate checked
	// before the mount was asked: one that took none would be served to no caller it means, so it
	// stops the mount being built.
	authorize: (requirements) => {
		if (!requirements.some((requirement) => "BearerAuth" in requirement)) {
			throw new Error("An operation of Messages' takes no bearer token, which the edge checks.");
		}

		return async (_c, next) => {
			await next();
		};
	},
	context: (c) => callOf(c.req.raw, c.env),
	// Every request has a context: the edge serves the mount only to a caller its gate let in.
	noContext: (c) => c.json(problem("auth.unauthorized", "A bearer token is required."), 401),
	notAcceptable: (c, offered) =>
		c.json(problem("request.not_acceptable", `This responds with ${offered.join(", ")}.`), 406),
	invalid: (result, c) =>
		result.success
			? undefined
			: c.json(problem("request.invalid", "The request does not match the API contract."), 400),
};

/** The mount's routes, built once, each request served for the caller the edge let in. */
const app = new Hono<AppEnv>({ router: new RegExpRouter() });

// Every answer but a socket's 101 names a revision of Messages' contract, the client's own where it is
// served and the latest otherwise, as the edge names Loopback's on its own routes: the mount declares
// the header with the revisions it serves (`headers` in `messagesMount`), and the edge names one on
// every answer to the mount's paths, its own refusals among them. A client naming a revision that isn't
// served, as one from newer code does after a rollback, is refused before anything runs, and reloads
// onto this code. One on an older revision that is still served is served as any other, as a program
// built on an older client can't reload. One that names none is taken to write the latest. Both read
// what a request names by the contract's one rule (`answeredRevision`), so `02` or `2.0` is no name for
// revision 2. The edge leaves this check on a mount's paths to the mount, as they speak a contract of
// their own.
app.use(async (c, next) => {
	if (!answeredRevision(c.req.header(REVISION_HEADER), c.env.revisions).served) {
		return c.json(
			problem(RELOAD_CODE, "This is from another version of Messages than the server. Reload it."),
			409,
		);
	}

	await next();

	return undefined;
});

// What a route throws is the edge's to answer and to log, as it answers its own routes'.
app.onError((error) => {
	throw error;
});

app.notFound((c) => c.json(NO_ROUTE, 404));

// The live socket, before the generated routes: a generated route answers a 101 with no socket, so
// it can't hand one back.
app.get(`${API_PATH}/boards/:board/live`, async (c) => {
	if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
		return c.json(problem("live.upgrade_required", LIVE_UPGRADE_REQUIRED), 426);
	}

	return openLive(c.req.raw, c.req.param("board"), callOf(c.req.raw, c.env));
});

registerRoutes(app, () => operations, deps);

/**
 * The caller the gate let in, as the mount serves them: their workspace, the person, whether through
 * the person's own credential or one of their agents', and when their credential runs out, with the
 * core of their workspace, as the edge hands it.
 */
const servedTo = ({ admitted, core }: MountCall<MessagesCoreCalls>): Served => {
	const { access, expiresAt } = admitted;
	const { id, name } = access.actor;

	return {
		// The revision of Messages' contract this edge reads, which its core answers at.
		caller: {
			space: access.space,
			person: name === undefined ? { id } : { id, name },
			revision: REVISION,
		},
		as: access.as,
		workspace: access.workspace,
		core,
		expiresAt,
	};
};

/** The revisions of Messages' contract its edge serves over HTTP: every one from the oldest it still does. */
const SERVED: ServedRevisions = { oldest: OLDEST_SERVED, latest: REVISION };

/**
 * Messages, as a deployment mounts it on its edge (`createEdge(ports, [messagesMount(...)])`): named
 * `messages`, on `/messages/*`, declaring its five tools (`MESSAGES_TOOLS`), MCP Events and its skill,
 * `messages` (skills/messages/SKILL.md, written into `SKILL_FILES` by `pnpm generate`), and serving
 * every caller the gate let in.
 */
export const messagesMount = <E extends EdgeEnv>(
	ports: MessagesMountPorts<E>,
): Mount<E, MessagesCoreCalls> => messagesServing(SERVED, ports);

/**
 * `messagesMount`'s mount, serving `revisions` of Messages' contract. The mount a deployment makes serves
 * those its code does; a test makes one whose latest is later than a client's.
 */
export const messagesServing = <E extends EdgeEnv>(
	revisions: ServedRevisions,
	ports: MessagesMountPorts<E>,
): Mount<E, MessagesCoreCalls> => {
	// Each workspace's core is asked its revision of Messages' contract once per isolate, as the edge
	// asks its own core Loopback's (`revisionCheck`): a core still behind is refused, `RetryLater`,
	// as it would be sent what it can't read.
	const check = revisionCheck({ revision: REVISION });

	return {
		name: "messages",
		paths: [`${PREFIX}*`],
		// The revisions of Messages' contract its code serves, one of which the edge names on every answer
		// to the mount's paths, and which a browser client on the inbox's origin sends and reads across
		// origins, as the edge's CORS allows.
		headers: { [REVISION_HEADER]: revisions },
		skills: SKILL_FILES,
		tools: TOOL_NAMES,
		extensions: [EVENTS_EXTENSION],
		cores: (env) => {
			const cores = ports.cores(env);

			return async (access, requestId) => {
				// Every call is read through the core's adapter, which pages for what the core answered it
				// failed with, naming the request, whose id an incident its caller is told names, the call
				// and the workspace the gate vouched for. The port is handed the id too, for the lines of an
				// adapter the deployment reads the core through itself.
				const core = messagesCalls(cores.of(access.workspace, access, requestId), {
					service: MESSAGES_EDGE,
					event: EVENTS.coreFailed,
					space: access.workspace,
					requestId,
				});

				// The check remembers a workspace once its core has caught up, and only then, so a call after
				// a refusal asks the core again.
				await check(access.workspace, core, access);

				return core;
			};
		},
		serve: (call) => {
			const served = servedTo(call);

			return {
				fetch: async (request) => app.fetch(request, { served, budgets: call.budgets, revisions }),
				mcp: partFor(served),
			};
		},
	};
};
