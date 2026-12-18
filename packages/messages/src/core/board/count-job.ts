import { Clock, Effect, Exit, Option, Random } from "effect";
import { EVENTS } from "../../log/index.ts";
import { transaction } from "../storage.ts";
import { ThreadCounts } from "../thread-counts.ts";
import { COUNT_FLUSH_MS, CountOutbox } from "./count-outbox.ts";

/**
 * The board's job that hands its host the new threads to count (docs/messages.md, "Counting and
 * pausing"), run by the board's alarm: a batch at a time, oldest first, outside the board's write lock
 * and any transaction, as the host's port is another Worker's call. It keeps the server's numbers for
 * its own ask-events port (packages/server/src/core/space/events.ts, src/core/domain/batches.ts).
 */

/** How many threads one batch to the port holds at most. */
export const COUNT_BATCH = 100;

/** How long a batch the port refused waits before it is sent again, at most, at first. */
export const COUNT_RETRY_FIRST_MS = 10_000;

/** How long it waits at most, as the wait doubles with each refusal in a row. */
export const COUNT_RETRY_MOST_MS = 5 * 60_000;

/**
 * How long the port is given to take a batch: past it, the hand-over fails as a refused one does. So a
 * port that never answers holds up what else the alarm does for this long and no longer, and a batch
 * it took all the same is sent again, with the same ids.
 */
export const COUNT_HAND_OVER_MS = 10_000;

/**
 * How long to wait after `failures` refusals in a row: the back-off, or by `roll`, a draw in [0, 1),
 * as little as half of it, so boards refused together don't all try again at once. The server's own
 * rule (`retryAfter` in packages/server/src/core/domain/batches.ts), which it doesn't publish: a test
 * holds the two equal.
 */
export const retryAfter = (failures: number, roll: number): number =>
	Math.ceil(
		Math.min(COUNT_RETRY_FIRST_MS * 2 ** (failures - 1), COUNT_RETRY_MOST_MS) * (1 - roll / 2),
	);

/**
 * Hands the board's host its oldest threads, at most `COUNT_BATCH` of them, when a hand-over is due,
 * and lets go of them once it takes them. A batch it refuses, dies of, or doesn't answer within
 * `COUNT_HAND_OVER_MS` stays, and is logged as a warning and due again after a back-off, 5 to 10 s
 * and doubling with each refusal in a row up to five minutes. It never fails of the port, so the
 * alarm that runs it goes on to the rest of its work. A board whose host gives no port does nothing.
 */
export const handOver = Effect.gen(function* () {
	const port = yield* Effect.serviceOption(ThreadCounts);

	if (Option.isNone(port)) {
		return;
	}

	const outbox = yield* CountOutbox;
	const { failures, due } = yield* outbox.streak;

	if (due > (yield* Clock.currentTimeMillis)) {
		return;
	}

	const batch = yield* outbox.batch(COUNT_BATCH);

	if (batch.length === 0) {
		return;
	}

	const sent = yield* Effect.exit(
		port.value.publish(batch).pipe(Effect.timeout(COUNT_HAND_OVER_MS)),
	);

	if (Exit.isSuccess(sent)) {
		yield* transaction(
			Effect.andThen(
				outbox.remove(batch.map(({ id }) => id)),
				outbox.keepStreak({ failures: 0, due: 0 }),
			),
		);

		return;
	}

	const failed = failures + 1;
	const now = yield* Clock.currentTimeMillis;

	yield* outbox.keepStreak({
		failures: failed,
		due: now + retryAfter(failed, yield* Random.next),
	});

	yield* Effect.logWarning(
		"A board's host didn't take its threads to count, so they're handed over again",
		sent.cause,
	).pipe(
		Effect.annotateLogs({
			event: EVENTS.threadCountsRefused,
			"loopback.threads": batch.length,
			"loopback.attempt": failed,
		}),
	);
});

/**
 * When the next hand-over is due, for the board's alarm, in ms since the epoch: while any thread is
 * kept, at the end of the oldest one's window (`COUNT_FLUSH_MS`), now once that has passed, as for
 * more than a batch, or once the port has refused one, when the back-off ends; none with none kept, or
 * no port.
 */
export const handOverDue = Effect.gen(function* () {
	const outbox = yield* CountOutbox;
	const oldest = yield* outbox.oldest;

	if (Option.isNone(yield* Effect.serviceOption(ThreadCounts)) || oldest === null) {
		return null;
	}

	return Math.max(
		yield* Clock.currentTimeMillis,
		oldest + COUNT_FLUSH_MS,
		(yield* outbox.streak).due,
	);
});
