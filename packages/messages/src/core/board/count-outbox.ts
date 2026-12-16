import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { CountedThread } from "../../rpc/types.ts";
import { stored } from "../storage.ts";
import { ThreadCounts } from "../thread-counts.ts";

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
			});
		}),
	);
}

/** Whether the board's host counts its threads: whether it gave the board a port (`ThreadCounts`). */
export const counts = Effect.map(Effect.serviceOption(ThreadCounts), Option.isSome);

/**
 * Inside the transaction of a post that opened a thread for `person` at `at`: the thread, kept for the
 * board's host to count, where it gave a port, and nothing otherwise.
 */
export const countThread = (person: string, at: number): Effect.Effect<void, never, CountOutbox> =>
	Effect.gen(function* () {
		if (yield* counts) {
			yield* (yield* CountOutbox).append({ id: crypto.randomUUID(), person, at });
		}
	});
