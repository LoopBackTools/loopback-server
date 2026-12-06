import type { Budgets } from "@loopbacktools/server/edge";
import { isRemote, SafeMessage } from "@loopbacktools/server/log";
import { Cause, Exit, Option, Result } from "effect";
import type { Schema } from "effect";
import { problem } from "../contract/index.ts";
import type { Refusal } from "../domain/errors.ts";
import { decodeExit } from "../rpc.ts";
import type { ExitJson, MessagesCaller, MessagesCoreRpc, Wait } from "../rpc.ts";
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
 * The contract's operations over HTTP, each a call to the core of the caller's workspace: what the
 * core answered, at 200, or the refusal it failed with, at the status its operation declares
 * (`refusalOf`). A call the core died of is thrown, as `CoreDied`, and answered with an incident.
 */

/**
 * One request's call: who is calling, the core of their workspace, how long they may wait, and the
 * wait a blocking call hands the core, as the surface it came on makes it: over HTTP, one that tells
 * its client nothing until it answers, and over MCP, one that tells it the call is alive
 * (src/edge/waiting.ts, `waitOn`).
 */
export interface MessagesCall {
	readonly caller: MessagesCaller;
	/** The workspace the gate let them into, whose core `core` is. */
	readonly workspace: string;
	readonly core: MessagesCoreRpc;
	readonly budgets: Budgets;
	/** When the caller's credential runs out, in epoch milliseconds. */
	readonly expiresAt: number;
	/** The request's signal, which aborts as its client leaves. */
	readonly signal: AbortSignal;
	/** The wait one blocking call hands the core, made as the call is. */
	readonly wait: () => Wait;
}

/**
 * A call the core died of, which the core logged where it happened. It holds the call and the
 * workspace, for the edge's line that names the request, and says nothing of what failed.
 */
export class CoreDied extends Error {
	static readonly [SafeMessage] = "A call to the core died, which the core logged.";
	override readonly name = "CoreDied";
	/** The core's method. */
	readonly call: string;
	readonly workspace: string;
	constructor(call: string, workspace: string) {
		super(CoreDied[SafeMessage]);
		this.call = call;
		this.workspace = workspace;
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
 * What the core answered a call with: its success, as JSON, or its refusal. One it died of, or that
 * failed over RPC, is thrown as `CoreDied`.
 */
export const settle = async (
	call: Pick<MessagesCall, "workspace">,
	method: string,
	answer: Promise<ExitJson>,
): Promise<Result.Result<Schema.Json, Refusal>> => {
	let json: ExitJson;

	try {
		json = await answer;
	} catch (error) {
		if (isRemote(error)) {
			throw new CoreDied(method, call.workspace);
		}

		throw error;
	}

	return settled(decodeExit(json), method, call.workspace);
};

/** A decoded Exit as a call's outcome: its success or its refusal; what it died of is `CoreDied`. */
export const settled = (
	exit: Exit.Exit<Schema.Json, Refusal>,
	method: string,
	workspace: string,
): Result.Result<Schema.Json, Refusal> => {
	if (Exit.isSuccess(exit)) {
		return Result.succeed(exit.value);
	}

	const refusal = Cause.findErrorOption(exit.cause);

	if (Option.isSome(refusal)) {
		return Result.fail(refusal.value);
	}

	throw new CoreDied(method, workspace);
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
 * The contract's operations, for the caller of each request (`MessagesCall`). The live socket is
 * opened by its own route, before these (live.ts): a generated route can't hand back a socket, so
 * `Board_live` here only answers a request that isn't an upgrade, which that route answers first.
 */
export const operations = {
	claim: async (call, input) =>
		Result.match(await settle(call, "claim", call.core.claim(call.caller, input)), {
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

		return Result.match(await settle(call, "release", call.core.release(call.caller, input)), {
			onSuccess: (json) => succeeded(releasedSchema, json),
			onFailure: releaseRefused,
		});
	},
	post_message: async (call, input) =>
		Result.match(await settle(call, "post", call.core.post(call.caller, input)), {
			onSuccess: (json) => succeeded(postedSchema, json),
			onFailure: postRefused,
		}),
	read_messages: async (call, input) =>
		Result.match(await settle(call, "read", call.core.read(call.caller, input)), {
			onSuccess: (json) => succeeded(read_messagesResponse200, json),
			onFailure: readRefused,
		}),
	wait_for_messages: async (call, input) =>
		Result.match(await settle(call, "wait", call.core.wait(call.caller, input, call.wait())), {
			onSuccess: (json) => succeeded(pageSchema, json),
			onFailure: waitRefused,
		}),
	Workspace_boards: async (call) =>
		Result.match(await settle(call, "boards", call.core.boards(call.caller)), {
			onSuccess: (json) => succeeded(boardsSchema, json),
			onFailure: refusedAt("Workspace_boards", []),
		}),
	Board_entries: async (call, { board, after, limit }) =>
		Result.match(
			await settle(
				call,
				"read",
				call.core.read(
					call.caller,
					after === undefined ? { board, limit } : { board, after, limit },
				),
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
