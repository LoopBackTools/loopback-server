import { agentRefusal, NotConfigured } from "@loopbacktools/server/edge";
import { SafeMessage } from "@loopbacktools/server/log";
import { Cause, Exit, Option, Predicate, Result } from "effect";
import type { Schema } from "effect";
import { problem } from "../contract/index.ts";
import type { ProblemCode } from "../contract/index.ts";
import { WatchOnly } from "../domain/errors.ts";
import type { Refusal } from "../domain/errors.ts";
import { decodeAnswer } from "../rpc.ts";
import type { CoreFailure, ExitJson, MessagesCaller, MessagesCoreRpc, Wait } from "../rpc.ts";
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
import { refusalOf } from "./refusals.ts";
import type { RefusalAnswer, RefusalStatus } from "./refusals.ts";

/**
 * The contract's operations, each a call to the core of the caller's workspace: what the core
 * answered, at 200, or the refusal it failed with, at the status its operation declares
 * (`refusalOf`), as the surface the call came on writes a refusal (`refused`). Over HTTP each is a
 * route of the mount's paths, and over MCP a tool of its part (./tools.ts). A call the core died of
 * is thrown, as `CoreDied`, for the edge to answer.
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
	 * calls it, as one listing its tools, never asks the deployment for it (`MessagesCores.of`).
	 */
	readonly core: () => MessagesCoreRpc;
	/** When the caller's credential runs out, in epoch milliseconds: `Infinity` for one that never does. */
	readonly expiresAt: number;
	/** The wait one blocking call hands the core, made as the call is. */
	readonly wait: () => Wait;
}

/**
 * One caller as the mount serves them: their call, but for the surface it comes on and the wait each
 * blocking call makes.
 */
export type Served = Omit<MessagesCall, "surface" | "wait">;

/**
 * A call the core died of, which the core logged where it happened, at its boundary (`answeredAt`),
 * and answered with fixed text. It came back over RPC, as its answer's Exit, so it is marked as a
 * failure that came back over RPC is (`remote`), for the edge to log as one, a warning naming the
 * request, and answer with an incident. It says nothing of what failed.
 */
export class CoreDied extends Error {
	static readonly [SafeMessage] = "A call to Messages' core died, which the core logged.";
	override readonly name = "CoreDied";
	readonly remote = true;
	constructor() {
		super(CoreDied[SafeMessage]);
	}
}

/**
 * A refusal at a status its operation doesn't declare: the core refused a call with a refusal the
 * contract doesn't give that call. It names the refusal's tag, which holds nothing a caller wrote.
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

/**
 * What the core answered a call, `answer` made of the caller's core, with: its success, as JSON, or
 * its refusal. A core the deployment can't give, as one being made, is thrown as the deployment threw
 * it (`MessagesCores.of`); one that rejected, over RPC, as it rejected; and what it died of as
 * `CoreDied`, and a core that isn't configured as the edge's `NotConfigured` (`settled`), each for
 * the edge to answer.
 */
export const settle = async (
	call: Pick<MessagesCall, "core">,
	answer: (core: MessagesCoreRpc) => Promise<ExitJson>,
): Promise<Result.Result<Schema.Json, Refusal>> => settled(decodeAnswer(await answer(call.core())));

/**
 * What only a name does, a claim, a write, or a read, a wait or a follow for a name: refused before the
 * core is called to a caller through the person's own credential, which only watches (`WatchOnly`),
 * as the edge decides what a caller's credential allows and the core never hears it
 * (docs/architecture.md, "The ports"); otherwise answered as the core answers it (`settle`).
 */
export const asName = async (
	call: Pick<MessagesCall, "core" | "as">,
	answer: (core: MessagesCoreRpc) => Promise<ExitJson>,
): Promise<Result.Result<Schema.Json, Refusal>> =>
	call.as === "agent" ? settle(call, answer) : Result.fail(new WatchOnly());

/**
 * A decoded Exit as a call's outcome: its success or its refusal. A core that isn't configured is
 * thrown as the edge's `NotConfigured`, saying what the setting must be, which the edge answers
 * `server.not_configured`, never as a call that died; what it died of is `CoreDied`.
 */
export const settled = (
	exit: Exit.Exit<Schema.Json, CoreFailure>,
): Result.Result<Schema.Json, Refusal> => {
	if (Exit.isSuccess(exit)) {
		return Result.succeed(exit.value);
	}

	const failure = Cause.findErrorOption(exit.cause);

	if (Option.isNone(failure)) {
		throw new CoreDied();
	}

	if (Predicate.isTagged(failure.value, "CoreNotConfigured")) {
		throw new NotConfigured(failure.value.message);
	}

	return Result.fail(failure.value);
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

/** What a call is refused with, at its status, before the surface it came on writes it. */
interface Refusing<S extends RefusedStatus> {
	readonly status: S;
	readonly code: ProblemCode;
	readonly message: string;
	/** With a 429: whole seconds, at least one, as `Retry-After` carries them. */
	readonly retryAfterSeconds?: number;
}

/** A refusal over HTTP: its `Problem`, as JSON, and with a 429, its `Retry-After`. */
const problemAt = <S extends RefusedStatus>({
	status,
	code,
	message,
	retryAfterSeconds,
}: Refusing<S>): ProblemAt<S> => {
	const answer =
		retryAfterSeconds === undefined
			? { status, contentType: "application/json", body: { code, message } }
			: {
					status,
					contentType: "application/json",
					body: { code, message, retryAfterSeconds },
					headers: { "Retry-After": retryAfterSeconds },
				};

	// SAFETY: `status` is `S`, and only a 429 carries `retryAfterSeconds` (`refusalOf`), so only it
	// has `headers`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript can't narrow a type parameter by a check of one of its values
	return answer as ProblemAt<S>;
};

/**
 * A refusal as the surface `call` came on writes it, as the server's edge writes its own (`refusal`
 * in packages/server/src/edge/agent.ts): over MCP, the agent refusal Loopback's edge writes for every
 * tool (`agentRefusal`), as the text of the tool's error, its move the code's own (`NEXT`), and with a
 * 429, its `Retry-After`, which no tool's result carries; over HTTP, its problem (`problemAt`).
 */
export const refused = <S extends RefusedStatus>(
	call: Pick<MessagesCall, "surface">,
	refusing: Refusing<S>,
): RefusedAt<S> => {
	if (call.surface === "http") {
		return problemAt(refusing);
	}

	const { status, code, message, retryAfterSeconds } = refusing;
	const next = NEXT[code];

	const answer =
		retryAfterSeconds === undefined
			? { status, contentType: "text/plain", body: agentRefusal({ code, message, next }) }
			: {
					status,
					contentType: "text/plain",
					body: agentRefusal({ code, message, retryAfterSeconds, next }),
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
 * A refusal as an operation whose refusals are at `statuses` refuses it (`refusalOf`). One at another
 * status is a defect.
 */
const declaredBy = <S extends RefusalStatus>(
	operation: string,
	statuses: ReadonlyArray<S>,
	refusal: Refusal,
): Refusing<S> => {
	const answer: RefusalAnswer = refusalOf(refusal);
	const { status } = answer;

	if (!isAt(statuses, status)) {
		throw new UndeclaredRefusal(operation, refusal._tag);
	}

	return { ...answer, status };
};

/** A refusal of an operation only HTTP serves, at its statuses, as its problem (`problemAt`). */
const problemsAt =
	<S extends RefusalStatus>(operation: string, statuses: ReadonlyArray<S>) =>
	(refusal: Refusal): ProblemAt<S> =>
		problemAt(declaredBy(operation, statuses, refusal));

/**
 * A refusal of an agent's operation, at its statuses, as the surface `call` came on writes it
 * (`refused`).
 */
const refusedAt =
	<S extends RefusalStatus>(operation: string, statuses: ReadonlyArray<S>) =>
	(call: Pick<MessagesCall, "surface">) =>
	(refusal: Refusal): RefusedAt<S> =>
		refused(call, declaredBy(operation, statuses, refusal));

/**
 * What the core answered, as the body of its route's 200, parsed against the schema the route serves
 * it with: one that doesn't match throws, and is answered with an incident.
 */
const succeeded = <S extends ZodType>(schema: S, json: Schema.Json) =>
	({ status: 200, contentType: "application/json", body: schema.parse(json) }) as const;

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
}): Refusing<400> | undefined =>
	input.as === undefined && input.everything !== true
		? {
				status: 400,
				code: "request.invalid",
				message:
					"This wait names no holder token as `as`, which a wait needs unless it waits on everything on a board (`everything: true`).",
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
	claim: async (call, input) =>
		Result.match(await asName(call, (core) => core.claim(call.caller, input)), {
			onSuccess: (json) => succeeded(claimResponse200, json),
			onFailure: claimRefused(call),
		}),
	release: async (call, input) => {
		// A reply is posted in a thread, so `text` names the thread it replies in. Refused here, before
		// the core, as the contract can't say it of the fields alone.
		if (input.text !== undefined && input.thread === undefined) {
			return refused(call, {
				status: 400,
				code: "request.invalid",
				message:
					"This release replies with `text` but names no `thread`: a reply is posted in the thread released.",
			});
		}

		return Result.match(await asName(call, (core) => core.release(call.caller, input)), {
			onSuccess: (json) => succeeded(releasedSchema, json),
			onFailure: releaseRefused(call),
		});
	},
	post_message: async (call, input) =>
		Result.match(await asName(call, (core) => core.post(call.caller, input)), {
			onSuccess: (json) => succeeded(postedSchema, json),
			onFailure: postRefused(call),
		}),
	read_messages: async (call, input) =>
		Result.match(
			await (input.for === undefined ? settle : asName)(call, (core) =>
				core.read(call.caller, input),
			),
			{
				onSuccess: (json) => succeeded(read_messagesResponse200, json),
				onFailure: readRefused(call),
			},
		),
	wait_for_messages: async (call, input) => {
		const unnamed = unnamedWait(input);

		if (unnamed !== undefined) {
			return refused(call, unnamed);
		}

		return Result.match(
			await (input.as === undefined ? settle : asName)(call, (core) =>
				core.wait(call.caller, input, call.wait()),
			),
			{
				onSuccess: (json) => succeeded(pageSchema, json),
				onFailure: waitRefused(call),
			},
		);
	},
	Workspace_boards: async (call) =>
		Result.match(await settle(call, (core) => core.boards(call.caller)), {
			onSuccess: (json) => succeeded(boardsSchema, json),
			onFailure: problemsAt("Workspace_boards", []),
		}),
	Board_entries: async (call, { board, after, limit }) =>
		Result.match(
			await settle(call, (core) =>
				core.read(call.caller, after === undefined ? { board, limit } : { board, after, limit }),
			),
			{
				onSuccess: (json) => succeeded(pageSchema, json),
				onFailure: entriesRefused,
			},
		),
	Board_live: () =>
		({
			status: 426,
			body: problem("live.upgrade_required", LIVE_UPGRADE_REQUIRED),
		}) as const,
} satisfies Operations<MessagesCall>;
