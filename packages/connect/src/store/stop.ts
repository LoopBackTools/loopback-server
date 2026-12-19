import { SafeMessage } from "@loopbacktools/server/log";
import { Data, Effect } from "effect";
import { storeOf } from "./calls.ts";
import type { Store, StoreStub, StubOptions } from "./calls.ts";
import { StoreUnreachable } from "./erase.ts";
import type { StopWord } from "./tunnels.ts";

/** The stores, as a Durable Object's namespace gives them by their own names. */
interface ByName {
	readonly idFromString: (store: string) => DurableObjectId;
	// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- the platform types a stub's calls through its own RPC mapping, which no interface of ours can name; `storeOf` takes it as the calls the class declares
	readonly get: (id: DurableObjectId, options?: StubOptions) => unknown;
}

/** No person has a store by that name, and none was made. */
export class StoreNotFound extends Data.TaggedError("StoreNotFound") {
	static readonly [SafeMessage] = "No person has a store by that name.";
	override readonly message = StoreNotFound[SafeMessage];
}

/** One account to stop, or whose stop to lift. */
export interface Stopping {
	/** Its store's name, as in the address of a Mac's calls. */
	readonly store: string;
	/**
	 * When that was said, in ms since 1970, by one clock for all of them. What was said before the last that
	 * the store was told comes late, as a queue may bring it. It changes nothing, and is answered so.
	 */
	readonly saidAt: number;
}

/** Asks one thing of the store named `store`, if there is one. */
const askOf = (
	stores: ByName,
	store: string,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the deployment's env, read for its build alone
	env: unknown,
	ask: (of: Store) => ReturnType<Store["stop" | "lift"]>,
): Effect.Effect<StopWord, StoreNotFound | StoreUnreachable> =>
	Effect.gen(function* () {
		// The platform throws for what is no store's name.
		const id = yield* Effect.try({
			try: () => stores.idFromString(store),
			catch: () => new StoreNotFound(),
		});

		// SAFETY: the namespace is of the class `connectStore` answers, which is a `StoreStub`.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: the platform's own types for a stub can't be named here
		return yield* ask(storeOf((options) => stores.get(id, options) as StoreStub, env)).pipe(
			Effect.mapError(({ code }) =>
				code === "not_found" ? new StoreNotFound() : new StoreUnreachable(),
			),
		);
	});

/**
 * Stops one account, as one that abuses our tunnels, from the namespace of the class `connectStore`
 * answered, for a Worker whose environment is `env`. Its tunnels go, with their addresses, and it gets no
 * other until `liftStop`. Nothing else of it changes. It works on one that was deleted too, while that has
 * tunnels still to remove. It is never served over HTTP. It answers whether that stands, or came too late.
 */
export const stopAccount = (
	stores: ByName,
	{ store, saidAt }: Stopping,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in `askOf`
	env: unknown,
): Effect.Effect<StopWord, StoreNotFound | StoreUnreachable> =>
	askOf(stores, store, env, (of) => of.stop(saidAt));

/** Lifts the stop of an account, called as `stopAccount` is. Its Macs may then ask for a new tunnel. */
export const liftStop = (
	stores: ByName,
	{ store, saidAt }: Stopping,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in `askOf`
	env: unknown,
): Effect.Effect<StopWord, StoreNotFound | StoreUnreachable> =>
	askOf(stores, store, env, (of) => of.lift(saidAt));
