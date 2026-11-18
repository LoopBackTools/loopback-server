import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

/**
 * Persistence for the workspace's registry of its people's stores: each person whose store has
 * taken a call, so erasing the workspace erases theirs; and whether that erasure has begun, after
 * which the registry takes no one new. Storage failing is a defect.
 */
export class PeopleStore extends Context.Service<
	PeopleStore,
	{
		/**
		 * Adds a person unless the erasure has begun; one already registered stays as they are. Then
		 * says whether it has begun: one refused may have been added just before it began, and is
		 * erased with everyone it lists.
		 */
		readonly register: (person: string) => Effect.Effect<{ readonly erasing: boolean }>;
		/** Every person registered, in order of their ids. */
		readonly list: Effect.Effect<readonly string[]>;
		/**
		 * Records that the erasure has begun, once, and lists everyone registered: from then on no one
		 * joins, so the list is everyone whose store the erasure must erase.
		 */
		readonly beginErase: (at: string) => Effect.Effect<readonly string[]>;
	}
>()("loopback/PeopleStore") {
	static readonly layer = Layer.effect(
		PeopleStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const list = sql<{ readonly person: string }>`SELECT person FROM people ORDER BY person`.pipe(
				Effect.map((rows) => rows.map((row) => row.person)),
			);
			return PeopleStore.of({
				register: (person) =>
					Effect.gen(function* () {
						yield* sql`
							INSERT OR IGNORE INTO people (person)
							SELECT ${person} WHERE NOT EXISTS (SELECT 1 FROM erasure)
						`;
						const begun = yield* sql`SELECT 1 FROM erasure LIMIT 1`;
						return { erasing: begun.length > 0 };
					}).pipe(Effect.orDie),
				list: list.pipe(Effect.orDie),
				beginErase: (at) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								yield* sql`
									INSERT INTO erasure (began_at)
									SELECT ${at} WHERE NOT EXISTS (SELECT 1 FROM erasure)
								`;
								return yield* list;
							}),
						)
						.pipe(Effect.orDie),
			});
		}),
	);
}
