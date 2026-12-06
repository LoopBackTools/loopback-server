import { NotConfigured } from "@loopbacktools/server/edge";
import { SafeMessage } from "@loopbacktools/server/log";
import { Cause, Exit, Option, Predicate, Result } from "effect";
import type { Schema } from "effect";
import { problem } from "../contract/index.ts";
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
import { refusalOf } from "./refusals.ts";
import type { RefusalStatus } from "./refusals.ts";

/**
 * The contract's operations, each a call to the core of the caller's workspace: what the core
 * answered, at 200, or the refusal it failed with, at the status its operation declares
 * (`refusalOf`). Over HTTP each is a route of the mount's paths, and over MCP a tool of its part
 * (./tools.ts). A call the core died of is thrown, as `CoreDied`, for the edge to answer.
 */

/**
 * One caller's call, as the edge served them: who is calling, whether through the person's own
 * credential or one of their agents', the core of their workspace, when their credential runs out,
 * and the wait a blocking call hands the core, as the surface it came on makes it: over HTTP, one that
 * tells its client nothing until it answers, and over MCP, the edge's, which tells it the call is
 * alive (`MountRequest.wait`).
 */
export interface MessagesCall {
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

/** One caller as the mount serves them: their call, but for the wait each blocking call makes. */
export type Served = Omit<MessagesCall, "wait">;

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

/** A refusal at one of an operation's statuses, as its route serves it. */
type RefusedAt<S extends RefusalStatus> = S extends 429
	? {
			readonly status: S;
			readonly contentType: "application/json";
			readonly body: Problem;
			readonly headers: { readonly "Retry-After": number };
		}
	: { readonly status: S; readonly contentType: "application/json"; readonly body: Problem };

/** Whether `status` is one of `statuses`. */
const isAt = <S extends RefusalStatus>(
	statuses: ReadonlyArray<S>,
	status: RefusalStatus,
): status is S => statuses.some((each) => each === status);

/**
 * A refusal as an operation whose refusals are at `statuses` answers it: its problem, and with a
 * 429, its `Retry-After`. One at another status is a defect.
 */
const refusedAt =
	<S extends RefusalStatus>(operation: string, statuses: ReadonlyArray<S>) =>
	(refusal: Refusal): RefusedAt<S> => {
		const { status, code, message, retryAfterSeconds } = refusalOf(refusal);

		if (!isAt(statuses, status)) {
			throw new UndeclaredRefusal(operation, refusal._tag);
		}

		const body: Problem =
			retryAfterSeconds === undefined ? { code, message } : { code, message, retryAfterSeconds };

		const refused =
			retryAfterSeconds === undefined
				? { status, contentType: "application/json", body }
				: {
						status,
						contentType: "application/json",
						body,
						headers: { "Retry-After": retryAfterSeconds },
					};

		// SAFETY: `status` is one of `S`, as `isAt` checked, and only a 429 carries `retryAfterSeconds`
		// (`refusalOf`), so only it has `headers`.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript can't narrow a type parameter by a check of one of its values
		return refused as RefusedAt<S>;
	};

/**
 * What the core answered, as the body of its route's 200, parsed against the schema the route serves
 * it with: one that doesn't match throws, and is answered with an incident.
 */
const succeeded = <S extends ZodType>(schema: S, json: Schema.Json) =>
	({ status: 200, contentType: "application/json", body: schema.parse(json) }) as const;

/** The statuses each operation's refusals are at, as the contract declares them. */
const WRITE_REFUSALS = [400, 401, 403, 404, 409, 413, 429] as const;
const CLAIM_REFUSALS = [400, 401, 403, 404, 409, 429] as const;
const READ_REFUSALS = [400, 401, 403, 404, 409] as const;
const ENTRIES_REFUSALS = [400, 401, 409] as const;

const claimRefused = refusedAt("claim", CLAIM_REFUSALS);
const releaseRefused = refusedAt("release", WRITE_REFUSALS);
const postRefused = refusedAt("post_message", WRITE_REFUSALS);
const readRefused = refusedAt("read_messages", READ_REFUSALS);
const waitRefused = refusedAt("wait_for_messages", READ_REFUSALS);
const entriesRefused = refusedAt("Board_entries", ENTRIES_REFUSALS);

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
			onFailure: claimRefused,
		}),
	release: async (call, input) => {
		// A reply is posted in a thread, so `text` names the thread it replies in. Refused here, before
		// the core, as the contract can't say it of the fields alone.
		if (input.text !== undefined && input.thread === undefined) {
			return {
				status: 400,
				contentType: "application/json",
				body: problem(
					"request.invalid",
					"A reply is posted in a thread: name the thread to release with `text`.",
				),
			} as const;
		}

		return Result.match(await asName(call, (core) => core.release(call.caller, input)), {
			onSuccess: (json) => succeeded(releasedSchema, json),
			onFailure: releaseRefused,
		});
	},
	post_message: async (call, input) =>
		Result.match(await asName(call, (core) => core.post(call.caller, input)), {
			onSuccess: (json) => succeeded(postedSchema, json),
			onFailure: postRefused,
		}),
	read_messages: async (call, input) =>
		Result.match(
			await (input.for === undefined ? settle : asName)(call, (core) =>
				core.read(call.caller, input),
			),
			{
				onSuccess: (json) => succeeded(read_messagesResponse200, json),
				onFailure: readRefused,
			},
		),
	wait_for_messages: async (call, input) =>
		Result.match(
			await (input.as === undefined ? settle : asName)(call, (core) =>
				core.wait(call.caller, input, call.wait()),
			),
			{
				onSuccess: (json) => succeeded(pageSchema, json),
				onFailure: waitRefused,
			},
		),
	Workspace_boards: async (call) =>
		Result.match(await settle(call, (core) => core.boards(call.caller)), {
			onSuccess: (json) => succeeded(boardsSchema, json),
			onFailure: refusedAt("Workspace_boards", []),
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
			body: problem("live.upgrade_required", "Open the live socket as a WebSocket upgrade."),
		}) as const,
} satisfies Operations<MessagesCall>;
