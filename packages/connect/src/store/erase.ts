import { SafeMessage } from "@loopbacktools/server/log";
import { Data, Effect } from "effect";
import { storeOf } from "./calls.ts";
import type { StoreStub, StubOptions } from "./calls.ts";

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

/**
 * Erases all that Connect has of a person whose account was deleted, from the namespace of the class
 * `connectStore` answered, for a Worker whose environment is `env`. It is never served over HTTP.
 */
export const eraseFrom = (
	stores: ByPerson,
	person: string,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in `of`
	env: unknown,
): Effect.Effect<void, StoreUnreachable> =>
	Effect.mapError(of(stores, person, env).erase(), () => new StoreUnreachable());

/**
 * Tells Connect that one of a person's sign-ins was ended, called as `eraseFrom` is. `signIn` is the one
 * that `callers` names it by. For ten minutes nothing is taken that comes by it, so end it first, and
 * then no token of it outlives that. Its pairing windows close. What it registered stays, for the person
 * to remove. It holds for a person who never used Connect too, and is never served over HTTP.
 */
export const endSignIn = (
	stores: ByPerson,
	person: string,
	signIn: string,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in `of`
	env: unknown,
): Effect.Effect<void, StoreUnreachable> =>
	Effect.mapError(of(stores, person, env).endSignIn(signIn), () => new StoreUnreachable());
