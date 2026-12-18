import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { CountedThread } from "../../rpc/types.ts";
import { stored } from "../storage.ts";
import { ThreadCounts } from "../thread-counts.ts";
import { Host } from "./host.ts";

/** How handing the threads over has gone lately: the batches in a row refused, and when its next try is due. */
export interface CountStreak {
	readonly failures: number;
	/** When the next try is due, in ms since the epoch: 0 when none is put off. */
	readonly due: number;
}

/**
 * The new threads a board has yet to hand its host to count (docs/messages.md, "Counting and
 * pausing"), as the server's person's store keeps the changes it has yet to hand its ask-events port
 * (packages/server/src/core/space/events.ts): each is written in its post's own transaction
 * (`countThread`), so none is lost, and none is counted that never opened.
 */
export class CountOutbox extends Context.Service<
	CountOutbox,
	{
		/** Keeps a thread to count, after every one kept before it. */
		readonly append: (thread: CountedThread) => Effect.Effect<void>;
		/** The oldest threads kept, at most `limit` of them, oldest first. */
		readonly batch: (limit: number) => Effect.Effect<ReadonlyArray<CountedThread>>;
		/** Lets go of the threads whose ids are `ids`, once the host has taken them. */
		readonly remove: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
		/** When the oldest thread kept was opened, in ms since the epoch; none with none kept. */
		readonly oldest: Effect.Effect<number | null>;
		/**
		 * The streak of refused batches, kept with the board so a restart carries its back-off on: none,
		 * as zero, while the last batch was taken.
		 */
		readonly streak: Effect.Effect<CountStreak>;
		/** Keeps the streak, or with no failures, ends it. */
		readonly keepStreak: (streak: CountStreak) => Effect.Effect<void>;
	}
>()("loopback/messages/CountOutbox") {
	static readonly layer = Layer.effect(
		CountOutbox,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return CountOutbox.of({
				append: ({ id, person, at }) =>
					sql`INSERT INTO count_outbox (id, person, at) VALUES (${id}, ${person}, ${at})`.pipe(
						Effect.asVoid,
						stored,
					),
				batch: (limit) =>
					sql<CountedThread>`
						SELECT id, person, at FROM count_outbox ORDER BY seq LIMIT ${limit}
					`.pipe(stored),
				// One value bound, however many ids: SQLite on a Durable Object binds at most 100.
				remove: (ids) =>
					sql`
						DELETE FROM count_outbox WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
					`.pipe(Effect.asVoid, stored),
				oldest: sql<{ readonly at: number }>`SELECT at FROM count_outbox ORDER BY seq LIMIT 1`.pipe(
					Effect.map((rows) => rows[0]?.at ?? null),
					stored,
				),
				streak: sql<CountStreak>`SELECT failures, due FROM count_outbox_job WHERE one = 1`.pipe(
					Effect.map((rows) => rows[0] ?? { failures: 0, due: 0 }),
					stored,
				),
				keepStreak: ({ failures, due }) =>
					(failures === 0
						? sql`DELETE FROM count_outbox_job WHERE one = 1`
						: sql`
								INSERT INTO count_outbox_job (one, failures, due) VALUES (1, ${failures}, ${due})
								ON CONFLICT (one) DO UPDATE SET failures = excluded.failures, due = excluded.due
							`
					).pipe(Effect.asVoid, stored),
			});
		}),
	);
}

/**
 * How long the threads opened on a board are gathered before they are handed over together: the
 * first opened in a window sets the alarm for its end, and the rest go with it, so a busy board runs
 * its alarm for counting about twice a minute however many threads it opens, as Cloudflare's own
 * batching with an alarm does (developers.cloudflare.com/durable-objects/examples/alarms-api). A
 * host hears of a thread this much later at most.
 */
export const COUNT_FLUSH_MS = 30_000;

/** Whether the board's host counts its threads: whether it gave the board a port (`ThreadCounts`). */
export const counts = Effect.map(Effect.serviceOption(ThreadCounts), Option.isSome);

/**
 * Inside the transaction of a post that opened a thread for `person` at `at`, as its last write: the
 * thread, kept for the board's host to count, where it gave a port, and nothing otherwise; and the
 * alarm, set to hand it over one window on (`COUNT_FLUSH_MS`), unless it is set sooner, as for a
 * thread opened earlier in the window: every thread opened in it goes in the one hand-over. While the
 * host refuses batches, the alarm set for the back-off's time stands, which the new thread waits for
 * too, rather than each post trying the host again at once.
 */
export const countThread = (
	person: string,
	at: number,
): Effect.Effect<void, never, CountOutbox | Host> =>
	Effect.gen(function* () {
		if (!(yield* counts)) {
			return;
		}

		const outbox = yield* CountOutbox;

		yield* outbox.append({ id: crypto.randomUUID(), person, at });

		if ((yield* outbox.streak).failures === 0) {
			yield* (yield* Host).arm(at + COUNT_FLUSH_MS);
		}
	});
