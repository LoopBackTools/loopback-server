import { Effect, Result, Schema } from "effect";

/**
 * How Messages' stores, its boards and its directories, read a call's arguments, as the server's
 * stores read theirs (packages/server/src/core/space/arguments.ts): each crosses the binding as it
 * came, and is decoded by its operation's own schema before anything runs.
 */

/**
 * A call's arguments, as the store `called` names its operation, `"Board.post"` or
 * `"Directory.reachedWith"`, decoded by the operation's own schema. Arguments that don't decode are a
 * fault in the caller: the operation never runs on them. What failed is said as fixed text, since the
 * arguments hold what an agent wrote.
 */
export const argumentsOf = <A>(
	called: string,
	schema: Schema.Codec<A, unknown>,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, and are decoded here by the operation's own schema before anything reads them
	args: unknown,
): Effect.Effect<A> =>
	Result.match(Schema.decodeUnknownResult(schema)(args), {
		onSuccess: Effect.succeed,
		onFailure: () => Effect.die(new Error(`${called} can't read its arguments.`)),
	});
