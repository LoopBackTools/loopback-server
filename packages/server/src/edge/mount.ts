import { BUILD_HEADER, REVISION_HEADER, writeRevision } from "@loopbacktools/contract";
import type { ServedRevisions } from "@loopbacktools/contract";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/server/ext/skills";
import { Predicate } from "effect";
import type { Wait } from "../rpc/types.ts";
import type { Budgets } from "./budgets.ts";
import { TOOL_NAMES } from "./generated/mcp.gen.ts";
import { TASKS_EXTENSION_ID } from "./generated/mcp-runtime.gen.ts";
import type { TasksExtension, TaskStore } from "./generated/mcp-runtime.gen.ts";
import type { Looking } from "./looking.ts";
import type { Access, Admitted, EdgeEnv, People, RequestScope } from "./ports.ts";
import { NotConfigured } from "./problems.ts";

/**
 * The headers a mount's paths speak, each by its name: with the one value every answer names, or with
 * the revisions of the mount's own contract that its code serves, where the header names one. Every
 * answer then names the revision the request named, where it is one of them, and the latest where it
 * isn't, or named none (`answeredRevision`), as the inbox's paths do for the inbox's contract.
 */
export type MountHeaders = Readonly<Record<string, string | ServedRevisions>>;

/**
 * The headers a browser client may send to a mount's paths, and read from their answers, beyond
 * those it declares (`Mount.cors`), each by its name.
 */
export interface MountCors {
	readonly sent: ReadonlyArray<string>;
	readonly read: ReadonlyArray<string>;
}

/**
 * What a mount answers a caller it doesn't serve (`Mount.unserved`): a 404 with a problem of its own, by
 * a code its clients know it by.
 */
export interface MountUnserved {
	readonly code: string;
	readonly message: string;
}

/**
 * A unit a deployment serves behind the edge, which the edge names nowhere: paths of its own, which
 * the edge answers behind its gate, a part of the edge's MCP server, and skill files beside the
 * inbox's. A deployment hands each to `createEdge`, after its ports.
 *
 * The environment the Worker was handed is the edge's to read, as it reads its ports: the mount says
 * how its cores are read from it (`cores`), and whom it serves (`serves`), and what it serves a caller
 * with is their call alone (`MountCall`), whose core looks by itself whether the caller is still let
 * in. A mount that reads the environment itself, as from `cloudflare:workers`, acts outside its
 * caller's call, and nothing looks at their credential's end for it. `Core` is its core, as the mount calls it: everything it acts through for a caller, each way a
 * method of it (`MountMethods`).
 */
export interface Mount<E extends EdgeEnv, Core extends MountMethods<Core> = object> {
	/** What the mount is called: its own among an edge's mounts, as `messages`. */
	readonly name: string;
	/**
	 * The paths it answers, as `run_worker_first` patterns: `/x/*`, every path under `/x/`, or any
	 * other, that path alone. None takes a path the edge's own routes, or another mount's, take.
	 */
	readonly paths: ReadonlyArray<string>;
	/**
	 * The headers its paths speak beyond the edge's own (`MountHeaders`): as Messages'
	 * `Loopback-Messages-Revision`, with the revisions of its contract that its code serves, one of
	 * which a client names on each request. A browser client on the inbox's origin
	 * may send each to its paths, and read each from their answers (the edge's CORS); and the edge
	 * names each, with its value, on every answer to its paths but a socket's 101, its own refusals
	 * among them. Each is a header's name, none HTTP reads to frame or route an answer, the edge uses
	 * itself or another mount declares, with a value a header carries (`mountHttp`).
	 */
	readonly headers: MountHeaders;
	/**
	 * The headers a browser client on the inbox's origin may send to its paths beyond `headers`, and
	 * read from their answers (`MountCors`): those only one side writes, such as `If-None-Match`,
	 * which only a client sends, and `ETag`, which only an answer names. The edge names none of
	 * them itself. Each is a header's name, none HTTP reads to frame or route an answer nor the edge
	 * uses itself (`mountHttp`). Without it, a browser sends and reads its `headers` alone.
	 */
	readonly cors?: MountCors;
	/**
	 * Whether it takes the body of a request to its paths itself, as it comes, by the request's method
	 * and path: the edge then hands it the request unread, once its gate let the caller in, and the
	 * mount holds the body to its own size and time. A body it streams that nobody read, as one the
	 * gate refused, or the mount answered without reading, the edge lets go of. Without it, every
	 * body is taken in first (`MountServed.fetch`).
	 */
	readonly streams?: (method: string, pathname: string) => boolean;
	/**
	 * Its skill files, each one's text by its path, as `skills/` holds the inbox's: `<skill>/SKILL.md`
	 * and any file beside it. Each skill's folder is the mount's own: none of the inbox's, nor another
	 * mount's.
	 */
	readonly skills: Readonly<Record<string, string>>;
	/**
	 * The names of the tools its part registers, as its contract's generated tools list them: none the
	 * inbox has, one it withholds from some callers included, and none another mount declares. Its part
	 * registers no other.
	 */
	readonly tools: ReadonlyArray<string>;
	/**
	 * The MCP extensions its part serves beside its tools, by their ids, as
	 * `io.modelcontextprotocol/events`: each served by one mount alone, as a server holds one of each.
	 * Never one the edge serves itself, Tasks and Skills, which serve every part's tasks and skills.
	 */
	readonly extensions: ReadonlyArray<string>;
	/**
	 * Its cores, as the environment the Worker was handed gives them. The edge reads them once for each
	 * environment, as a call first needs a core: one that can't be read, as where the deployment lacks a
	 * setting, fails that call alone, and the next reads it again.
	 */
	readonly cores: (env: E) => MountCores<Core>;
	/**
	 * Whom it serves, as the environment the Worker was handed says, read from it once too: to a caller
	 * the gate let in and it doesn't serve, its paths are ones no one serves, and none of its tools or
	 * skills is listed. Without it, it serves everyone the gate lets in.
	 *
	 * It is asked once for each request, for its caller, and may answer later, as one that asks a service
	 * does: the request waits for it. Only `true` serves them. On `/mcp` it is asked only of a caller the
	 * mount offers its tools and skills (`offers`), and only for a request that needs its part (`needs` in
	 * ./mcp/needs.ts): a list, or a call of its own, and never a call of another's. What it throws is
	 * answered at the mount's paths as what a route throws; on `/mcp` it is logged, and the caller is served the rest without the mount's part.
	 */
	readonly serves?: (env: E) => (admitted: Admitted) => boolean | Promise<boolean>;
	/**
	 * What a caller it doesn't serve is answered at every one of its paths, where that is to be told from
	 * a path no one serves: its client may keep what it has then, and wait. It is the same for each of
	 * them, so it says nothing of the caller or their workspace. Without it, its paths are ones no one
	 * serves.
	 */
	readonly unserved?: MountUnserved;
	/**
	 * Whom it offers its tools and skills on `/mcp`, of those it serves, as the environment the Worker
	 * was handed says, read from it once too, and asked before `serves`, so it answers at once: any other finds them no more than one it doesn't serve
	 * would, and is served its paths all the same. So a caller may reach what they have yet to begin
	 * with, and their agents are shown nothing of it before. Without it, whoever it serves is offered them.
	 */
	readonly offers?: (env: E) => (admitted: Admitted) => boolean;
	/**
	 * How it opens a socket for a browser at one of its paths, as the environment the Worker was handed
	 * says, read from it once too (`MountOpens`). Without it, an upgrade that offers a ticket is the
	 * gate's to let in, as every other request to its paths is.
	 */
	readonly opens?: (env: E) => MountOpens;
	/** What it serves a caller with, for one request: their call is all it is handed. */
	serve(call: MountCall<Core>): MountServed;
}

/**
 * Opens a socket for a browser at one of the mount's paths, which can't send a credential with an
 * upgrade: it offers a ticket of the mount's instead, as a subprotocol, `loopback.ticket.<ticket>`,
 * which the mount gave out on a path behind the gate, and its core spends. No gate let the caller in,
 * so there is no call, and the mount reaches the core the ticket names by itself.
 *
 * The edge hands on only a `GET` that asks to upgrade to a WebSocket and offers a ticket, as
 * `wrapTicket` writes one: the workspace, then the mount's own. It splits the ticket off, and hands
 * the mount a request of its own, at the URL called, with the upgrade's own headers alone: never a
 * cookie or a token, even where the caller sent them, and the subprotocols it offers without the
 * ticket. `requestId` is the request's. A ticket the edge can't read, and one the mount throws
 * `NoCore` for, are answered alike, as the inbox's event socket answers them, so a ticket made up
 * tells no one which workspaces there are. Anything else it throws is answered as a route's failure,
 * 500 with an incident.
 */
export type MountOpens = (ticket: string, request: Request, requestId: string) => Promise<Response>;

/**
 * What a mount's core may be: methods alone. Each looks, as it is called, whether the caller is still
 * let in (`Looking`), which a thing the core held beside them, as a bucket, wouldn't: such a thing is
 * reached by a method.
 */
export type MountMethods<Core> = object & {
	// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- a constraint that takes any method, whatever it answers: the core's own type names each answer, and that is what a mount reads
	readonly [Name in keyof Core]: (...args: never) => unknown;
};

/**
 * The core that holds the workspace `access` opens, for a caller the gate let in to it, as the mount
 * calls it: read through the mount's adapter, and checked to speak its revision (`revisionCheck`),
 * where its contract has one. `requestId` is the request's, which every line logged of it, and every
 * incident its caller is told, names: a line written of the core's calls names it too. One that can't
 * be reached throws, as `RetryLater` while it is made or updated, or `NotConfigured`, which the edge
 * answers as it answers its own.
 */
export type MountCores<Core extends MountMethods<Core>> = (
	access: Access,
	requestId: string,
) => Core | Promise<Core>;

/**
 * One caller's call, as the edge hands it a mount for one request: everything the mount serves them
 * with, and all it is handed (`test/edge/call.types.ts`). A mount acts for a caller only through their
 * call's core, which looks first whether the credential that let them in still lasts, as the calls of
 * the edge's own routes do (`EdgeCall`).
 */
export interface MountCall<Core extends MountMethods<Core>> extends RequestScope {
	/**
	 * Who the gate let in, and until when (`expiresAt`): a wait ends before then, and what outlives the
	 * request, as a live socket, is opened to end then, as its core is told with the call that opens it.
	 */
	readonly admitted: Admitted;
	/**
	 * The deployment's budgets, read from its environment once (`EdgePorts.budgets`): how long a call to
	 * the mount's paths may wait, as its part's calls are told by their request (`MountRequest.budgets`).
	 */
	readonly budgets: Budgets;
	/**
	 * The core of the caller's workspace (`Mount.cores`), reached as a call first needs it and kept for
	 * the request: one that couldn't be reached is asked for again. Both this and each call to the core
	 * it gives are refused, with the edge's own 401, once the caller's credential has run out.
	 */
	readonly core: () => Promise<Looking<Core>>;
	/**
	 * Who is in the caller's workspace, by the deployment's own word (`EdgePorts.people`), as the edge's
	 * own calls read it: a mount whose core knows people by their ids alone names them from it. It looks
	 * too, as the core does.
	 */
	readonly people: Looking<People>;
}

/** What a mount serves one caller: its paths, and its part of the MCP server. */
export interface MountServed {
	/**
	 * Answers the caller's request to one of the mount's paths. Its body is in memory, at most 4 MiB:
	 * the edge took it in (`takeIn`), and refused one it couldn't; or, where the mount takes it as it
	 * comes (`Mount.streams`), as the client sends it. No cache keeps the answer, whatever it says itself:
	 * the edge writes `no-store` on it. A browser goes back to what it kept without asking, `no-cache` or
	 * not, whoever is signed in by then.
	 */
	fetch(request: Request): Promise<Response>;
	readonly mcp: McpPart;
}

/**
 * A mount's part of the edge's MCP server, for one caller: the tools it registers, the tasks it
 * owns, by their ids, and the store that holds them. A 2025-era client's cancel of one of its calls,
 * sent on a request of its own, reaches nothing: the call goes on to answer, and the client drops the
 * answer.
 *
 * The edge builds a server for each `/mcp` request, and hands each part the request (`MountRequest`)
 * as it builds it: `store` once, and then `register`, after the inbox's tools, on the server that
 * already serves the request's one Tasks extension. Every tool registered on it is served with the
 * layer the edge gives every tool, and none of the inbox's own: its listing is as registered, and
 * arguments its schema refuses are refused as an agent reads a refusal (`agentRefusal`), in the
 * SDK's words.
 */
export interface McpPart {
	/**
	 * Registers its tools (`Mount.tools`), and any extension it declares (`Mount.extensions`), on the
	 * request's server, its tasks made through `tasks`: nothing else. It attaches an extension as the
	 * generated Tasks extension attaches itself, asserting first that no handler is set for any of its
	 * methods (`assertCanSetRequestHandler`), so it never replaces one the server serves already.
	 */
	register(server: McpServer, tasks: MountTasks, request: MountRequest): void;
	/**
	 * Whether a task id is one of its own: the edge sends `tasks/get`, `tasks/update` and
	 * `tasks/cancel` to the part that owns the id, and answers one no part owns as a task that never
	 * was. No id of its may be one another part, the inbox's among them, owns too.
	 */
	owns(taskId: string): boolean;
	/**
	 * The store that holds its tasks, for one request. The edge passes on the `access` the request's
	 * one Tasks extension names, the caller as the gate let them in, and the store holds each task to
	 * its own principal, as the `TaskStore` contract asks: answering one of another's as one that
	 * isn't there.
	 */
	store(request: MountRequest): TaskStore;
}

/**
 * The request's one Tasks extension, as one part of the server makes its tasks through it: its
 * `create`, which reaches that part's store.
 */
export type MountTasks = Pick<TasksExtension, "create">;

/**
 * What the edge hands each part of its MCP server for one `/mcp` request, as it hands the inbox's
 * own tools: the request's id and signals, the caller's credential's end, the deployment's budgets,
 * how a call that failed is answered, and the waits a call and a task's check hand a core. The edge's
 * `waitOn` and `checkOn` take it as it is.
 */
export interface MountRequest {
	/** The request's id, which every line logged of it, and every incident its caller is told, names. */
	readonly requestId: string;
	/** The request's own signal, which aborts as its client leaves. */
	readonly signal: AbortSignal;
	/**
	 * Aborts once the client cancels the request's response stream, which a task's check, and a
	 * stream the part holds open, hear as their client gone: neither has an SDK end of its own.
	 */
	readonly streamEnded: AbortSignal;
	/** When the caller's credential runs out, in ms since the epoch: `Infinity` for one that never does. */
	readonly expiresAt: number;
	/** The deployment's budgets: how long a call waits, and a check holds. */
	readonly budgets: Budgets;
	/**
	 * What the program that made a tool call calls itself, as the inbox's calls are told it: by what the
	 * call says of its client, or by its request's user-agent where the edge knows that one. It is the
	 * program's own word, as it came: nothing checks it, its length or its characters, so it decides
	 * nothing, and a part that keeps or shows it holds it to a rule of its own.
	 */
	readonly client: (context: ServerContext) => string | undefined;
	/**
	 * Answers a call that failed as the inbox's are: logged once under the request's id, and thrown
	 * as the refusal an agent reads, what a setting or a core being updated means, or else only an
	 * incident to quote, never what failed.
	 */
	readonly failed: (cause: unknown) => never;
	/**
	 * The wait one tool call hands its core, as the inbox's tool calls are handed theirs (`waitOn`):
	 * for the plan's wait, while the caller's credential lasts, hearing the caller go from the
	 * request's signal and the SDK's end of the call, and telling a client that asked for progress
	 * `progress`, every lap. It names no call (`Wait.call`): only the inbox's calls are named, for a
	 * 2025-era client's cancel to reach.
	 */
	readonly wait: (context: ServerContext, progress: string) => Omit<Wait, "call">;
	/**
	 * The wait one check of a task hands its core, as the inbox's checks are handed theirs
	 * (`checkOn`): for the plan's hold, hearing the response stream's end too.
	 */
	readonly check: () => Wait;
}

/** The extensions the edge serves itself, over every part: Tasks and Skills. */
const EDGE_EXTENSIONS: ReadonlySet<string> = new Set([TASKS_EXTENSION_ID, SKILLS_EXTENSION_ID]);

/**
 * The inbox's own tools, by their names, as the contract's generated tools list them: what tells
 * them from a mount's, as the edge serves a tool (src/edge/mcp/server.ts) and as `createEdge` refuses
 * a mount's tool of the same name.
 */
export const INBOX_TOOLS: ReadonlySet<string> = new Set(TOOL_NAMES);

/** What a mount declares its part serves: its tools and its extensions, by their names and ids. */
export type Declared = Pick<Mount<EdgeEnv>, "tools" | "extensions">;

/**
 * Each mount's declarations, by its name, checked as the edge is made, as its paths are: a tool the
 * inbox has, one withheld from some callers included, and a tool or an extension any other mount
 * declares too, or the same mount twice, and an extension the edge serves itself, are refused,
 * `NotConfigured`, naming the mount and what it declares. Each request's server then holds each part
 * to what its mount declared (`serverFor`).
 */
export const mountDeclarations = <E extends EdgeEnv>(
	mounts: ReadonlyArray<Mount<E>>,
): ReadonlyMap<string, Declared> => {
	const tools = new Map<string, string>();
	const extensions = new Map<string, string>();

	for (const { name, tools: named, extensions: ids } of mounts) {
		for (const tool of named) {
			if (INBOX_TOOLS.has(tool)) {
				throw new NotConfigured(
					`The mount "${name}" declares the tool ${tool}, which the inbox has: each tool the MCP server serves has its own name.`,
				);
			}

			const other = tools.get(tool);

			if (other !== undefined) {
				throw new NotConfigured(
					`The mount "${name}" declares the tool ${tool}, which the mount "${other}" declares too: each tool the MCP server serves has its own name.`,
				);
			}

			tools.set(tool, name);
		}

		for (const extension of ids) {
			if (EDGE_EXTENSIONS.has(extension)) {
				throw new NotConfigured(
					`The mount "${name}" declares ${extension}, which the edge serves itself, over every part's.`,
				);
			}

			const other = extensions.get(extension);

			if (other !== undefined) {
				throw new NotConfigured(
					`The mount "${name}" declares ${extension}, which the mount "${other}" declares too: a server holds one of each.`,
				);
			}

			extensions.set(extension, name);
		}
	}

	return new Map(
		mounts.map(({ name, tools: named, extensions: ids }) => [
			name,
			{ tools: named, extensions: ids },
		]),
	);
};

/**
 * The headers the edge itself uses on a mount's paths, by their names in lower case: the caller's
 * credential and its proof, the type of a body, a browser's origin and CORS's, the edge's own on
 * every answer, its gate's challenge, and the inbox's revision and build, which the inbox's paths
 * alone name. A mount declares none of them, nor any `Access-Control-` header.
 */
const EDGE_HEADERS: ReadonlySet<string> = new Set(
	[
		"Authorization",
		"DPoP",
		"Content-Type",
		"Origin",
		"Vary",
		"Retry-After",
		"Cache-Control",
		"X-Content-Type-Options",
		"Referrer-Policy",
		"WWW-Authenticate",
		REVISION_HEADER,
		BUILD_HEADER,
	].map((name) => name.toLowerCase()),
);

/**
 * The headers HTTP itself reads, by their names in lower case, which the edge naming on every answer
 * to a mount's paths would corrupt or misroute: how an answer is framed and encoded
 * (`Content-Length`, `Transfer-Encoding`, `Content-Encoding`, `Content-Range`, `Trailer`, `TE`),
 * what holds or changes its connection, hop by hop (`Connection`, `Keep-Alive`, `Proxy-Connection`,
 * `Upgrade`), a cookie it sets (`Set-Cookie`), and where it sends the client (`Location`). A mount
 * declares none of them.
 */
const HTTP_HEADERS: ReadonlySet<string> = new Set(
	[
		"Content-Length",
		"Transfer-Encoding",
		"Content-Encoding",
		"Content-Range",
		"Trailer",
		"TE",
		"Connection",
		"Keep-Alive",
		"Proxy-Connection",
		"Upgrade",
		"Set-Cookie",
		"Location",
	].map((name) => name.toLowerCase()),
);

/** A header's name, as RFC 9110 writes a field name: one token. */
const FIELD_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * A header's value, as RFC 9110 writes a field value, of visible ASCII alone: not empty, and with
 * spaces and tabs only between its characters, so it carries no line break, nothing a header would
 * trim, and nothing outside ASCII.
 */
const FIELD_VALUE = /^[!-~](?:[ \t!-~]*[!-~])?$/;

/**
 * What the edge reads of a mount as it answers each request to its paths: the headers they speak,
 * what a browser may send and read beyond them, which bodies the mount takes as they come, and what it
 * answers a caller it doesn't serve.
 */
export type MountHttp = Pick<Mount<EdgeEnv>, "headers" | "cors" | "streams" | "unserved">;

/**
 * Each mount's headers (`Mount.headers`, `Mount.cors`), by its name, checked as the edge is made, as
 * its paths and its declarations are: a name that is no header's, a value no header carries, and a
 * name HTTP reads itself (`HTTP_HEADERS`), the edge uses itself, or any other mount declares too, or
 * the same mount twice, in any case, are refused, `NotConfigured`, naming the mount and the header.
 * A header it lists for a browser alone is held to the same names, and may be another mount's too:
 * the edge names none of them. Each mount's, by its name, with whether it takes a body as it comes
 * (`Mount.streams`) and what it answers a caller it doesn't serve (`Mount.unserved`), is what the edge
 * reads of it for each request.
 */
export const mountHttp = <E extends EdgeEnv>(
	mounts: ReadonlyArray<Mount<E>>,
): ReadonlyMap<string, MountHttp> => {
	const declared = new Map<string, string>();

	for (const { name, headers, cors } of mounts) {
		for (const [header, value] of Object.entries(headers)) {
			const key = header.toLowerCase();

			if (!FIELD_NAME.test(header)) {
				throw new NotConfigured(
					`The mount "${name}" declares the header ${header}, which is no header's name: one token, as RFC 9110 writes a field name.`,
				);
			}

			if (!FIELD_VALUE.test(Predicate.isString(value) ? value : writeRevision(value.latest))) {
				throw new NotConfigured(
					`The mount "${name}" declares the header ${header} with a value no header carries: visible ASCII, with spaces only between its characters.`,
				);
			}

			if (HTTP_HEADERS.has(key)) {
				throw new NotConfigured(
					`The mount "${name}" declares the header ${header}, which HTTP reads to frame, route or keep an answer: named on every answer to its paths, it would break them.`,
				);
			}

			if (EDGE_HEADERS.has(key) || key.startsWith("access-control-")) {
				throw new NotConfigured(
					`The mount "${name}" declares the header ${header}, which the edge uses itself on every mount's paths.`,
				);
			}

			const other = declared.get(key);

			if (other !== undefined) {
				throw new NotConfigured(
					`The mount "${name}" declares the header ${header}, which the mount "${other}" declares too: each header is one mount's.`,
				);
			}

			declared.set(key, name);
		}

		for (const [way, listed] of [
			["send", cors?.sent ?? []],
			["read", cors?.read ?? []],
		] as const) {
			for (const header of listed) {
				const key = header.toLowerCase();

				if (!FIELD_NAME.test(header)) {
					throw new NotConfigured(
						`The mount "${name}" lets a browser ${way} the header ${header}, which is no header's name: one token, as RFC 9110 writes a field name.`,
					);
				}

				if (HTTP_HEADERS.has(key)) {
					throw new NotConfigured(
						`The mount "${name}" lets a browser ${way} the header ${header}, which HTTP reads to frame, route or keep an answer.`,
					);
				}

				if (EDGE_HEADERS.has(key) || key.startsWith("access-control-")) {
					throw new NotConfigured(
						`The mount "${name}" lets a browser ${way} the header ${header}, which the edge uses itself on every mount's paths.`,
					);
				}
			}
		}
	}

	return new Map(
		mounts.map(({ name, headers, cors, streams, unserved }) => [
			name,
			{
				headers,
				...(cors !== undefined && { cors }),
				...(streams !== undefined && { streams }),
				...(unserved !== undefined && { unserved }),
			},
		]),
	);
};

/**
 * The paths an edge serves, its own routes' and its mounts', as the platform reads `run_worker_first`
 * patterns: for its app, and for a deployment's router.
 */
export interface EdgePaths {
	/** Each as a `run_worker_first` pattern: the edge's own, then each mount's, in its order. */
	readonly workerFirst: ReadonlyArray<string>;
	/** Whether one of `workerFirst` takes a path. */
	readonly isEdgePath: (pathname: string) => boolean;
	/** The name of the mount whose paths take a path, when one's do. */
	readonly mountAt: (pathname: string) => string | undefined;
}

/**
 * Whether a `run_worker_first` pattern takes a path, as the platform reads the two forms the edge
 * serves: `/x/*`, everything under `/x/`, and any other, that path alone.
 */
const takes = (pattern: string, pathname: string): boolean =>
	pattern.endsWith("/*") ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern;

/** Whether a pattern is in one of the two forms: a path from the root, with no `*` but a last `/*`. */
const readable = (pattern: string): boolean =>
	pattern.startsWith("/") && !pattern.replace(/\/\*$/, "").includes("*");

/** The shortest path a pattern takes: itself, or, for `/x/*`, `/x/`. */
const shortest = (pattern: string): string => pattern.replace(/\*$/, "");

/**
 * Whether some path is taken by both patterns. One that takes the other's shortest path takes a path
 * of the other's; and when neither does, no path is both's: two single paths differ, a single path
 * not under `/x/` is no path under it, and of two trees neither is under the other.
 */
const overlap = (a: string, b: string): boolean => takes(a, shortest(b)) || takes(b, shortest(a));

/** A path an edge serves, and who serves it: the edge's own routes, or a mount, by its name. */
interface Taken {
	readonly pattern: string;
	readonly mount: string | undefined;
}

/** Who serves a path, as a refusal names them. */
const servedBy = ({ pattern, mount }: Taken) =>
	mount === undefined ? `the edge's own ${pattern}` : `the mount "${mount}"'s ${pattern}`;

/**
 * The paths an edge serves, `own` its own routes', and then each of its mounts', checked as the edge
 * is made: a deployment's mounts are its code, so a mistake in them stops every request until it is
 * fixed. A mount named as another is, a path in neither of the two forms, and a path some other
 * pattern takes too, the mount's own others among them, are refused, `NotConfigured`, naming the
 * mount and the paths.
 */
export const edgePaths = <E extends EdgeEnv>(
	own: ReadonlyArray<string>,
	mounts: ReadonlyArray<Mount<E>>,
): EdgePaths => {
	const taken: Array<Taken> = own.map((pattern) => ({ pattern, mount: undefined }));
	const names = new Set<string>();

	for (const { name, paths } of mounts) {
		if (names.has(name)) {
			throw new NotConfigured(`Two mounts are named "${name}": each mount's name is its own.`);
		}

		names.add(name);

		for (const pattern of paths) {
			if (!readable(pattern)) {
				throw new NotConfigured(
					`The mount "${name}" serves ${pattern}, which is no run_worker_first pattern the edge reads: "/x/*" for every path under /x/, or one path from the root.`,
				);
			}

			const other = taken.find((each) => overlap(each.pattern, pattern));

			if (other !== undefined) {
				throw new NotConfigured(
					`The mount "${name}" serves ${pattern}, a path ${servedBy(other)} takes too: each path is served by one.`,
				);
			}

			taken.push({ pattern, mount: name });
		}
	}

	// Frozen, the paths the app routes by and the patterns a deployment's router reads are the same
	// for the isolate's life: no cast of `workerFirst` to a mutable array changes one without the other.
	const served = Object.freeze(taken);
	const workerFirst = Object.freeze(served.map(({ pattern }) => pattern));

	return {
		workerFirst,
		isEdgePath: (pathname) => workerFirst.some((pattern) => takes(pattern, pathname)),
		mountAt: (pathname) => served.find(({ pattern }) => takes(pattern, pathname))?.mount,
	};
};
