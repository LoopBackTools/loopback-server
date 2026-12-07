import { SafeMessage } from "@loopbacktools/server/log";
import { isRestart, Outdated, storeCalls } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { Effect, Schema } from "effect";
import { decodeExit, RESTART_REASON, StoreUnanswered } from "./rpc.ts";
import type { BoardEnvelope, BoardOperation, StoreStub } from "./rpc.ts";
import { DIRECTORY_ANSWERS } from "./directory.ts";
import type { DirectoryArguments, DirectoryOperation } from "./directory.ts";
import { marksOf } from "./storage.ts";

/**
 * How Messages' stores, its boards and its directories, are called, by the core and by a board
 * telling its directory of itself, as the server's stores are (`storeClient` in
 * packages/server/src/core/space/rpc.ts): each kind of store serves its operations through one
 * `call(operation, args, envelope)`, the envelope naming the code making it (`Calling` in
 * `@loopbacktools/server/restart`), and answers with its Exit, encoded (`encodeExit` in rpc.ts),
 * which the caller decodes. Every call is made by the server's own rule (`storeCalls`): one a store
 * never answered is made again where the store's operation is safe to run twice
 * (`BOARD_SAFE_TWICE`, `DIRECTORY_SAFE_TWICE`), and one it refused as `Outdated` until it is on the
 * new code. What a call that was never answered dies of is named for what it was (`unanswered`).
 */

/**
 * A call to one of Messages' stores, a board or a directory, that rejected with no mark of the
 * platform's, as when the store's object failed to start: a defect of the call. The store logged
 * nothing of it, so it is the caller's own, for the core's boundary to log, never one passed on as
 * `remote`. What the store rejected with, `cause`, is logged by its type alone. One the platform
 * marked, or that met the store's restart, never answered, and is `StoreUnanswered`.
 */
export class StoreCallFailed extends Schema.TaggedError<StoreCallFailed>()("StoreCallFailed", {
	cause: Schema.Unknown,
}) {
	static readonly [SafeMessage] = "A call to one of Messages' stores failed.";

	override get message(): string {
		return StoreCallFailed[SafeMessage];
	}
}

/**
 * What a call to one of Messages' stores dies of when the store never answered it, by what the
 * platform last rejected it with, `cause` (`storeCalls`): a store that never answered
 * (`StoreUnanswered`) when the platform marked it as one it may make again, to an object it reset,
 * or to one overloaded (`marksOf`), when it met the store's own restart onto newer code, which
 * rejects it with `RESTART_REASON` as its message, unmarked (`isRestart`), or when the store went on
 * refusing it as `Outdated`; the one a store's class not yet bound threw, as it is (`bound` in
 * core.ts). Anything else is a call that failed (`StoreCallFailed`).
 */
const unanswered = (cause: unknown): StoreUnanswered | StoreCallFailed => {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances, as `bound` in core.ts throws them
	if (cause instanceof StoreUnanswered) {
		return cause;
	}

	const { retryable, durableObjectReset, overloaded } = marksOf(cause);

	return retryable ||
		durableObjectReset ||
		overloaded ||
		isRestart(cause, RESTART_REASON) ||
		// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
		cause instanceof Outdated
		? new StoreUnanswered({ cause })
		: new StoreCallFailed({ cause });
};

/** How every call to one of Messages' stores is made: the server's stores' own rule. */
const calls = storeCalls(RESTART_REASON, unanswered);

/**
 * Makes one call `send` makes to a store, as `storeCalls` reaches one: what it rejects with is a
 * defect, named for what it was (`unanswered`), unless `safeTwice` says running it again is safe, and
 * the store never answered it: then it is made again, within the bound every call to a store keeps.
 * `send` reaches the store on a fresh stub each time it runs.
 */
export const reach = calls.reach;

/**
 * What a board serves that is safe to run twice: a follower's read, which moves no name's cursor, the
 * head, a completed wait task's page, the same each time it is read, and a person's removal, which
 * finds nothing left to do the second time. Every other operation moves a name's cursor, or writes,
 * so one the board may have run before its answer was lost is the caller's to make again.
 */
const BOARD_SAFE_TWICE: ReadonlySet<BoardOperation> = new Set<BoardOperation>([
	"follow",
	"head",
	"waitResult",
	"removePerson",
]);

/**
 * What a directory serves that is safe to run twice: all of it. What it is told of a board, or of a
 * call that waits, the first time stands; a removal begun or a call cancelled again answers the same
 * boards; and the rest reads.
 */
const DIRECTORY_SAFE_TWICE: ReadonlySet<DirectoryOperation> = new Set<DirectoryOperation>([
	"reached",
	"opened",
	"boards",
	"known",
	"beginRemoval",
	"endRemoval",
	"waitingOn",
	"cancelCall",
	"cancelled",
]);

/**
 * Runs `operation` on `args` on the board `board` reaches, for the caller `envelope` names, and
 * answers as the board did: what it answered, the refusal it failed with, or what it died of
 * (`storeCalls`). `board` reaches it on a fresh stub each time the call is made.
 */
export const callBoard = (
	board: () => StoreStub<BoardOperation, BoardEnvelope>,
	envelope: BoardEnvelope,
	operation: BoardOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an operation's arguments cross the binding as they came, for the board to decode by the operation's own schema
	args: unknown,
) =>
	// What the board answers arrives as an RPC result, which carries a disposer for the board's call.
	// Handed on as it is, the core's own answer would hold that call until the garbage collector took
	// it, which the runtime warns of, so this keeps a copy of the JSON alone.
	calls.answer(
		async () => structuredClone(await board().call(operation, args, envelope)),
		BOARD_SAFE_TWICE.has(operation),
		decodeExit,
	);

/**
 * Runs `operation` on `args` in the workspace's directory `directory` reaches, for the code `calling`
 * names, and answers as the directory did, read as the operation answers (`DIRECTORY_ANSWERS`), as a
 * call to a board is. The directory answers no refusal, so what else the call fails with is a defect.
 * `directory` reaches it on a fresh stub each time the call is made. The core calls it so, and a
 * board telling it of itself (`Listing`).
 */
export const callDirectory = <O extends DirectoryOperation>(
	directory: () => StoreStub<DirectoryOperation, Calling>,
	calling: Calling,
	operation: O,
	args: DirectoryArguments<O>,
): Effect.Effect<(typeof DIRECTORY_ANSWERS)[O]["Type"]> =>
	// What the directory answers arrives as an RPC result, which carries a disposer for the call: a
	// copy of the JSON alone is kept, so nothing holds the call until the garbage collector takes it.
	calls
		.answer(
			async () => structuredClone(await directory().call(operation, args, calling)),
			DIRECTORY_SAFE_TWICE.has(operation),
			decodeExit,
		)
		.pipe(
			Effect.flatMap((answer) => Schema.decodeUnknownEffect(DIRECTORY_ANSWERS[operation])(answer)),
			Effect.orDie,
		);
