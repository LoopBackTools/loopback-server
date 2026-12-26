import { Outdated } from "@loopbacktools/server/restart";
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
 * arguments hold what an agent wrote. Those of a caller on older code than the store's own (`older`,
 * `isOlder`) are what that code wrote and this no longer reads, as a removal that names no number: they
 * are refused as `Outdated`, and the call made again from its newer code reads.
 */
export const argumentsOf = <A>(
	called: string,
	schema: Schema.Codec<A, unknown>,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, and are decoded here by the operation's own schema before anything reads them
	args: unknown,
	older: boolean,
): Effect.Effect<A, Outdated> =>
	Result.match(Schema.decodeUnknownResult(schema)(args), {
		onSuccess: Effect.succeed,
		onFailure: () =>
			older
				? Effect.fail(new Outdated())
				: Effect.die(new Error(`${called} can't read its arguments.`)),
	});
