// A stand-in for our tunnels: what `services/tunnels` promises, in memory, and the ways it can fail.
import { Effect } from "effect";
import {
	TunnelsFull,
	TunnelsGone,
	TunnelsOvertaken,
	TunnelsUnavailable,
} from "../../src/store/index.ts";
import type { Tunnels, Turn } from "../../src/store/index.ts";

interface Made {
	readonly address: string;
	key: number;
	up: boolean;
}

/** What has been made and asked, and what a test says goes wrong. */
export const CLOUD = {
	/** Whether this deployment has tunnels at all. */
	deployed: true,
	full: false,
	down: false,
	/** A call that dies in place of answering. */
	broken: false,
	/** What each call waits for before it is answered, so a test can act while one is under way. */
	until: Promise.resolve(),
	/** What the calls of one kind wait for besides, and nobody else's. */
	hung: new Map<string, Promise<void>>(),
	calls: new Array<string>(),
	made: new Map<string, Made>(),
	removed: new Set<string>(),
	/** The highest turn each tunnel was asked by. */
	turns: new Map<string, number>(),
	/** What each call to remove one said, whatever came of it. */
	removals: new Array<Parameters<Tunnels["remove"]>[0]>(),
};

export const resetCloud = () => {
	CLOUD.deployed = true;
	CLOUD.full = false;
	CLOUD.down = false;
	CLOUD.broken = false;
	CLOUD.until = Promise.resolve();
	CLOUD.hung = new Map();
	CLOUD.calls = [];
	CLOUD.removals = [];
};

/** The key a tunnel is run with: a test looks for `very-secret` where no key may be. */
export const keyOf = (name: string) => `very-secret-${name}-${CLOUD.made.get(name)?.key}`;

const called = (what: string, name: string) =>
	Effect.gen(function* () {
		CLOUD.calls.push(`${what} ${name}`);
		yield* Effect.promise(async () => CLOUD.until);
		yield* Effect.promise(async () => CLOUD.hung.get(what));

		if (CLOUD.broken) {
			return yield* Effect.die(new Error("The stand-in broke."));
		}

		return CLOUD.down ? yield* Effect.fail(new TunnelsUnavailable()) : undefined;
	});

/** Takes a call by its turn, unless the tunnel was asked by a higher one since, or is gone. */
const taken = ({ name, turn }: Turn) =>
	Effect.suspend((): Effect.Effect<void, TunnelsGone | TunnelsOvertaken> => {
		if (CLOUD.removed.has(name)) {
			return Effect.fail(new TunnelsGone());
		}

		if (turn < (CLOUD.turns.get(name) ?? 0)) {
			return Effect.fail(new TunnelsOvertaken());
		}

		CLOUD.turns.set(name, turn);

		return Effect.void;
	});

export const tunnels: Tunnels = {
	make: ({ name, turn }) =>
		Effect.gen(function* () {
			yield* called("make", name);
			yield* taken({ name, turn });

			const made = CLOUD.made.get(name);

			if (made === undefined) {
				if (CLOUD.full) {
					return yield* Effect.fail(new TunnelsFull());
				}

				CLOUD.made.set(name, { address: `${name}.mac.test`, key: 1, up: true });
			} else {
				made.up = true;
			}

			return { address: `${name}.mac.test`, key: keyOf(name) };
		}),
	replaceKey: ({ name, turn }) =>
		Effect.gen(function* () {
			yield* called("replaceKey", name);
			yield* taken({ name, turn });
			const made = CLOUD.made.get(name);

			if (made === undefined) {
				return yield* Effect.fail(new TunnelsUnavailable());
			}

			made.key += 1;

			return { key: keyOf(name) };
		}),
	rest: ({ name, turn }) =>
		Effect.gen(function* () {
			yield* called("rest", name);
			yield* taken({ name, turn });
			const made = CLOUD.made.get(name);

			if (made !== undefined) {
				made.up = false;
			}
		}),
	remove: ({ name, turn, isStopped }) =>
		Effect.gen(function* () {
			CLOUD.removals.push({ name, turn, isStopped });
			yield* called("remove", name);
			CLOUD.made.delete(name);
			CLOUD.removed.add(name);
		}),
};
