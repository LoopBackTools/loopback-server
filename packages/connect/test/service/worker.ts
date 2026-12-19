// The Worker the service's tests run against: the edge and the store as a deployment composes them, in
// one Worker, so every request a test sends crosses the handler, a real binding and a real store.
import { Effect } from "effect";
import type { Clock } from "effect";
import { CannotSay, createConnect, Unauthorized } from "../../src/edge/index.ts";
import type { Callers, Stores } from "../../src/edge/index.ts";
import { clockHook, connectStore } from "../../src/store/index.ts";
import { clockFor } from "./clock.ts";
import { phone, PHONE } from "./phone.ts";
import { CLOUD, tunnels } from "./tunnels.ts";

/**
 * Who a test's request is from: `Bearer ada` is Ada, in an app of theirs, `Bearer ada.s2` is in an app
 * by the sign-in `s2`, and `Bearer ada.web` is on the web. `Bearer unreachable`
 * is one whose sign-in can't be checked now.
 */
const callers: Callers = (request) => {
	if (request.headers.get("Authorization") === "Bearer unreachable") {
		return Effect.fail(new CannotSay());
	}

	const [, person, signIn] =
		/^Bearer ([a-z0-9-]+)(?:\.(web|s\d))?$/.exec(request.headers.get("Authorization") ?? "") ?? [];

	return person === undefined
		? Effect.fail(new Unauthorized({}))
		: Effect.succeed({
				person,
				may: signIn === "web" ? "list-and-remove" : "everything",
				...(signIn !== undefined && signIn !== "web" && { signIn }),
			});
};

/** How many times the edge reached a store, by the store's address. */
export const REACHED = new Map<string, number>();

/** What a test says has been asked too often: `live <key>` or `calls <key>`. */
export const LIMITED = new Set<string>();

/** The keys whose limiter can't be asked now. */
export const UNASKED = new Set<string>();

/** The namespace, counting each store it hands out. */
const counting = (stores: Stores): Stores => ({
	idFromName: (name) => stores.idFromName(name),
	idFromString: (id) => stores.idFromString(id),
	get: (id) => {
		REACHED.set(id.toString(), (REACHED.get(id.toString()) ?? 0) + 1);

		return stores.get(id);
	},
});

const connect = createConnect<Env>({
	store: (_env, ctx) => counting(ctx.exports.ConnectStore),
	callers: () => callers,
	limit: () => (key, of) =>
		UNASKED.has(key) ? Effect.fail(new CannotSay()) : Effect.succeed(!LIMITED.has(`${of} ${key}`)),
});

export default {
	fetch: async (request, env, ctx) => connect.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;

/** The store, reading the clock a test holds for it. */
export class ConnectStore extends connectStore<Env>({
	tunnels: () => (CLOUD.deployed ? tunnels : undefined),
	phone: () => (PHONE.deployed ? phone : undefined),
}) {
	protected override [clockHook](): Clock.Clock {
		return clockFor(this.ctx.id.toString());
	}
}
