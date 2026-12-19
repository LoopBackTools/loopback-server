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

/** The person's store couldn't be reached, so ask again: erased twice is as erased once. */
export class StoreUnreachable extends Data.TaggedError("StoreUnreachable") {
	static readonly [SafeMessage] = "A store couldn't be reached to erase it.";
	override readonly message = StoreUnreachable[SafeMessage];
}

/**
 * Erases all that Connect has of a person whose account was deleted, from the namespace of the class
 * `connectStore` answered, for a Worker whose environment is `env`. It is never served over HTTP.
 */
export const eraseFrom = (
	stores: ByPerson,
	person: string,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the deployment's env, read for its build alone
	env: unknown,
): Effect.Effect<void, StoreUnreachable> =>
	// SAFETY: the namespace is of the class `connectStore` answers, which is a `StoreStub`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: the platform's own types for a stub can't be named here
	storeOf((options) => stores.get(stores.idFromName(person), options) as StoreStub, env)
		.erase()
		.pipe(Effect.mapError(() => new StoreUnreachable()));
