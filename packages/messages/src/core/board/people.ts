import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { StoreUnanswered } from "../rpc.ts";
import { stored } from "../storage.ts";

/**
 * What the workspace's directory says as it lets the board hold something of a person's
 * (`Listing.reachedWith`): the number of their last removal, 0 for someone never removed, and how many
 * removals, anyone's, it had begun.
 */
export interface LetIn {
	readonly removal: number;
	readonly begun: number;
}

/**
 * The people the board holds anything of, each with the number of their last removal as the workspace's
 * directory let them in. Whatever they have here, a name, an entry, a label, a wait task or their key,
 * they were let in before it, so the one row stands for all of it, a name they have since released
 * among them. A removal takes it all, the row with it, unless it noted that removal's number or a
 * higher: they are back then, and a run of the removal still going has no more to do with them. Someone
 * let in on code before the numbers has no row, and goes with any removal, as none that had a number
 * has reached them.
 */
export class People extends Context.Service<
	People,
	{
		/**
		 * Notes the person as the directory let them in, unless they are noted already. Run it first in
		 * the transaction that writes what they were let in for. A removal that reached the board after the
		 * directory let them in may have been theirs, and taken all they had, so the call dies of
		 * `StoreUnanswered`, having written nothing, and its caller makes it again: whoever is still out is
		 * refused before it gets here.
		 */
		readonly letIn: (person: string, told: LetIn) => Effect.Effect<void>;
		/** Whether the person's removal numbered `removal` takes what they have here. */
		readonly goWith: (person: string, removal: number) => Effect.Effect<boolean>;
		/**
		 * Lets go of the person, as their removal takes what they had, and keeps its place among those the
		 * directory has begun (`LetIn.begun`): whoever was let in before it is let in again.
		 */
		readonly remove: (person: string, place: number) => Effect.Effect<void>;
	}
>()("loopback/messages/People") {
	static readonly layer = Layer.effect(
		People,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return People.of({
				letIn: (person, { removal, begun }) =>
					Effect.gen(function* () {
						const overtaken = yield* sql`
							SELECT 1 FROM removals_reached WHERE place > ${begun}
						`.pipe(stored);

						if (overtaken.length > 0) {
							return yield* Effect.die(
								new StoreUnanswered({
									cause: new Error(
										"A removal reached the board after its directory let this call.",
									),
								}),
							);
						}

						yield* sql`
							INSERT INTO people (person, removal) VALUES (${person}, ${removal})
							ON CONFLICT (person) DO NOTHING
						`.pipe(stored);
					}),
				goWith: (person, removal) =>
					sql`SELECT 1 FROM people WHERE person = ${person} AND removal >= ${removal}`.pipe(
						Effect.map((rows) => rows.length === 0),
						stored,
					),
				remove: (person, place) =>
					Effect.gen(function* () {
						yield* sql`DELETE FROM people WHERE person = ${person}`;
						yield* sql`
							INSERT INTO removals_reached (id, place) VALUES (1, ${place})
							ON CONFLICT (id) DO UPDATE SET place = MAX(place, excluded.place)
						`;
					}).pipe(stored),
			});
		}),
	);
}
