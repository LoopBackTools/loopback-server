import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

/**
 * Persistence for the workspace's registry of its people's stores: each person whose store has
 * taken a call, so erasing the workspace erases theirs. Storage failing is a defect.
 */
export class PeopleStore extends Context.Service<
	PeopleStore,
	{
		/** Adds a person; one already registered stays as they are. */
		readonly register: (person: string) => Effect.Effect<void>;
		/** Every person registered, in order of their ids. */
		readonly list: Effect.Effect<readonly string[]>;
	}
>()("loopback/PeopleStore") {
	static readonly layer = Layer.effect(
		PeopleStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			return PeopleStore.of({
				register: (person) =>
					sql`INSERT OR IGNORE INTO people (person) VALUES (${person})`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),
				list: sql<{ readonly person: string }>`SELECT person FROM people ORDER BY person`.pipe(
					Effect.map((rows) => rows.map((row) => row.person)),
					Effect.orDie,
				),
			});
		}),
	);
}
