import { Clock, Context, Deferred, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { AddressRequest, Tunnel, TunnelStatus } from "../contract/index.ts";
import { randomHex } from "../domain/bytes.ts";
import {
	KEY_CHANGES_AN_HOUR,
	KEY_CHANGES_OF_ALL_AN_HOUR,
	KEY_TRIES_AN_HOUR,
	TUNNEL_RESTS_AFTER,
	TUNNELS_AN_HOUR,
	TUNNELS_GOING_MAX,
} from "../domain/limits.ts";
import { refuse, refuseFor } from "../domain/refusals.ts";
import type { Refusal } from "../domain/refusals.ts";
import { EVENTS } from "../log/index.ts";
import { stillTheirs } from "./macs.ts";
import { outside, waitAfter } from "./outside.ts";
import { TunnelsUnavailable } from "./ports.ts";
import type { Tunnels, TunnelsFull } from "./ports.ts";
import { Sockets } from "./sockets.ts";
import { change, query } from "./storage.ts";
import { askedOfTunnel, tunnelChanged } from "./unanswered.ts";

/**
 * Our tunnels for the person's Macs. The store writes down what it wants of each one, and everything that
 * is ever asked of `Tunnels` is worked out from that afresh, on the alarm: an answer to something no
 * longer wanted is dropped. A tunnel's key is never written down. A Mac that asks for it has the same
 * tunnel made again, which answers the one there is.
 */

/** What changing a key comes to. */
type Changing = Deferred.Deferred<
	{ readonly key: string },
	Refusal<"mac.unknown" | "tunnel.stopped" | "rate.limited" | "retry_later">
>;

/** The deployment's tunnels, if it has any, and each key being changed now, by its tunnel's name. */
export class OurTunnels extends Context.Service<
	OurTunnels,
	{ readonly port: Tunnels | undefined; readonly changing: Map<string, Changing> }
>()("loopback/connect/OurTunnels") {}

const SECOND = 1000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** How long a Mac is told to wait, in seconds, while too many of its person's tunnels are still going. */
const WHILE_GOING = 60;

/** How often a tunnel is tried again before its Mac is told that it failed. It is tried still after that. */
const FAILED_AFTER = 3;

interface TunnelRow {
	readonly name: string;
	readonly mac: string;
	/** The one the Mac uses, or the one it is moving to. */
	readonly part: "now" | "next";
	readonly wanted: "up" | "rest" | "gone";
	/** Goes up with every change of `wanted`, so an answer to an earlier one is known. */
	readonly turn: number;
	readonly status: TunnelStatus;
	readonly address: string | null;
	readonly tries: number;
	readonly failingSince: number | null;
	readonly logged: number;
}

const rowsOf = (mac: string) =>
	query<TunnelRow>`
		SELECT name, mac, part, wanted, turn, status, address, tries, failing_since AS failingSince, logged
		FROM tunnels WHERE mac = ${mac} AND wanted <> 'gone' ORDER BY part
	`;

/** Wants something else of one tunnel, from now. */
const want = (name: string, wanted: TunnelRow["wanted"], now: number) =>
	query`
		UPDATE tunnels SET wanted = ${wanted}, turn = turn + 1, due_at = ${now}, tries = 0,
			failing_since = NULL, logged = 0, status = 'making'
		WHERE name = ${name}
	`;

/** Wants every tunnel of a Mac's gone. Their names are never used again. */
export const letTunnelsGo = (mac: string, now: number) =>
	Effect.gen(function* () {
		for (const { name } of yield* rowsOf(mac)) {
			yield* want(name, "gone", now);
		}
	});

/** Wants every tunnel there is gone, and forgets all else that was known of them. */
export const everyTunnelGoes = (now: number) =>
	Effect.gen(function* () {
		const held = yield* query<Pick<TunnelRow, "name">>`
			SELECT name FROM tunnels WHERE wanted <> 'gone'
		`;

		for (const { name } of held) {
			yield* want(name, "gone", now);
		}

		yield* query`UPDATE tunnels SET mac = '', address = NULL, used_at = 0`;
	});

/** A Mac is here: whatever rested while it was away comes back, at the address it had. */
export const wakeTunnels = (mac: string, now: number) =>
	Effect.gen(function* () {
		for (const { name, wanted } of yield* rowsOf(mac)) {
			if (wanted === "rest") {
				yield* want(name, "up", now);
			}
		}

		yield* query`UPDATE tunnels SET used_at = ${now} WHERE mac = ${mac}`;
	});

/** Wants a new tunnel, under a name never used before. */
const anew = (mac: string, part: TunnelRow["part"], now: number) =>
	Effect.gen(function* () {
		const going = yield* query`SELECT 1 FROM tunnels WHERE wanted = 'gone'`;

		if (going.length >= TUNNELS_GOING_MAX) {
			return yield* refuseFor("rate.limited", WHILE_GOING);
		}

		yield* query`DELETE FROM tunnel_names WHERE made_at <= ${now - HOUR}`;

		const made = yield* query<{ readonly at: number }>`
			SELECT made_at AS at FROM tunnel_names ORDER BY made_at
		`;

		const [first] = made;

		if (first !== undefined && made.length >= TUNNELS_AN_HOUR) {
			return yield* refuseFor("rate.limited", (first.at + HOUR - now) / SECOND);
		}

		const name = randomHex(16);
		yield* query`INSERT INTO tunnel_names (name, made_at) VALUES (${name}, ${now})`;
		yield* query`
			INSERT INTO tunnels (name, mac, part, wanted, status, due_at, used_at)
			VALUES (${name}, ${mac}, ${part}, 'up', 'making', ${now}, ${now})
		`;

		return undefined;
	});

/** Whether we stopped the person's account. */
const isStopped = Effect.map(
	query`SELECT 1 FROM person WHERE stopped = 1`,
	(rows) => rows.length > 0,
);

/** Refuses an account that we stopped. */
const notStopped = Effect.gen(function* () {
	return (yield* isStopped) ? yield* refuse("tunnel.stopped") : undefined;
});

/**
 * The deployment's tunnels, for a person who may have one: or the refusal that their account is stopped,
 * or that there are none here. It belongs in the change it allows.
 */
const ours = Effect.gen(function* () {
	yield* notStopped;
	const { port } = yield* OurTunnels;

	return port ?? (yield* refuse("tunnel.unavailable"));
});

/** Starts making a tunnel for a Mac, or tries again for the one it wants already. */
export const startTunnel = (mac: string) =>
	change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* stillTheirs(mac);
			yield* ours;

			const others = yield* query`
				SELECT 1 FROM tunnels WHERE mac <> ${mac} AND wanted <> 'gone' LIMIT 1
			`;

			if (others.length > 0) {
				return yield* refuse("tunnel.one_mac");
			}

			yield* wakeTunnels(mac, now);

			if ((yield* rowsOf(mac)).length === 0) {
				yield* anew(mac, "now", now);
			} else {
				yield* query`
					UPDATE tunnels SET due_at = ${now}
					WHERE mac = ${mac} AND wanted = 'up' AND status <> 'ready'
				`;
			}

			yield* query`UPDATE macs SET way = 'ours' WHERE device = ${mac}`;

			return undefined;
		}),
	);

/**
 * Moves a Mac to a new address. The new tunnel is made first, and the old one stays until the Mac says
 * it is reached at the new address (`reachedAt`). Asked again while that is under way, it is the same move.
 */
export const moveTunnel = (mac: string) =>
	change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* ours;
			yield* wakeTunnels(mac, now);
			const held = yield* rowsOf(mac);

			if (held.length === 0) {
				return yield* refuse("tunnel.not_found");
			}

			if (held.some(({ part }) => part === "next")) {
				yield* query`
					UPDATE tunnels SET due_at = ${now}
					WHERE mac = ${mac} AND part = 'next' AND wanted = 'up' AND status <> 'ready'
				`;
			} else if (held.some(({ address }) => address !== null)) {
				yield* anew(mac, "next", now);
			}

			// One that never had an address has none to move from.
			return undefined;
		}),
	);

/** A Mac loses our tunnel, and so is reached nowhere. */
const loseTunnel = (mac: string, now: number) =>
	Effect.gen(function* () {
		yield* letTunnelsGo(mac, now);
		yield* query`UPDATE macs SET way = NULL, address = NULL WHERE device = ${mac} AND way = 'ours'`;
	});

/** Removes a Mac's tunnel. One that isn't there is removed already. */
export const removeTunnel = (mac: string) =>
	change(Effect.flatMap(Clock.currentTimeMillis, (now) => loseTunnel(mac, now)));

/**
 * Writes down that the account is stopped or isn't, as was said at `saidAt`, and answers what became of
 * that and whether it changed anything. It refuses a store that is nobody's.
 */
const sayStopped = (isNow: boolean, saidAt: number) =>
	Effect.gen(function* () {
		const [person] = yield* query<{ readonly stopped: number; readonly said: number | null }>`
			SELECT stopped, stopped_said_at AS said FROM person
		`;

		if (person === undefined) {
			return yield* refuse("not_found");
		}

		if (person.said !== null && saidAt < person.said) {
			return { word: "late" as const, isNews: false };
		}

		yield* query`UPDATE person SET stopped = ${isNow ? 1 : 0}, stopped_said_at = ${saidAt}`;

		return { word: "stands" as const, isNews: isNow !== (person.stopped === 1) };
	});

/**
 * Stops the account: every tunnel there is goes, and neither a new one nor a new key is to be had until
 * that is lifted. Done twice, it is as done once. Each Mac that lost one is told.
 */
export const stop = Effect.fn("Connect.stop")(function* (saidAt: number) {
	return yield* change(
		Effect.gen(function* () {
			const told = yield* sayStopped(true, saidAt);

			if (!told.isNews) {
				return told.word;
			}

			const now = yield* Clock.currentTimeMillis;
			// One that was going already is asked for again now, and not when its next try is due, as that
			// may be an hour away and what was asked last said that the account isn't stopped.
			yield* query`UPDATE tunnels SET turn = turn + 1, due_at = ${now} WHERE wanted = 'gone'`;

			const held = yield* query<Pick<TunnelRow, "mac">>`
				SELECT DISTINCT mac FROM tunnels WHERE wanted <> 'gone'
			`;

			for (const { mac } of held) {
				yield* loseTunnel(mac, now);
				yield* tunnelChanged(mac);
			}

			return told.word;
		}),
	);
});

/** Lifts the stop. Each Mac is told, as any may then ask for a tunnel, and gets a new one. */
export const lift = Effect.fn("Connect.lift")(function* (saidAt: number) {
	return yield* change(
		Effect.gen(function* () {
			const told = yield* sayStopped(false, saidAt);

			if (told.isNews) {
				const macs = yield* query<{ readonly mac: string }>`SELECT device AS mac FROM macs`;
				yield* Effect.forEach(macs, ({ mac }) => tunnelChanged(mac), { discard: true });
			}

			return told.word;
		}),
	);
});

/** Sets an address of the person's own, in place of any tunnel of ours. */
export const setAddress = (mac: string, { way, address }: AddressRequest) =>
	change(
		Effect.gen(function* () {
			yield* letTunnelsGo(mac, yield* Clock.currentTimeMillis);
			yield* query`UPDATE macs SET way = ${way}, address = ${address} WHERE device = ${mac}`;
		}),
	);

/**
 * A Mac said that it is reached at `address`. An address of the person's own is the Mac's to say. Where a
 * tunnel of ours is, we know ourselves, and all it can say is that it is reached there: at any other, as at
 * one that a stop took, nobody would reach it. If it is where the Mac was moving, the old tunnel can go.
 */
export const reachedAt = (mac: string, address: string, now: number) =>
	Effect.gen(function* () {
		const held = yield* rowsOf(mac);
		const at = held.find((row) => row.status === "ready" && row.address === address);

		yield* query`
			UPDATE macs SET address = ${address}
			WHERE device = ${mac} AND (way IN ('your-account', 'your-address') OR ${at === undefined ? 0 : 1})
		`;

		if (at?.part !== "next") {
			return;
		}

		for (const { name, part } of held) {
			if (part === "now") {
				yield* want(name, "gone", now);
			}
		}

		yield* query`UPDATE tunnels SET part = 'now' WHERE name = ${at.name}`;
	});

/** One call to `Tunnels`, which always comes to an answer. */
const asked = <A, E>(call: Effect.Effect<A, E | TunnelsUnavailable>) =>
	outside("tunnels", call, () => new TunnelsUnavailable());

/** What a try came to. */
type Came =
	| { readonly to: "ready"; readonly address: string }
	| { readonly to: "full" | "unavailable" | "done" };

const unavailable = () => Effect.succeed<Came>({ to: "unavailable" });

/** Does what is wanted of one tunnel now. */
const tried = (
	port: Tunnels,
	{ name, wanted }: TunnelRow,
): Effect.Effect<Came, never, SqlClient.SqlClient> => {
	switch (wanted) {
		case "up": {
			return asked(port.make({ name })).pipe(
				Effect.map(({ address }): Came => ({ to: "ready", address: `https://${address}` })),
				Effect.catchTags({
					TunnelsFull: () => Effect.succeed<Came>({ to: "full" }),
					TunnelsUnavailable: unavailable,
				}),
			);
		}

		case "rest": {
			return asked(port.rest({ name })).pipe(
				Effect.as<Came>({ to: "done" }),
				Effect.catchTag("TunnelsUnavailable", unavailable),
			);
		}

		case "gone": {
			return isStopped.pipe(
				Effect.flatMap((stopped) => asked(port.remove({ name, isStopped: stopped }))),
				Effect.as<Came>({ to: "done" }),
				Effect.catchTag("TunnelsUnavailable", unavailable),
			);
		}

		default: {
			return wanted satisfies never;
		}
	}
};

/** Writes down what a try came to, and answers whether the Mac has something new to hear. */
const written = (row: TunnelRow, came: Came) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;

		if (came.to === "done" && row.wanted === "gone") {
			yield* query`DELETE FROM tunnels WHERE name = ${row.name}`;

			return false;
		}

		if (came.to === "done" || came.to === "ready") {
			yield* query`
				UPDATE tunnels SET due_at = NULL, tries = 0, failing_since = NULL, logged = 0,
					status = ${came.to === "ready" ? "ready" : row.status},
					address = ${came.to === "ready" ? came.address : row.address}
				WHERE name = ${row.name}
			`;

			return came.to === "ready" && row.status !== "ready";
		}

		const tries = row.tries + 1;
		const gaveUp = tries > FAILED_AFTER ? "failed" : row.status;
		const status = came.to === "full" ? "full" : gaveUp;
		// Being full isn't a fault of this tunnel's, and whoever runs the tunnels is told of it there.
		const failingSince = came.to === "full" ? null : (row.failingSince ?? now);
		const stuck = failingSince !== null && now - failingSince >= DAY;

		if (stuck && row.logged === 0) {
			yield* Effect.logError("A tunnel hasn't become what it should for a day").pipe(
				Effect.annotateLogs({ event: EVENTS.tunnelStuck }),
			);
		}

		yield* query`
			UPDATE tunnels SET due_at = ${now + waitAfter(row.tries)}, tries = ${tries},
				failing_since = ${failingSince}, logged = ${stuck ? 1 : 0}, status = ${status}
			WHERE name = ${row.name}
		`;

		return row.wanted === "up" && status !== row.status;
	});

/** The row as it was when `turn` was wanted, or nothing once something else is. */
const still = (name: string, turn: number) =>
	Effect.map(
		query<TunnelRow>`
			SELECT name, mac, part, wanted, turn, status, address, tries, failing_since AS failingSince, logged
			FROM tunnels WHERE name = ${name} AND turn = ${turn}
		`,
		([row]) => row,
	);

/**
 * Tries what is wanted of one tunnel, and writes what came of it if it is wanted still. Where the
 * deployment has no tunnels any more, that is a try like any other that came to nothing: it is made
 * again, ever further apart, until it has them back.
 */
const work = (port: Tunnels | undefined, row: TunnelRow) =>
	Effect.gen(function* () {
		const came = yield* port === undefined ? unavailable() : tried(port, row);

		yield* change(
			Effect.gen(function* () {
				const now = yield* still(row.name, row.turn);

				if (now !== undefined && (yield* written(now, came))) {
					yield* tunnelChanged(row.mac);
				}
			}),
		);
	});

/** Rests each tunnel whose Mac hasn't been heard from for long enough. */
const restUnused = (now: number) =>
	Effect.gen(function* () {
		const sockets = yield* Sockets;

		const unused = yield* query<{
			readonly name: string;
			readonly mac: string;
			readonly usedAt: number;
			readonly heardAt: number | null;
		}>`
			SELECT t.name, t.mac, t.used_at AS usedAt, m.heard_at AS heardAt
			FROM tunnels t LEFT JOIN macs m ON m.device = t.mac
			WHERE t.wanted = 'up' AND t.used_at <= ${now - TUNNEL_RESTS_AFTER}
		`;

		for (const { name, mac, usedAt, heardAt } of unused) {
			const used = Math.max(usedAt, sockets.heard(mac, heardAt) ?? 0);

			if (used <= now - TUNNEL_RESTS_AFTER) {
				yield* want(name, "rest", now);
			} else {
				yield* query`UPDATE tunnels SET used_at = ${used} WHERE name = ${name}`;
			}
		}
	});

/** Does everything that is due for every tunnel. */
export const runTunnels = Effect.fn("Connect.tunnels")(function* (now: number) {
	const { port } = yield* OurTunnels;

	yield* change(restUnused(now));

	const due = yield* query<TunnelRow>`
		SELECT name, mac, part, wanted, turn, status, address, tries, failing_since AS failingSince, logged
		FROM tunnels WHERE due_at <= ${now}
	`;

	yield* Effect.forEach(due, (row) => work(port, row), { concurrency: "unbounded", discard: true });
});

/** Where a Mac's tunnel stands: the one it should use, and how a move to another is coming along. */
const standing = (mac: string) =>
	Effect.gen(function* () {
		const held = yield* rowsOf(mac);
		const next = held.find(({ part }) => part === "next");
		const row = next?.status === "ready" ? next : held.find(({ part }) => part === "now");

		if (row === undefined) {
			return yield* refuse("tunnel.not_found");
		}

		const move = next === undefined || next === row ? undefined : next.status;

		return { row, moving: move === undefined ? {} : { move } };
	});

/** How long until a key that couldn't be had may be, in seconds: `Tunnels` tries one once a minute at most. */
const KEY_AGAIN = 60;

/** A key asked for while a Mac waits: it asks again later if that can't be done now. */
const fetched = (call: Effect.Effect<{ readonly key: string }, TunnelsFull | TunnelsUnavailable>) =>
	asked(call).pipe(Effect.mapError(() => refuseFor("retry_later", KEY_AGAIN)));

/** Asks how a Mac's tunnel is, with its key, which `key` gets, once it is ready. */
const shown = <C extends "mac.unknown" | "tunnel.stopped" | "rate.limited" | "retry_later", R>(
	mac: string,
	key: (port: Tunnels, name: string) => Effect.Effect<{ readonly key: string }, Refusal<C>, R>,
) =>
	Effect.gen(function* () {
		const { port, row, moving } = yield* change(
			Effect.gen(function* () {
				const there = yield* ours;
				yield* wakeTunnels(mac, yield* Clock.currentTimeMillis);

				return { port: there, ...(yield* standing(mac)) };
			}),
		);

		if (row.status !== "ready" || row.address === null) {
			return { status: row.status, ...moving } satisfies Tunnel;
		}

		// The account may have been stopped while the key was fetched. That is the answer then, whatever
		// came of it.
		const answer = yield* Effect.tapError(key(port, row.name), () => notStopped);
		yield* notStopped;

		// The tunnel may have been let go meanwhile. Then the key opens nothing.
		if ((yield* still(row.name, row.turn)) === undefined) {
			return yield* refuseFor("retry_later", 1);
		}

		return {
			status: "ready",
			address: row.address,
			key: answer.key,
			...moving,
		} satisfies Tunnel;
	});

/** How a Mac's tunnel is coming along, and its address and key once it is ready. */
export const tunnelOf = (mac: string) =>
	Effect.andThen(
		// On its own, and first: the call is the answer to a `tunnel` even where it is refused.
		askedOfTunnel(mac),
		shown(mac, (port, name) => fetched(port.make({ name }))),
	);

/** Forgets what is counted no more: the changes of key, and the tries at one, of an hour ago. */
export const forgetOldChanges = (now: number) =>
	query`DELETE FROM key_changes WHERE at <= ${now - HOUR}`;

/**
 * Runs `effect` as one of the changes of key a Mac may have in an hour, and a person whichever of their
 * Macs had the tunnel then. One that came to nothing doesn't count as a change, so a Mac can try again
 * while the tunnels are out of reach, but it does as a try: each is asked of `Tunnels`, which everybody
 * shares, and may have been done there though none was told. A person's limit may be passed by a few, as a
 * Mac that moves has two tunnels, and one that gave its tunnel up may have a change of it still under way.
 */
const counted = <A, E, R>(mac: string, effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const taken = yield* change(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				yield* stillTheirs(mac);
				yield* notStopped;
				yield* forgetOldChanges(now);

				const all = yield* query<{
					readonly mac: string;
					readonly at: number;
					readonly changed: number;
				}>`SELECT mac, at, changed FROM key_changes ORDER BY at`;

				const changesOfAll = all.filter(({ changed }) => changed !== 0);
				const changes = changesOfAll.filter((one) => one.mac === mac);
				const tries = all.filter((one) => one.mac === mac);

				const full = [
					...(changes.length >= KEY_CHANGES_AN_HOUR ? changes.slice(0, 1) : []),
					...(changesOfAll.length >= KEY_CHANGES_OF_ALL_AN_HOUR ? changesOfAll.slice(0, 1) : []),
					...(tries.length >= KEY_TRIES_AN_HOUR ? tries.slice(0, 1) : []),
				];

				if (full.length > 0) {
					const again = Math.max(...full.map(({ at }) => at)) + HOUR;

					return yield* refuseFor("rate.limited", (again - now) / SECOND);
				}

				const [row] = yield* query<{ readonly id: number }>`
					INSERT INTO key_changes (mac, at) VALUES (${mac}, ${now}) RETURNING rowid AS id
				`;

				return row?.id ?? null;
			}),
		);

		return yield* Effect.tap(
			effect,
			() => query`UPDATE key_changes SET changed = 1 WHERE rowid = ${taken}`,
		);
	});

/**
 * Gives a Mac's tunnel another key, so that no new connection reaches whoever held the old one. It happens
 * once at a time: a Mac that asks again meanwhile gets the key the first change came to. A tunnel that isn't
 * ready has none to change. That is refused, or the Mac would take the answer for a key that was changed.
 */
export const replaceTunnelKey = (mac: string) =>
	Effect.filterOrFail(
		shown(mac, (port, name) =>
			Effect.gen(function* () {
				const { changing } = yield* OurTunnels;
				const under = changing.get(name);

				if (under !== undefined) {
					return yield* Deferred.await(under);
				}

				const mine: Changing = Deferred.makeUnsafe();
				changing.set(name, mine);

				return yield* counted(mac, fetched(port.replaceKey({ name }))).pipe(
					Effect.onExit((exit) =>
						Effect.sync(() => {
							changing.delete(name);
						}).pipe(Effect.andThen(Deferred.done(mine, exit))),
					),
				);
			}),
		),
		(tunnel) => "key" in tunnel,
		() => refuseFor("retry_later", KEY_AGAIN),
	);
