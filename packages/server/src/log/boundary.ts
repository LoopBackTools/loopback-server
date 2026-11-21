import { Cause, Effect, Predicate } from "effect";
import { EVENTS } from "./events.ts";
import type { SafeMessageClass } from "./safe.ts";

/**
 * Where a failure is logged: once, where it's handled, and nothing marked `remote` again. The Workers
 * runtime marks every error that crosses a binding `remote`, and the Worker it came from logged it
 * where it happened, so a Worker that hands one on, or answers a call with it, logs nothing of it.
 */

/** Whether a failure came back over RPC, marked `remote` by the Workers runtime. */
export const isRemote = <Failure>(failure: Failure): failure is Failure & object =>
	Predicate.isObjectOrArray(failure) && "remote" in failure && failure.remote === true;

/**
 * A failure to log beside a line, or nothing for one that came back over RPC, which the Worker it
 * came from logged: `write.error(event, message, ids, local(error))`.
 */
export const local = <Failure>(failure: Failure): Failure | undefined =>
	isRemote(failure) ? undefined : failure;

/**
 * The class a boundary answers a failure with: an error made with no arguments, whose message is
 * the fixed text its class declares (`SafeMessage`).
 */
export type AnsweredWith = SafeMessageClass & (new () => Error);

/** What one of a Cause's reasons failed with: its error, or its defect. */
const failureOf = (reason: Cause.Fail<unknown> | Cause.Die) =>
	Cause.isFailReason(reason) ? reason.error : reason.defect;

/**
 * The boundary a Worker answers a call at, the call named `call` (`loopback.call`), as an RPC
 * member or a fetch handler runs it: the call's value, or what it failed with, typed or a defect,
 * answered so that nothing leaving the Worker holds content.
 *
 * - A failure of its own is logged here, once, as an error, `boundary.call_failed`, with the whole of
 *   it, so the line counts every failure (`loopback.failures`), and the call dies with `Safe`, whose
 *   text is fixed, in its place.
 * - One marked `remote`, which the Worker it came from logged, and one already answered with `Safe`,
 *   as by a boundary inside this one, or by code that logged what it handled, go on as they came,
 *   unlogged, so a caller across RPC still tells a `StoreUnreachable` by its name.
 * - Beside one of its own, they are left out of its line, and the call dies with `Safe`.
 * - A call only interrupted ends interrupted, and is not logged.
 *
 * Its line goes through the fiber's logger: provide `loggerLayer` for the Worker's own service
 * where it runs.
 *
 *     class MakeFailed extends Error {
 *       static readonly [SafeMessage] = "That couldn't be made just now. It was logged.";
 *       constructor() { super(MakeFailed[SafeMessage]); }
 *     }
 *
 *     make: (id: string) => making(id).pipe(answeredAt("make", MakeFailed), Effect.provide(logger)),
 */
export const answeredAt =
	(call: string, Safe: AnsweredWith) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> =>
		Effect.catchCause(effect, (cause) => {
			const failures = cause.reasons.filter(
				(reason): reason is Cause.Fail<E> | Cause.Die => !Cause.isInterruptReason(reason),
			);

			const [first] = failures;

			if (first === undefined) {
				return Effect.interrupt;
			}

			const own = failures.filter((reason) => {
				const failure = failureOf(reason);

				// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
				return !isRemote(failure) && !(failure instanceof Safe);
			});

			if (own.length === 0) {
				return Effect.die(failureOf(first));
			}

			return Effect.logError(
				"A call failed, and was answered with fixed text",
				Cause.fromReasons(own),
			).pipe(
				Effect.annotateLogs({ event: EVENTS.callFailed, "loopback.call": call }),
				Effect.andThen(Effect.die(new Safe())),
			);
		});
