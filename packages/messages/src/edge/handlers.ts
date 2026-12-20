import { agentRefusal, CORE_BEHIND, RetryLater } from "@loopbacktools/server/edge";
import type { Looking } from "@loopbacktools/server/edge";
import { CallFailed, CODE_TEXT, isCallFailed, SafeMessage } from "@loopbacktools/server/log";
import { Schema } from "effect";
import { problem } from "../contract/index.ts";
import { ProblemCode } from "../contract/schema.ts";
import { WatchOnly } from "../domain/errors.ts";
import { refusalOf } from "../domain/refusals.ts";
import type { PauseAnswer, RefusalStatus } from "../domain/refusals.ts";
import { upgradeFailureOf } from "../rpc/calls.ts";
import type {
	Answer,
	MessagesCaller,
	MessagesCoreCalls,
	Refusal,
	Refused,
	Wait,
	Beside,
	ToldAnswer,
} from "../rpc/types.ts";
import type { ZodType } from "zod";
import type { Operations } from "./generated/app.gen.ts";
import {
	boardsSchema,
	claimResponse200,
	pageSchema,
	postedSchema,
	read_messagesResponse200,
	releasedSchema,
} from "./generated/schemas.gen.ts";
import type { Problem } from "./generated/schemas.gen.ts";
import { NEXT } from "./next.ts";

/**
 * The contract's operations, each a call to the core of the caller's workspace: what the core
 * answered, at 200, or the refusal it answered with, at the status its operation declares, as the
 * surface the call came on writes a refusal (`refused`). Over HTTP each is a
 * route of the mount's paths, and over MCP a tool of its part (./tools.ts). A call that came to no
 * answer of its own is thrown, as the core's adapter raised it (`CallFailed`), for the edge to answer.
 */

/**
 * One caller's call, as the edge served them: who is calling, whether through the person's own
 * credential or one of their agents', the core of their workspace, when their credential runs out,
 * and the wait a blocking call hands the core, as the surface it came on makes it: over HTTP, one that
 * tells its client nothing until it answers, and over MCP, the edge's, which tells it the call is
 * alive (`MountRequest.wait`).
 */
export interface MessagesCall {
	/**
	 * The surface the call came on, as the server's edge names an agent's (`AgentCaller.surface`): a
	 * route of the mount's paths, or a tool on the edge's MCP server, which writes a refusal as an
	 * agent reads one (`refused`).
	 */
	readonly surface: "http" | "mcp";
	readonly caller: MessagesCaller;
	/**
	 * Whether through the person's own credential, which only watches, or one of their agents', as the
	 * gate let them in: the edge's alone to know, which never reaches the core (`asName`).
	 */
	readonly as: "person" | "agent";
	/** The workspace the gate let them into, whose core `core` reaches. */
	readonly workspace: string;
	/**
	 * The core of the caller's workspace, reached as a call first needs it, so a caller who never
	 * calls it, as one listing its tools, never asks the deployment for it (`MessagesCores.of`), once
	 * it speaks the edge's revision of Messages' contract or a later one: one still behind is refused,
	 * thrown as the server's edge throws it (`RetryLater`), as the server's edge checks its own core
	 * (`revisionCheck`). Each call to it is refused once the caller's credential has run out, however
	 * long the call has gone on (`Looking`).
	 */
	readonly core: () => Promise<Looking<MessagesCoreCalls>>;
	/** When the caller's credential runs out, in epoch milliseconds: `Infinity` for one that never does. */
	readonly expiresAt: number;
	/** Throws the edge's refusal once the caller's credential has run out (`stillIn`). */
	readonly look: () => void;
	/** The wait one blocking call hands the core, made as the call is. */
	readonly wait: () => Wait;
}

/**
 * One caller as the mount serves them: their call, but for the surface it comes on and the wait each
 * blocking call makes.
 */
export type Served = Omit<MessagesCall, "surface" | "wait">;

/**
 * A refusal at a status its operation doesn't declare: the core refused a call with a refusal the
 * contract doesn't give that call. It names the refusal's code, which holds nothing a caller wrote.
 */
export class UndeclaredRefusal extends Error {
	static readonly [SafeMessage] = "A call was refused at a status its operation doesn't declare.";
	override readonly name = "UndeclaredRefusal";
	readonly operation: string;
	readonly refusal: string;
	constructor(operation: string, refusal: string) {
		super(UndeclaredRefusal[SafeMessage]);
		this.operation = operation;
		this.refusal = refusal;
	}
}

/** What a person's or an agent's call came to: its body, at 200, or a refusal at its status. */
export type Answered<Body> = ToldAnswer<Body>;

/**
 * What a call to the core failed with, for the edge to answer: a core behind the revision this edge
 * reads, as after a rollback, ran nothing, so its caller tries again (`RetryLater`, `CORE_BEHIND`);
 * anything else as it came. A core that isn't configured stays the `CallFailed` its adapter raised,
 * which the edge answers 500 `server.not_configured`, saying what the setting must be, with the
 * server's own move, never as a call that died; the adapter paged it, so the edge logs nothing more.
 */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- what a call rejects with is anything thrown, read by its class alone and handed on
const failureFor = (cause: unknown): unknown =>
	isCallFailed(cause) && cause.code === "CoreBehind" ? new RetryLater(CORE_BEHIND) : cause;

/**
 * What the core answered a call, `answer` made of the caller's core, with: its body, at 200, or its
 * refusal. A core the deployment can't give, as one being made, or one behind the edge's revision, is
 * thrown as the deployment or the check threw it (`MessagesCall.core`); a call that came to no answer
 * of its own as `failureFor` says. Each for the edge to answer.
 */
export const settle = async <Body>(
	call: Pick<MessagesCall, "core">,
	answer: (core: MessagesCoreCalls) => Promise<ToldAnswer<Body>>,
): Promise<Answered<Body>> => {
	const core = await call.core();

	try {
		return await answer(core);
	} catch (error) {
		throw failureFor(error);
	}
};

/**
 * What the core answered a call it refuses nothing, as a task's check: its body, thrown as `settle`
 * throws.
 */
export const unrefused = async <Body>(
	call: Pick<MessagesCall, "core">,
	answer: (core: MessagesCoreCalls) => Promise<Answer<200, Body>>,
): Promise<Body> => {
	const core = await call.core();

	try {
		return (await answer(core)).body;
	} catch (error) {
		throw failureFor(error);
	}
};

/**
 * What only a name does, a claim, a write, or a read, a wait or a follow for a name: refused before the
 * core is called to a caller through the person's own credential, which only watches (`WatchOnly`),
 * as the edge decides what a caller's credential allows and the core never hears it
 * (docs/architecture.md, "The ports"); otherwise answered as the core answers it (`settle`).
 */
export const asName = async <Body>(
	call: Pick<MessagesCall, "core" | "as">,
	answer: (core: MessagesCoreCalls) => Promise<ToldAnswer<Body>>,
): Promise<Answered<Body>> =>
	call.as === "agent" ? settle(call, answer) : refusalOf(new WatchOnly());

/** Every status the core refuses a live socket at, as a read of the same is refused. */
const REFUSED_AT: ReadonlySet<number> = new Set<RefusalStatus>([403, 404, 409, 422, 429]);

/** A refusal's problem, as the core answers a live socket it doesn't open with. */
const decodeProblem = Schema.decodeUnknownPromise(
	Schema.Struct({
		code: ProblemCode,
		message: Schema.String,
		retryAfterSeconds: Schema.optionalKey(Schema.Number),
	}),
);

/** Whether `status` is one the core refuses a live socket at. */
const isRefusalStatus = (status: number): status is RefusalStatus => REFUSED_AT.has(status);

/**
 * The refusal the core answered a live socket's upgrade with, `answer`, other than a 101: its status,
 * and its problem. A socket it couldn't open is thrown as the `CallFailed` the core's answer says,
 * the one its adapter paged as it read the answer (`upgradeFailureOf`), so the edge writes no second
 * line of it: a 503, a store that didn't answer; a 500 `server.not_configured`, a deployment that
 * can't run it, which the edge answers so; any other 500, a defect the core logged, naming the
 * core's incident. An answer at any other status is no answer the core gives, and is thrown as one
 * its operation doesn't declare (`UndeclaredRefusal`), a defect the edge logs.
 */
export const liveRefusal = async (answer: Response): Promise<Refusal<RefusalStatus>> => {
	const { status } = answer;
	const paged = upgradeFailureOf(answer);

	if (paged !== undefined) {
		throw paged;
	}

	if (status === 503) {
		throw new CallFailed({
			error: { code: "StoreUnreachable", message: CODE_TEXT.StoreUnreachable },
			call: "fetch",
		});
	}

	if (status === 500) {
		const body = await decodeProblem(await answer.json()).catch(() => undefined);

		throw new CallFailed({
			error:
				body?.code === "server.not_configured"
					? { code: "NotConfigured", message: body.message }
					: { code: "CallDied", message: CODE_TEXT.CallDied },
			call: "fetch",
		});
	}

	if (!isRefusalStatus(status)) {
		throw new UndeclaredRefusal("Board_live", String(status));
	}

	return { status, body: await decodeProblem(await answer.json()) };
};

/** A status a call is refused at: a refusal's, or the 400 of a call the contract can't say is wrong. */
type RefusedStatus = RefusalStatus | 400;

/** A refusal at one of an operation's statuses, as its route serves it over HTTP: its problem. */
type ProblemAt<S extends RefusedStatus> = S extends 429
	? {
			readonly status: S;
			readonly contentType: "application/json";
			readonly body: Problem;
			readonly headers: { readonly "Retry-After": number };
		}
	: { readonly status: S; readonly contentType: "application/json"; readonly body: Problem };

/**
 * A refusal at one of an agent's operation's statuses: over HTTP its problem, or over MCP the agent
 * refusal, as text.
 */
type RefusedAt<S extends RefusedStatus> =
	| ProblemAt<S>
	| (S extends 429
			? {
					readonly status: S;
					readonly contentType: "text/plain";
					readonly body: string;
					readonly headers: { readonly "Retry-After": number };
				}
			: { readonly status: S; readonly contentType: "text/plain"; readonly body: string });

/** A refusal over HTTP: its `Problem`, as JSON, and with a 429, its `Retry-After`. */
const problemAt = <S extends RefusedStatus>({
	status,
	body,
}: Refusal<S> | PauseAnswer): ProblemAt<S> => {
	const { retryAfterSeconds } = body;

	const answer =
		retryAfterSeconds === undefined
			? { status, contentType: "application/json", body }
			: {
					status,
					contentType: "application/json",
					body,
					headers: { "Retry-After": retryAfterSeconds },
				};

	// SAFETY: `status` is `S`, a pause's among them, as `declaredBy` refuses one its route doesn't
	// declare. Only a 429 carries `retryAfterSeconds`, a refusal's (`refusalOf`) and a pause's
	// (`answerTo`) alike, so only it has `headers`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript can't narrow a type parameter by a check of one of its values
	return answer as ProblemAt<S>;
};

/**
 * A refusal as the surface `call` came on writes it, as the server's edge writes its own (`refusal`
 * in packages/server/src/edge/agent.ts): over MCP, the agent refusal Loopback's edge writes for every
 * tool (`agentRefusal`), as the text of the tool's error, its move the code's own (`NEXT`), or for a
 * pause, whose code is the host's, the server's for a code it doesn't know, and with a 429, its
 * `Retry-After`, which no tool's result carries; over HTTP, its problem (`problemAt`).
 */
export const refused = <S extends RefusedStatus>(
	call: Pick<MessagesCall, "surface">,
	refusal: Refusal<S> | PauseAnswer,
): RefusedAt<S> => {
	if (call.surface === "http") {
		return problemAt(refusal);
	}

	const { status, body } = refusal;
	const { code, message, retryAfterSeconds } = body;
	const move = "paused" in refusal ? {} : { next: NEXT[refusal.body.code] };

	const answer =
		retryAfterSeconds === undefined
			? { status, contentType: "text/plain", body: agentRefusal({ code, message, ...move }) }
			: {
					status,
					contentType: "text/plain",
					body: agentRefusal({ code, message, retryAfterSeconds, ...move }),
					headers: { "Retry-After": retryAfterSeconds },
				};

	// SAFETY: as `problemAt`'s: only a 429 carries `retryAfterSeconds`, so only it has `headers`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript can't narrow a type parameter by a check of one of its values
	return answer as RefusedAt<S>;
};

/** Whether `status` is one of `statuses`. */
const isAt = <S extends RefusalStatus>(
	statuses: ReadonlyArray<S>,
	status: RefusalStatus,
): status is S => statuses.some((each) => each === status);

/**
 * A refusal the core answered an operation whose refusals are at `statuses` with. One at another
 * status is a defect.
 */
const declaredBy = <S extends RefusalStatus>(
	operation: string,
	statuses: ReadonlyArray<S>,
	refusal: Refused,
): Refusal<S> | PauseAnswer => {
	const { status, body } = refusal;

	if (!isAt(statuses, status)) {
		throw new UndeclaredRefusal(operation, body.code);
	}

	if ("paused" in refusal) {
		return refusal;
	}

	return { status, body: refusal.body };
};

/** A refusal of an operation only HTTP serves, at its statuses, as its problem (`problemAt`). */
const problemsAt =
	<S extends RefusalStatus>(operation: string, statuses: ReadonlyArray<S>) =>
	(refusal: Refused): ProblemAt<S> =>
		problemAt(declaredBy(operation, statuses, refusal));

/**
 * A refusal of an agent's operation, at its statuses, as the surface `call` came on writes it
 * (`refused`).
 */
const refusedAt =
	<S extends RefusalStatus>(operation: string, statuses: ReadonlyArray<S>) =>
	(call: Pick<MessagesCall, "surface">) =>
	(refusal: Refused): RefusedAt<S> =>
		refused(call, declaredBy(operation, statuses, refusal));

/**
 * What the core answered, as the body of its route's 200, parsed against the schema the route serves
 * it with: one that doesn't match throws, and is answered with an incident.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the core's answer is parsed here, by the route's own schema, as the route serves it
const succeeded = <S extends ZodType>(schema: S, body: unknown) =>
	({ status: 200, contentType: "application/json", body: schema.parse(body) }) as const;

/**
 * What the core answered, as its route serves it, and beside it, for a tool's words (tools.ts), what
 * the board knew (`Beside`): a route serves the body alone.
 */
const told = <S extends ZodType>(
	schema: S,
	{ body, lapses, wrote }: { readonly body: unknown } & typeof Beside.Type,
) => ({ ...succeeded(schema, body), lapses, wrote });

/**
 * The statuses each operation's refusals are at, as the contract declares them. The 400 each declares
 * too is the contract's own, for a request it doesn't take, never a refusal's; and the 401 is the
 * gate's, before the mount.
 */
const WRITE_REFUSALS = [403, 404, 409, 422, 429] as const;
const READ_REFUSALS = [403, 404, 409, 422] as const;
const ENTRIES_REFUSALS = [409, 422] as const;

const claimRefused = refusedAt("claim", WRITE_REFUSALS);
const releaseRefused = refusedAt("release", WRITE_REFUSALS);
const postRefused = refusedAt("post_message", WRITE_REFUSALS);
const readRefused = refusedAt("read_messages", READ_REFUSALS);

/** A wait task's result, refused as `wait_for_messages` refuses its blocking call. */
export const waitRefused = refusedAt("wait_for_messages", READ_REFUSALS);

const entriesRefused = problemsAt("Board_entries", ENTRIES_REFUSALS);

/**
 * Why a wait that names no holder token as `as` is refused, before the core: only a wait on
 * everything on a board (`everything: true`) waits as no name, so another waits for nothing. Read by
 * `wait_for_messages`, and by a call answered with a task, which is refused inline, as the blocking
 * call is (`WAIT_TASKS.decide` in ./waiting.ts).
 */
export const unnamedWait = (input: {
	readonly as?: string | undefined;
	readonly everything?: boolean | undefined;
	readonly ack?: string | undefined;
}): Refusal<400> | undefined =>
	unheldAck(input) ??
	(input.as === undefined && input.everything !== true
		? {
				status: 400,
				body: {
					code: "request.invalid",
					message:
						"This wait names no holder token as `as`, which a wait needs unless it waits on everything on a board (`everything: true`).",
				},
			}
		: undefined);

/**
 * The board a call for a name, or a read of a board, is on, as its answer names it: its `board`, or
 * the board its token names, before the token's first dot (`newToken` in src/core/board/names.ts).
 */
export const boardOfCall = (board: string | undefined, token: string | undefined): string =>
	board ?? (token === undefined ? "" : token.slice(0, Math.max(0, token.indexOf("."))));

/**
 * Why `ack` with no holder is refused, before the core: it acknowledges an answer for a name, so it
 * needs the name's token, as `as` on a wait or `for` on a read.
 */
export const unheldAck = (input: {
	readonly ack?: string | undefined;
	readonly as?: string | undefined;
	readonly for?: string | undefined;
}): Refusal<400> | undefined =>
	input.ack !== undefined && input.as === undefined && input.for === undefined
		? {
				status: 400,
				body: {
					code: "request.invalid",
					message:
						"ack acknowledges an answer for your name, so it needs your token as `as`, or `for` on a read.",
				},
			}
		: undefined;

/** What a request to a board's live socket that isn't an upgrade is told: why it is refused. */
export const LIVE_UPGRADE_REQUIRED = "A board's live socket opens only as a WebSocket upgrade.";

/**
 * The contract's operations, for the caller of each request (`MessagesCall`). What only a name does
 * is refused to a person's own credential before the core (`asName`). The live socket is opened by
 * its own route, before these (live.ts): a generated route can't hand back a socket, so `Board_live`
 * here only answers a request that isn't an upgrade, which that route answers first.
 */
export const operations = {
	claim: async (call, input) => {
		const answer = await asName(call, (core) => core.claim(call.caller, input));

		return answer.status === 200 ? told(claimResponse200, answer) : claimRefused(call)(answer);
	},
	release: async (call, input) => {
		// `leave` stops following a thread, so it needs the thread. Refused here, before the core, as
		// the contract can't say it of the fields alone. `leave: false` asks nothing, so it is taken.
		if (input.leave === true && input.thread === undefined) {
			return refused(call, {
				status: 400,
				body: {
					code: "request.invalid",
					message: "leave stops following a thread, so it needs the thread.",
				},
			});
		}

		// A reply is posted in a thread, so `text` names the thread it replies in. Refused here, before
		// the core, as the contract can't say it of the fields alone.
		if (input.text !== undefined && input.thread === undefined) {
			return refused(call, {
				status: 400,
				body: {
					code: "request.invalid",
					message:
						"This release replies with `text` but names no `thread`: a reply is posted in the thread released.",
				},
			});
		}

		const answer = await asName(call, (core) => core.release(call.caller, input));

		return answer.status === 200
			? succeeded(releasedSchema, answer.body)
			: releaseRefused(call)(answer);
	},
	post_message: async (call, input) => {
		const answer = await asName(call, (core) => core.post(call.caller, input));

		return answer.status === 200 ? succeeded(postedSchema, answer.body) : postRefused(call)(answer);
	},
	read_messages: async (call, input) => {
		const unheld = unheldAck(input);

		if (unheld !== undefined) {
			return refused(call, unheld);
		}

		const answer = await (input.for === undefined ? settle : asName)(call, (core) =>
			core.read(call.caller, input),
		);

		return answer.status === 200
			? told(read_messagesResponse200, answer)
			: readRefused(call)(answer);
	},
	wait_for_messages: async (call, input) => {
		const unnamed = unnamedWait(input);

		if (unnamed !== undefined) {
			return refused(call, unnamed);
		}

		const answer = await (input.as === undefined ? settle : asName)(call, (core) =>
			core.wait(call.caller, input, call.wait()),
		);

		return answer.status === 200 ? told(pageSchema, answer) : waitRefused(call)(answer);
	},
	Workspace_boards: async (call) => {
		const answer = await settle(call, (core) => core.boards(call.caller));

		return answer.status === 200
			? succeeded(boardsSchema, answer.body)
			: problemsAt("Workspace_boards", [])(answer);
	},
	Board_entries: async (call, { board, after, limit }) => {
		const answer = await settle(call, (core) =>
			core.read(call.caller, after === undefined ? { board, limit } : { board, after, limit }),
		);

		return answer.status === 200 ? succeeded(pageSchema, answer.body) : entriesRefused(answer);
	},
	Board_live: () =>
		({
			status: 426,
			body: problem("live.upgrade_required", LIVE_UPGRADE_REQUIRED),
		}) as const,
} satisfies Operations<MessagesCall>;
