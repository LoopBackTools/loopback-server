import type { ManagedRuntime } from "effect";

/**
 * Where a store is made, what it runs in, and how it is emptied, for every product's stores: the
 * inbox's spaces and people's stores, and Messages' boards and directories.
 *
 * A store is made near where it is first reached from, unless whoever reaches it says otherwise, and
 * it never moves. So everything that reaches a store by its name does so through `storeStub`, with the
 * deployment's location (`locationOf`): the first call that doesn't leaves the store where it fell.
 *
 * A store's services are built once, and everything it does runs in them (`current`). Emptying it
 * ends them, deletes its storage and builds them afresh, and what makes that hard is the platform's
 * lock (`blockConcurrencyWhile`). While it lasts, nothing that began before it goes on: no timer set
 * before it fires, and no answer asked for before it arrives. Effect pauses a fiber every 2,048
 * steps, wherever it is, by such a timer, and ending the services waits for each of their fibers to
 * end. So a store that ended them inside the lock could wait for a fiber paused outside it, at a place
 * that can't be interrupted, which waited for the lock: after 30 seconds the platform reset the store,
 * and the erasure failed. A reader that paused every 5 steps was enough.
 *
 * So whatever a store is doing ends before the lock, and what is done inside it runs in services made
 * inside it. Nothing in there can wait for anything that began before.
 *
 * It knows Effect and nothing else, so it loads in any of them.
 */

/**
 * Every place a store can be asked to be made near, as a deployment names one in its
 * `LOOPBACK_STORE_LOCATION`: the inbox's core and Messages' each refuse any other, which stops every
 * store. Published, so a deployment that chooses where each workspace's stores go offers only these.
 */
export const STORE_LOCATIONS = [
	"wnam",
	"enam",
	"sam",
	"weur",
	"eeur",
	"apac",
	"apac-ne",
	"apac-se",
	"oc",
	"afr",
	"me",
] as const satisfies ReadonlyArray<DurableObjectLocationHint>;

/** A place a store can be made near: one of `STORE_LOCATIONS`. */
export type StoreLocation = (typeof STORE_LOCATIONS)[number];

/** Whether a value is a place a store can be made near, exactly as `STORE_LOCATIONS` names it. */
export const isStoreLocation = (value: unknown): value is StoreLocation =>
	STORE_LOCATIONS.some((location) => location === value);

/**
 * Where a deployment has every store made: its `LOOPBACK_STORE_LOCATION` setting, a location hint,
 * which it may set per workspace. A store's place is chosen when it is made, and the core can't
 * learn where that was, so the hint is the deployment's. Unset or empty, no hint is given. A value
 * that is no location throws, saying what it must be.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a setting from the env the published stores take as unknown: a schema in its place would refuse in other words, and a narrower type takes an assertion
export const locationOf = (env: unknown): StoreLocation | undefined => {
	// SAFETY: the env is the one the platform hands a store's class, an object of the deployment's
	// bindings and settings; the setting is read as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it: a check that it is an object would answer an env of null or undefined with no location, where reading it throws today
	const value = (env as { readonly LOOPBACK_STORE_LOCATION?: unknown }).LOOPBACK_STORE_LOCATION;

	if (value === undefined || value === "") {
		return undefined;
	}

	if (!isStoreLocation(value)) {
		throw new Error(
			`LOOPBACK_STORE_LOCATION must be one of ${STORE_LOCATIONS.join(", ")}, not ${JSON.stringify(value)}.`,
		);
	}

	return value;
};

/**
 * What `LOOPBACK_STORE_LOCATION` must be, as a deployment whose setting is no location is told: never
 * what it is.
 */
export const LOCATION_RULE = `LOOPBACK_STORE_LOCATION must be unset, empty, or one of ${STORE_LOCATIONS.join(", ")}.`;

/**
 * A store reached by its name, made at the deployment's location when it is made. One that is there
 * already is reached where it is, whatever the location says. `options` are the ones the call it is
 * reached for is sent with (`storeCalls`).
 */
export const storeStub = <T extends Rpc.DurableObjectBranded | undefined>(
	namespace: DurableObjectNamespace<T>,
	name: string,
	location: DurableObjectLocationHint | undefined,
	options?: DurableObjectNamespaceGetDurableObjectOptions,
): DurableObjectStub<T> =>
	namespace.getByName(
		name,
		location === undefined ? options : { ...options, locationHint: location },
	);

/**
 * How long a store being emptied waits for what it was doing to end, in ms. Each fiber is interrupted,
 * so it ends as soon as it is woken, save one at something that can't be interrupted.
 */
const END_MS = 10_000;

/** What a store aborts with when what it was doing doesn't end, in time (`END_MS`) or without failing. */
export const STUCK_REASON = "What this store was doing didn't end as it was erased: resetting it.";

/**
 * What came of emptying a store: it is empty (`emptied`); what must be done first failed (`failed`),
 * or found it isn't to be emptied (`left`), and it carries on with all it had.
 */
export type Emptied = "emptied" | "failed" | "left";

/** What emptying a store asks of it, each step in the order it runs. */
export interface Emptying<R> {
	/**
	 * What it was doing hasn't ended, or failed to (`cause`), so it is reset, with nothing deleted: for
	 * the store's log.
	 */
	readonly stuck: (cause?: unknown) => void;
	/**
	 * What must be done while the store still holds its data, in the services handed to it, which are its
	 * own: whether to go on. Answering anything but `go` deletes nothing, and the store carries on in
	 * them.
	 */
	readonly first: (
		runtime: ManagedRuntime.ManagedRuntime<R, never>,
	) => Promise<"go" | Exclude<Emptied, "emptied">>;
	/** The storage is gone, and the services for the empty store aren't built yet. */
	readonly emptied: () => void;
}

/** The services a store runs in (`current`), which emptying it replaces (`empty`). */
export class StoreRuntime<R> {
	readonly #ctx: DurableObjectState;
	readonly #build: () => ManagedRuntime.ManagedRuntime<R, never>;
	readonly #start: (runtime: ManagedRuntime.ManagedRuntime<R, never>) => Promise<void>;
	#current: ManagedRuntime.ManagedRuntime<R, never> | undefined;
	#emptying: Promise<Emptied> | undefined;

	/**
	 * The services `build` makes over the store's storage, and `start` gets ready, migrations included,
	 * before the store takes any call. Both run again for a store once it is emptied.
	 */
	constructor(
		ctx: DurableObjectState,
		build: () => ManagedRuntime.ManagedRuntime<R, never>,
		start: (runtime: ManagedRuntime.ManagedRuntime<R, never>) => Promise<void>,
	) {
		this.#ctx = ctx;
		this.#build = build;
		this.#start = start;
		const first = build();
		this.#current = first;
		void ctx.blockConcurrencyWhile(() => start(first));
	}

	/**
	 * What the store runs in now, or none while it is being emptied. Whatever reaches it then is
	 * refused at once and never waits: something the store was doing may be waiting for that very
	 * answer, by way of another store, and emptying it waits for what it was doing.
	 *
	 * Something that takes several steps holds on to what it began in, and stops where that is no
	 * longer what the store runs in: the store was emptied meanwhile.
	 */
	get current(): ManagedRuntime.ManagedRuntime<R, never> | undefined {
		return this.#current;
	}

	/**
	 * While the store is being emptied, what comes of that (`empty`); nothing at any other time.
	 * What outlives the services it ran in, as an alarm does, asks before it writes to the storage: an
	 * emptied store keeps nothing, and one that couldn't be emptied keeps all it had.
	 */
	get emptying(): Promise<Emptied> | undefined {
		return this.#emptying;
	}

	/**
	 * Runs `work` while the store takes no calls, in services of its own that end with it. The store's
	 * own services won't do there: their SQL client lets one fiber at a time at the storage, and one
	 * paused with its turn before the lock keeps it until after.
	 */
	alone<A>(work: (runtime: ManagedRuntime.ManagedRuntime<R, never>) => Promise<A>): Promise<A> {
		return this.#ctx.blockConcurrencyWhile(async () => {
			const alone = this.#build();

			try {
				return await work(alone);
			} finally {
				await alone.dispose();
			}
		});
	}

	/**
	 * Empties the store, and answers what came of it (`Emptying.first`). Asked again while it is being
	 * emptied, it answers what comes of that, whoever's steps those are. It takes at most `END_MS`,
	 * and then what `first` takes, which the platform gives 30 seconds.
	 */
	empty(steps: Emptying<R>): Promise<Emptied> {
		this.#emptying ??= this.#empty(steps).finally(() => {
			this.#emptying = undefined;
		});

		return this.#emptying;
	}

	async #empty({ stuck, first, emptied }: Emptying<R>): Promise<Emptied> {
		const before = this.#current;
		this.#current = undefined;

		if (before !== undefined) {
			const ending = await endingOf(before.dispose());

			if (!ending.ended) {
				stuck(ending.cause);
				this.#ctx.abort(STUCK_REASON);

				throw new Error(STUCK_REASON);
			}
		}

		return this.#ctx.blockConcurrencyWhile(async () => {
			const alone = this.#build();

			const next = await first(alone);

			if (next !== "go") {
				this.#current = alone;

				return next;
			}

			await alone.dispose();
			// Deleted first, so no alarm wakes the store to make its storage again.
			await this.#ctx.storage.deleteAlarm();
			await this.#ctx.storage.deleteAll();
			emptied();
			const empty = this.#build();
			await this.#start(empty);
			this.#current = empty;

			return "emptied";
		});
	}
}

/** Whether what a store was doing ended, and what it failed with where it did fail. */
interface Ending {
	readonly ended: boolean;
	readonly cause?: unknown;
}

/** How `ending` came out: one that failed has not ended. */
const outcomeOf = async (ending: Promise<void>): Promise<Ending> => {
	try {
		await ending;

		return { ended: true };
	} catch (error) {
		return { ended: false, cause: error };
	}
};

/** How `ending` came out within `END_MS`: one still at it then has not ended. */
const endingOf = async (ending: Promise<void>): Promise<Ending> => {
	const { promise: late, resolve } = Promise.withResolvers<Ending>();
	const timer = setTimeout(() => resolve({ ended: false }), END_MS);

	try {
		return await Promise.race([outcomeOf(ending), late]);
	} finally {
		clearTimeout(timer);
	}
};
