// The Worker the service's tests run against: the edge and the store as a deployment composes them, in
// one Worker, so every request a test sends crosses the handler, a real binding and a real store.
import { env as deployed, exports } from "cloudflare:workers";
import { Effect } from "effect";
import type { Clock } from "effect";
import { CannotSay, createConnect, Unauthorized } from "../../src/edge/index.ts";
import type { Callers, Stores } from "../../src/edge/index.ts";
import type { StoreStub } from "../../src/store/calls.ts";
import { clockHook, connectStore } from "../../src/store/index.ts";
import { askedAt, clockOf, timeOf } from "./clock.ts";
import { phone, PHONE } from "./phone.ts";
import { CLOUD, tunnels } from "./tunnels.ts";

/**
 * Who a test's request is from: `Bearer ada` is Ada, in an app of theirs, `Bearer ada.s2` is in an app
 * by the sign-in `s2`, `Bearer ada.web` is on the web, and `Bearer ada.w2` is there by the session `w2`.
 * `Bearer ada.s0` is an app of theirs whose token never ends. `Bearer unreachable` is one whose sign-in can't be checked now.
 */
const callers: Callers = (request) => {
	if (request.headers.get("Authorization") === "Bearer unreachable") {
		return Effect.fail(new CannotSay());
	}

	const [, person, signIn] =
		/^Bearer ([a-z0-9-]+)(?:\.(web|[sw]\d))?$/.exec(request.headers.get("Authorization") ?? "") ??
		[];

	return person === undefined
		? Effect.fail(new Unauthorized({}))
		: Effect.succeed({
				person,
				may: signIn?.startsWith("w") === true ? "list-and-remove" : "everything",
				signIn: signIn === undefined || signIn === "web" ? `${person}-${signIn ?? "app"}` : signIn,
				// Made for this call, as good as a token ever is.
				expiresAt:
					signIn === "s0"
						? Infinity
						: askedAt(exports.ConnectStore.idFromName(person).toString()) + TOKEN_LASTS,
			});
};

/** How long a token is good for, as hosted's are. */
const TOKEN_LASTS = 5 * 60_000;

/** How many times the edge looked at the time for a call to a store, by the store's address. */
export const JUDGED = new Map<string, number>();

/** How many times the edge reached a store, by the store's address. */
export const REACHED = new Map<string, number>();

/** What has been asked too often: `live` or `calls` with a key, or `calls` or `removals` with a sign-in. */
export const LIMITED = new Set<string>();

/** What the limiter can't be asked about now: a key or a sign-in. */
export const UNASKED = new Set<string>();

/**
 * The stores that answer no connection now, by address, as where more is asked of one than it can do, and
 * what each was asked meanwhile. A test hands it on late, as a request that has ended can't.
 */
export const HELD = new Map<string, Array<Request>>();

interface Secret {
	key: string | undefined;
}

/** The deployment's secret as it is set now, or not at all. A test sets another, as a deploy would. */
export const SECRET: Secret = { key: deployed.CONNECT_KEY };

/** The namespace, counting each store it hands out. */
const counting = (stores: Stores): Stores => ({
	idFromName: (name) => stores.idFromName(name),
	idFromString: (id) => stores.idFromString(id),
	get: (id) => {
		REACHED.set(id.toString(), (REACHED.get(id.toString()) ?? 0) + 1);

		// SAFETY: the namespace is of `ConnectStore` below, which is a `StoreStub`.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: the platform types a stub's calls through its own mapping
		const store = stores.get(id) as StoreStub;
		const held = HELD.get(id.toString());

		return held === undefined
			? store
			: {
					fetch: async (request: Request) => {
						held.push(request);

						// As where a store gives up on what it was too busy for, long after the edge has.
						await scheduler.wait(6000);

						throw new Error("The store is asked too much.");
					},
				};
	},
});

const connect = createConnect<Omit<Env, "CONNECT_KEY"> & { readonly CONNECT_KEY: string }>({
	store: (_env, ctx) => counting(ctx.exports.ConnectStore),
	callers: () => callers,
	[clockHook]: (store) =>
		clockOf(() => {
			JUDGED.set(store, (JUDGED.get(store) ?? 0) + 1);

			return askedAt(store);
		}),
	limit: () => (counted) =>
		UNASKED.has(counted.id)
			? Effect.fail(new CannotSay())
			: Effect.succeed(!LIMITED.has(`${counted.of} ${counted.id}`)),
});

export default {
	fetch: async (request, env, ctx) =>
		// SAFETY: a deployment that never set the secret is served as any other, and has nothing there.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
		connect.fetch(request, { ...env, CONNECT_KEY: SECRET.key as string }, ctx),
} satisfies ExportedHandler<Env>;

const STARTED = new Map<string, Set<Promise<unknown>>>();

/** What a store started that nobody waits for, its alarms among it, by the store's address. */
const startedIn = (store: string) => {
	const started = STARTED.get(store) ?? new Set();
	STARTED.set(store, started);

	return started;
};

/** Waits until a store is done with everything it started, and with what came of that. */
export const isDone = async (store: string): Promise<void> => {
	const started = startedIn(store);

	while (started.size > 0) {
		const now = [...started];
		// oxlint-disable-next-line no-await-in-loop -- one may start another
		await Promise.allSettled(now);

		for (const work of now) {
			started.delete(work);
		}
	}
};

/** The alarm each store set that hasn't begun, by the store's address. */
const AHEAD = new Map<string, PromiseWithResolvers<void>>();

const begun = (store: string): void => {
	AHEAD.get(store)?.resolve();
	AHEAD.delete(store);
};

/**
 * Waits until the alarm that a store set has begun, for one that is due: the runtime runs it by itself, and
 * there is a moment in which it has taken it, so that none is set any more, and hasn't begun it yet.
 */
export const alarmBegins = async (store: string): Promise<void> => AHEAD.get(store)?.promise;

/** A store's state, telling of each alarm that is set. */
const watched = (ctx: DurableObjectState): DurableObjectState => {
	const { storage } = ctx;
	const store = ctx.id.toString();
	const setAlarm = storage.setAlarm.bind(storage);
	const deleteAlarm = storage.deleteAlarm.bind(storage);
	// One that the store set before it stopped is set anew as it starts.
	begun(store);

	storage.setAlarm = async (...given) => {
		if (!AHEAD.has(store)) {
			AHEAD.set(store, Promise.withResolvers());
		}

		await setAlarm(...given);
	};

	storage.deleteAlarm = async (...given) => {
		begun(store);
		await deleteAlarm(...given);
	};

	return ctx;
};

/** The store, reading the clock a test holds for it, and telling when it is done with what it started. */
export class ConnectStore extends connectStore<Env>({
	tunnels: () => (CLOUD.deployed ? tunnels : undefined),
	phone: () => (PHONE.deployed ? phone : undefined),
}) {
	constructor(ctx: DurableObjectState, env: Env) {
		super(watched(ctx), env);
		const waitUntil = ctx.waitUntil.bind(ctx);

		ctx.waitUntil = (work) => {
			startedIn(ctx.id.toString()).add(work);
			waitUntil(work);
		};
	}

	override async alarm(): Promise<void> {
		const work = super.alarm();
		const store = this.ctx.id.toString();
		startedIn(store).add(work);
		begun(store);
		await work;
	}

	protected override [clockHook](): Clock.Clock {
		return clockOf(() => timeOf(this.ctx.id.toString()));
	}
}
