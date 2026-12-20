import { SafeMessage } from "@loopbacktools/server/log";
import { Clock, Data, Effect } from "effect";
import { LAST_ALARM } from "../domain/limits.ts";
import { storeOf } from "./calls.ts";
import type { StoreStub, StubOptions } from "./calls.ts";
import { refusedUntil } from "./ended.ts";
import type { Erased } from "./erasure.ts";

/** The stores, as a Durable Object's namespace gives them by a person. */
interface ByPerson {
	readonly idFromName: (name: string) => DurableObjectId;
	// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- the platform types a stub's calls through its own RPC mapping, which no interface of ours can name; `storeOf` takes it as the calls the class declares
	readonly get: (id: DurableObjectId, options?: StubOptions) => unknown;
}

/** The store couldn't be reached, so ask again: done twice is as done once. */
export class StoreUnreachable extends Data.TaggedError("StoreUnreachable") {
	static readonly [SafeMessage] = "A store couldn't be reached.";
	override readonly message = StoreUnreachable[SafeMessage];
}

/** The store of `person`, for a Worker whose environment is `env`. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the deployment's env, read for its build alone
const of = (stores: ByPerson, person: string, env: unknown) =>
	// SAFETY: the namespace is of the class `connectStore` answers, which is a `StoreStub`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: the platform's own types for a stub can't be named here
	storeOf((options) => stores.get(stores.idFromName(person), options) as StoreStub, env);

/** How much longer a token that was given out before may be let in. */
export interface StillGood {
	/**
	 * In seconds: at most as long as a token of yours lasts, and 0 where your gate takes none of them any more.
	 * A token that never ends has no time to say here. The gate stops taking it first, and then this is 0.
	 */
	readonly goodForSeconds: number;
}

/** The same in milliseconds. A time that is none would let a token back in, so nothing is done by it. */
const millisecondsOf = ({ goodForSeconds }: StillGood) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		goodForSeconds >= 0 && refusedUntil(now, goodForSeconds * 1000) < LAST_ALARM
			? Effect.succeed(goodForSeconds * 1000)
			: Effect.die(
					new RangeError(
						"goodForSeconds must be how many seconds a token may still be let in, 0 or more. Where tokens never end, have your gate refuse them first, and then say 0.",
					),
				),
	);

/**
 * Erases all that Connect has of a person whose account was deleted, from the namespace of the class
 * `connectStore` answered, for a Worker whose environment is `env`. For as long as `good` says, and five
 * minutes more, it refuses whatever still comes from them, and for ten minutes at the least. It is never
 * served over HTTP.
 *
 * Where the answer says that something is `left`, a tunnel of theirs isn't gone yet. The store goes on with
 * that by its alarm, which the platform drops where no code of yours runs for minutes. So ask again in a day,
 * for as long as something is left: that sets it going again, and erased twice is as erased once.
 */
export const eraseFrom = (
	stores: ByPerson,
	person: string,
	good: StillGood,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in `of`
	env: unknown,
): Effect.Effect<Erased, StoreUnreachable> =>
	Effect.flatMap(millisecondsOf(good), (goodFor) =>
		Effect.mapError(of(stores, person, env).erase(goodFor), () => new StoreUnreachable()),
	);

/**
 * Tells Connect that one of a person's sign-ins was ended, called as `eraseFrom` is. `signIn` is the one
 * that `callers` names it by. End it first, where it gets its tokens, and then call this. Nothing that comes
 * by it is taken for as long as an erased person's isn't. Its pairing windows close. What it registered
 * stays, for the person to remove. It holds for a person who never used Connect too, and is never served
 * over HTTP.
 */
export const endSignIn = (
	stores: ByPerson,
	person: string,
	{ signIn, ...good }: StillGood & { readonly signIn: string },
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in `of`
	env: unknown,
): Effect.Effect<void, StoreUnreachable> =>
	Effect.flatMap(millisecondsOf(good), (goodFor) =>
		Effect.mapError(
			of(stores, person, env).endSignIn(signIn, goodFor),
			() => new StoreUnreachable(),
		),
	);
