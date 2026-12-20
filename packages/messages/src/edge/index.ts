import { looking, MAX_HOLD_MS, revisionCheck, stillIn, waitOn } from "@loopbacktools/server/edge";
import type { Admitted, Budgets, EdgeEnv, Mount, RevisionCheck } from "@loopbacktools/server/edge";
import { Hono } from "hono";
import { RegExpRouter } from "hono/router/reg-exp-router";
import {
	API_PATH,
	NO_ROUTE,
	PREFIX,
	problem,
	readRevision,
	RELOAD_CODE,
	REVISION_HEADER,
	writeRevision,
} from "../contract/index.ts";
import { REVISION } from "../contract/schema.ts";
import { messagesCalls } from "../rpc/calls.ts";
import type { MessagesCoreCalls } from "../rpc/types.ts";
import { EVENTS, MESSAGES_EDGE } from "../log/index.ts";
import { EVENTS_EXTENSION } from "./events.ts";
import { registerRoutes } from "./generated/app.gen.ts";
import { SKILL_FILES } from "./generated/skills.gen.ts";
import { TOOL_NAMES } from "./generated/mcp.gen.ts";
import type { AppEnv, RouteDeps } from "./generated/runtime.gen.ts";
import { LIVE_UPGRADE_REQUIRED, operations } from "./handlers.ts";
import type { MessagesCall, Served } from "./handlers.ts";
import { openLive } from "./live.ts";
import type { MessagesCores, MessagesMountPorts } from "./ports.ts";
import { partFor } from "./tools.ts";

/**
 * Messages as a mount of the edge's (`@loopbacktools/messages/edge`, docs/architecture.md, "The
 * ports"): a deployment hands `messagesMount` to `createEdge`, after its ports, and the edge serves
 * it behind its own gate. Its paths, `/messages/*`, are the contract's routes under /messages/v1 and
 * a board's live socket; its part of the edge's one MCP server is the contract's five tools beside the
 * inbox's (./tools.ts), with MCP Events (./events.ts); each in front of the core of each caller's
 * workspace.
 *
 * Who is calling is the edge's to say: each call goes to the core as the caller the gate let in, and
 * comes back as what the core answered, or as its refusal, at its status, as JSON with its code,
 * and over MCP as the agent refusal an agent reads (`refused`). What only a name does is refused a
 * person's own credential before the core, which
 * never hears whose credential a call came through (`asName`). A request that died is the edge's to
 * answer and to log, as it answers its own routes': a 503 asking for a retry while the workspace's
 * core is made or updated, a 500 naming a setting the deployment lacks, as a core with no
 * `MESSAGES_KEY`, or a 500 with an incident id; over MCP, the same as the refusal an agent reads
 * (`MountRequest.failed`).
 */

export { messagesCoreOf } from "./ports.ts";

export type { MessagesCores, MessagesMountPorts } from "./ports.ts";

/** The names of the mount's tools, as the contract's generated tools list them, in their order. */
export const MESSAGES_TOOLS: ReadonlyArray<string> = TOOL_NAMES;

/**
 * What the mount's app is handed for each request: the caller as the mount serves them, and the
 * deployment's budgets, which a call over HTTP waits as long as.
 */
interface Serving {
	readonly served: Served;
	readonly budgets: Budgets;
}

declare module "./generated/runtime.gen.ts" {
	interface AppEnv {
		readonly Bindings: Serving;
	}
}

/**
 * A request's call, for the caller the mount serves: over HTTP, a wait tells its client nothing
 * until it answers, and hears it go from the request's signal, as the edge's own routes' waits do. It
 * is made once the request's body is in, and for a caller whose credential has run out by then it
 * isn't, as the edge's own calls aren't.
 */
const callOf = (request: Request, { served, budgets }: Serving): MessagesCall => {
	served.look();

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

// Every answer but a socket's 101 names the revision of Messages' contract this code writes, so a
// client can tell when Messages has been updated under it, as the edge names Loopback's on its own
// routes: the mount declares the header (`headers` in `messagesMount`), and the edge names it on
// every answer to the mount's paths, its own refusals among them. A client naming any other revision
// is from other code, as one from newer code is after a rollback: it is refused before anything
// runs, and reloads onto this code. One that names none is taken to write this one. A revision is
// read as the contract reads one (`readRevision`), so `01` or `1.0` is no name for revision 1. The
// edge leaves this check on a mount's paths to the mount, as they speak a contract of their own.
app.use(async (c, next) => {
	const named = c.req.header(REVISION_HEADER);

	if (named !== undefined && readRevision(named) !== REVISION) {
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
 * core of their workspace, reached from `cores` as a call first needs it, once `check` finds it speaks
 * this edge's revision of Messages' contract or a later one. Its adapter's lines name the request,
 * `requestId`, whose id an incident its caller is told names, and `cores` is handed it with the
 * workspace, for the lines of an adapter the deployment reads the core through itself. Each call to the
 * core looks first whether the caller's credential still lasts (`looking`), as the edge's own do.
 */
const servedTo = (
	admitted: Admitted,
	cores: () => MessagesCores,
	check: RevisionCheck,
	requestId: string,
): Served => {
	const { access, expiresAt } = admitted;
	const { id, name } = access.actor;
	let core: MessagesCoreCalls | undefined;

	const look = () => {
		stillIn(admitted);
	};

	return {
		// The revision of Messages' contract this edge reads, which its core answers at.
		caller: {
			space: access.space,
			person: name === undefined ? { id } : { id, name },
			revision: REVISION,
		},
		as: access.as,
		workspace: access.workspace,
		// The check remembers a workspace once its core has caught up, and only then, so a call after a
		// refusal asks the core again.
		// Every call is read through the core's adapter, which pages for what the core answered it
		// failed with, naming the call and the workspace the gate vouched for.
		core: async () => {
			core ??= messagesCalls(cores().of(access.workspace, access, requestId), {
				service: MESSAGES_EDGE,
				event: EVENTS.coreFailed,
				space: access.workspace,
				requestId,
			});
			await check(access.workspace, core, access);

			return looking(core, look);
		},
		expiresAt,
		look,
	};
};

/**
 * Messages, as a deployment mounts it on its edge (`createEdge(ports, [messagesMount(...)])`): named
 * `messages`, on `/messages/*`, declaring its five tools (`MESSAGES_TOOLS`), MCP Events and its skill,
 * `messages` (skills/messages/SKILL.md, written into `SKILL_FILES` by `pnpm generate`), and serving
 * every caller the gate let in. Its cores port is read from each environment once, as the
 * edge reads its own, on the first call that needs a core.
 */
export const messagesMount = <E extends EdgeEnv>(ports: MessagesMountPorts<E>): Mount<E> => {
	const cores = new WeakMap<E, MessagesCores>();
	// Each workspace's core is asked its revision of Messages' contract once per isolate, as the edge
	// asks its own core Loopback's (`revisionCheck`): a core still behind is refused, `RetryLater`,
	// as it would be sent what it can't read.
	const check = revisionCheck({ revision: REVISION });

	const coresOf = (env: E): MessagesCores => {
		const known = cores.get(env);

		if (known !== undefined) {
			return known;
		}

		const read = ports.cores(env);
		cores.set(env, read);

		return read;
	};

	return {
		name: "messages",
		paths: [`${PREFIX}*`],
		// The revision of Messages' contract its code writes, which the edge names on every answer to
		// the mount's paths, and which a browser client on the inbox's origin sends and reads across
		// origins, as the edge's CORS allows.
		headers: { [REVISION_HEADER]: writeRevision(REVISION) },
		skills: SKILL_FILES,
		tools: MESSAGES_TOOLS,
		extensions: [EVENTS_EXTENSION],
		serve: (admitted, env, ctx, budgets, requestId) => {
			const served = servedTo(admitted, () => coresOf(env), check, requestId);

			return {
				fetch: async (request) => app.fetch(request, { served, budgets }, ctx),
				mcp: partFor(served),
			};
		},
	};
};
