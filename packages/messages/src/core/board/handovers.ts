import { Effect, Schema } from "effect";

/**
 * What is left of the take-back a board once kept for a 2025-era MCP client's cancelled call: nothing
 * to take back, since an answer moves no read point and what a name is owed stays owed until it is
 * acknowledged (docs/messages.md, "Acknowledging"). A 0.9.1 core still calls `takeBack` while it runs
 * beside this board, for one release, so the operation stays, answering what is true here and
 * touching no table: a store serves an operation for one release after its last caller is gone
 * (docs/versioned-messages.md). 0.10.1 deletes it, with the `call_handovers` table.
 */

/** What `takeBack` takes: the call cancelled, as the core hashed it. */
export const TakeBackArguments = Schema.Struct({ call: Schema.String });

/** A 0.9.1 core's take-back of a cancelled call: nothing to take back, so `null`, writing nothing. */
export const takeBack = Effect.fn("Board.takeBack")(function* (_: typeof TakeBackArguments.Type) {
	return yield* Effect.succeed(null);
});
