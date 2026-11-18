import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { StoreName } from "./rpc.ts";

/**
 * Persistence for whose store a person's store is: the workspace and the person, recorded on its
 * first call, in one row, so every later wake knows without being told. The workspace's store
 * records none. Storage failing is a defect.
 */
export class IdentityStore extends Context.Service<
	IdentityStore,
	{
		readonly read: Effect.Effect<Option.Option<StoreName>>;
		/** Records the store's name, unless one is recorded already. */
		readonly record: (name: StoreName) => Effect.Effect<void>;
	}
>()("loopback/IdentityStore") {
	static readonly layer = Layer.effect(
		IdentityStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			return IdentityStore.of({
				read: sql<{ readonly space: string; readonly person: string }>`
					SELECT space, person FROM identity LIMIT 1
				`.pipe(
					Effect.map((rows) =>
						Option.map(Option.fromNullishOr(rows[0]), ({ space, person }) => ({ space, person })),
					),
					Effect.orDie,
				),
				record: ({ space, person }) =>
					person === undefined
						? Effect.die(new Error("Only a person's store records whose it is."))
						: sql`
								INSERT INTO identity (space, person)
								SELECT ${space}, ${person} WHERE NOT EXISTS (SELECT 1 FROM identity)
							`.pipe(Effect.asVoid, Effect.orDie),
			});
		}),
	);
}
