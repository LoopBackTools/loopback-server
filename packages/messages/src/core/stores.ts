import { SafeMessage } from "@loopbacktools/server/log";
import { isRestart, Outdated, OUTDATED_RETRY } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { Effect, Schema } from "effect";
import type { Refusal } from "../domain/errors.ts";
import { decodeExit, RESTART_REASON } from "../rpc.ts";
import type { ExitJson } from "../rpc.ts";
import { DIRECTORY_ANSWERS } from "./directory.ts";
import type { Directory, DirectoryArguments, DirectoryOperation } from "./directory.ts";
import { marksOf } from "./storage.ts";

/**
 * How Messages' stores, its boards and its directories, are called, by the core and by a board
 * telling its directory of itself: each call names the code making it, as the server's stores' calls
 * do (`Calling` in `@loopbacktools/server/restart`), a store reads its arguments by its operation's
 * own schema (`argumentsOf` in arguments.ts), and answers with its Exit, encoded (`encodeExit` in
 * src/rpc.ts), which the caller decodes, making a call the store refused as `Outdated` again until it
 * is on the new code (`storeAnswer`, and for a directory `onDirectory`). What a call to a store
 * rejects with is named for what it was (`reach`).
 */

/**
 * A call to one of Messages' stores, a board or a directory, that rejected with no mark of the
 * platform's, as when its storage failed: a defect of the call. The store logged nothing of it, so
 * it is the caller's own, for the core's boundary to log, never one passed on as `remote`. What the
 * store rejected with, `cause`, is logged by its type alone. One the platform marked never answered,
 * and is `StoreUnanswered`.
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
 * A call to one of Messages' stores that never answered, as the server's `SpaceUnreachable` is one
 * to a space: the platform rejected it marked as one it may make again, to an object it reset, or to
 * one overloaded (`marksOf`), or the Worker hasn't bound its stores' classes yet, as one created
 * seconds ago. It passes, and isn't the operator's to fix, so the core's boundary logs it as a
 * warning, and the call fails as `StoreUnreachable` (`answered` in core.ts). What the platform
 * rejected with, `cause`, is logged by its type alone.
 */
export class StoreUnanswered extends Schema.TaggedError<StoreUnanswered>()("StoreUnanswered", {
	cause: Schema.Defect(),
}) {
	static readonly [SafeMessage] = "A store didn't answer.";

	override get message(): string {
		return StoreUnanswered[SafeMessage];
	}
}

/**
 * Whether the platform marked what it rejected a call to a store with, `cause`, as never answered, or
 * the call met the store's own restart onto newer code, which rejects it with `RESTART_REASON` as its
 * message, unmarked (`isRestart`), as the server's client tells one.
 */
const unanswered = (cause: unknown) => {
	const { retryable, durableObjectReset, overloaded } = marksOf(cause);

	return retryable || durableObjectReset || overloaded || isRestart(cause, RESTART_REASON);
};

/**
 * Calls a store, as `call` does, so that what it rejects with is a defect of the call, named for
 * what it was: a store that never answered (`StoreUnanswered`), as the platform marked it, or as a
 * store's class not yet bound threw it, or one that failed (`StoreCallFailed`).
 */
export const reach = <A>(call: () => Promise<A>): Effect.Effect<A> =>
	Effect.promise(async () => {
		try {
			return await call();
		} catch (error) {
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances, as `bound` in core.ts throws them
			if (error instanceof StoreUnanswered) {
				throw error;
			}

			throw unanswered(error)
				? new StoreUnanswered({ cause: error })
				: new StoreCallFailed({ cause: error });
		}
	});

/**
 * What a store answered a call `send` makes, decoded: what it answered, the refusal it failed with,
 * or what it died of. A call it refused as `Outdated`, from newer code than its own, ran nothing, so
 * it is made again, whatever it is, until the store is on the new code (`OUTDATED_RETRY`); one it
 * still refuses so once the tries are spent was never answered on its merits, and dies as one that
 * never answered (`StoreUnanswered`). `send` reaches the store on a fresh stub each time it runs, as
 * one is no use once its object has restarted.
 */
export const storeAnswer = (send: () => Promise<ExitJson>): Effect.Effect<Schema.Json, Refusal> =>
	reach(send).pipe(
		Effect.flatMap((answer) => decodeExit(answer)),
		Effect.retry(OUTDATED_RETRY),
		Effect.catchIf(
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
			(failure) => failure instanceof Outdated,
			(outdated) => Effect.die(new StoreUnanswered({ cause: outdated })),
		),
	);

/**
 * Runs `operation` on `args` in the workspace's directory `directory` reaches, for the code `calling`
 * names, and answers as the directory did (`storeAnswer`), read as the operation answers
 * (`DIRECTORY_ANSWERS`): a call it refused as `Outdated` is made again until it is on the new code,
 * as a call to a board is. The directory answers no refusal, so what else the call fails with is a
 * defect. `directory` reaches it on a fresh stub each time the call is made. The core calls it so,
 * and a board telling it of itself (`Listing`).
 */
export const onDirectory = <O extends DirectoryOperation>(
	directory: () => DurableObjectStub<Directory>,
	calling: Calling,
	operation: O,
	args: DirectoryArguments<O>,
): Effect.Effect<(typeof DIRECTORY_ANSWERS)[O]["Type"]> =>
	// What the directory answers arrives as an RPC result, which carries a disposer for the call: a
	// copy of the JSON alone is kept, so nothing holds the call until the garbage collector takes it.
	storeAnswer(async () => structuredClone(await directory().call(calling, operation, args))).pipe(
		Effect.flatMap((answer) => Schema.decodeUnknownEffect(DIRECTORY_ANSWERS[operation])(answer)),
		Effect.orDie,
	);
