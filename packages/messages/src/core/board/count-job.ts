import { Cause, Clock, Effect, Option, Random } from "effect";
import { EVENTS } from "../../log/index.ts";
import { transaction } from "../storage.ts";
import { ThreadCounts } from "../thread-counts.ts";
import type { ThreadsPublished } from "../thread-counts.ts";
import { CountOutbox } from "./count-outbox.ts";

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
 * How long the port is given to take a batch: past it, it refused it. So a port that never answers
 * holds up what else the alarm does for this long and no longer, and a batch it took all the same is
 * sent again, with the same ids.
 */
export const COUNT_HAND_OVER_MS = 10_000;

/**
 * How long to wait after `failures` refusals in a row: the back-off, or by `roll`, a draw in [0, 1),
 * as little as half of it, so boards refused together don't all try again at once.
 */
const retryAfter = (failures: number, roll: number): number =>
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

	const refusal = yield* port.value.publish(batch).pipe(
		Effect.timeoutOrElse({
			duration: COUNT_HAND_OVER_MS,
			orElse: () =>
				Effect.succeed<ThreadsPublished>({ taken: false, refused: "It didn't answer in time." }),
		}),
		Effect.map((said) => (said.taken ? undefined : { why: said.refused, cause: Cause.empty })),
		Effect.catchCause((cause) => Effect.succeed({ why: "It died.", cause })),
	);

	if (refusal === undefined) {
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
		refusal.cause,
	).pipe(
		Effect.annotateLogs({
			event: EVENTS.threadCountsRefused,
			"loopback.threads": batch.length,
			"loopback.attempt": failed,
			"loopback.refused": refusal.why,
		}),
	);
});

/**
 * When the next hand-over is due, for the board's alarm, in ms since the epoch: while any thread is
 * kept, now, or once the port has refused one, when the back-off ends; none with none kept, or no port.
 */
export const handOverDue = Effect.gen(function* () {
	const outbox = yield* CountOutbox;

	if (Option.isNone(yield* Effect.serviceOption(ThreadCounts)) || !(yield* outbox.waiting)) {
		return null;
	}

	return Math.max(yield* Clock.currentTimeMillis, (yield* outbox.streak).due);
});
