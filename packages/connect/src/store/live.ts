import { Clock, Effect, Option, Predicate, Schema } from "effect";
import type { SeenMessage, ToMac } from "../contract/index.ts";
import { CLOSE } from "../contract/index.ts";
import { FromMac } from "../contract/schema.ts";
import { publicKey, verify } from "../domain/keys.ts";
import { removedBytes, seenBytes } from "../domain/statement.ts";
import { admitMac, keepSeen, seenOf } from "./macs.ts";
import type { SignedBy } from "./macs.ts";
import { answered, removalsFor } from "./removals.ts";
import type { Removed } from "./removals.ts";
import { close, macTag, send, Sockets } from "./sockets.ts";
import { change, query } from "./storage.ts";
import { hasTunnelNews, tookUp, wakeTunnels } from "./tunnels.ts";

/**
 * A Mac's one connection. It is told the last `seen` it gave before anything else, so a Mac whose list
 * was put back to an older one finds out, whichever way it was put back.
 */

/** A `state`, as it is read. */
type State = Extract<typeof FromMac.Type, { readonly type: "state" }>;

const REPLACED = "A newer connection from this Mac took over.";
const UNREADABLE = "That message couldn't be read.";

/** The most one message from a Mac may be, in characters: 64 devices shut out, each with a long name. */
const LONGEST = 64 * 1024;

const seenMessage = (seen: SeenMessage["seen"]) =>
	JSON.stringify({ type: "seen", ...(seen !== undefined && { seen }) } satisfies SeenMessage);

/** Opens a Mac's connection, closing the one it had, and answers the caller's end of it. */
export const openLive = Effect.fn("Connect.live")(function* (by: SignedBy) {
	const sockets = yield* Sockets;
	const mac = yield* admitMac(by);
	const now = yield* Clock.currentTimeMillis;

	yield* query`UPDATE macs SET heard_at = ${now} WHERE device = ${mac}`;
	yield* change(wakeTunnels(mac, now));

	const before = sockets.under(macTag(mac));
	const { client, ours } = sockets.accept(macTag(mac));

	for (const socket of before) {
		close(socket, CLOSE.replaced, REPLACED);
	}

	send(ours, seenMessage(yield* seenOf(mac)));

	for (const removal of yield* removalsFor(mac)) {
		send(ours, JSON.stringify(removal));
	}

	if (yield* hasTunnelNews(mac)) {
		send(ours, JSON.stringify({ type: "tunnel" } satisfies ToMac));
	}

	return client;
});

/** A Mac's own machine key. */
const machineKey = (mac: string) =>
	Effect.gen(function* () {
		const [row] = yield* query<{ readonly text: string }>`
			SELECT text FROM keys WHERE device = ${mac} AND role = 'machine'
		`;

		return row === undefined ? undefined : yield* Effect.orDie(publicKey(row.text));
	});

/** What a Mac says of itself, and the `seen` beside it, kept if it may be. */
const state = (mac: string, message: State, seenIsGood: boolean) =>
	change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const before = yield* seenOf(mac);

			if (seenIsGood) {
				yield* keepSeen(mac, message.seen, message.held);
			}

			yield* query`
				UPDATE macs SET doing = ${message.doing}, version = ${message.version},
					address = COALESCE(${message.address ?? null}, address), said_at = ${now}, heard_at = ${now}
				WHERE device = ${mac}
			`;

			if (message.address !== undefined) {
				yield* tookUp(mac, message.address, now);
			}

			return before;
		}),
	);

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(FromMac));

/** Whether both of a `removed`'s signatures are the Mac's own. */
const removedIsGood = (key: Parameters<typeof verify>[0], message: Removed) =>
	Effect.zipWith(
		verify(key, message.seen.sig, seenBytes(message.seen)),
		verify(key, message.signature, removedBytes(message.order, message.out, message.seen)),
		(seen, removed) => seen && removed,
	);

/**
 * Takes one message from a Mac. Each `state` and `removed` is answered with the `seen` we held before
 * it. One that can't be read closes this connection alone.
 */
export const hear = (socket: WebSocket, tag: string, text: string | ArrayBuffer) =>
	Effect.gen(function* () {
		const mac = tag.slice(macTag("").length);
		const key = yield* machineKey(mac);

		const message =
			Predicate.isString(text) && text.length <= LONGEST
				? Option.getOrUndefined(decode(text))
				: undefined;

		if (key === undefined || message === undefined) {
			close(socket, CLOSE.unreadable, UNREADABLE);

			return;
		}

		switch (message.type) {
			case "state": {
				const good = yield* verify(key, message.seen.sig, seenBytes(message.seen));
				send(socket, seenMessage(yield* state(mac, message, good)));

				return;
			}

			case "removed": {
				if (!(yield* removedIsGood(key, message))) {
					close(socket, CLOSE.unreadable, UNREADABLE);

					return;
				}

				const { before, again } = yield* answered(mac, message);
				send(socket, seenMessage(before));

				if (again) {
					const waiting = yield* removalsFor(mac);

					for (const removal of waiting.filter(({ order }) => order === message.order)) {
						send(socket, JSON.stringify(removal));
					}
				}

				return;
			}

			default: {
				// A type from a newer app than this code: passed over.
			}
		}
	});

/** A Mac's connection ended: when it was last heard from is kept, with the pings nothing woke for. */
export const leftLive = (tag: string, lastPing: number | undefined) =>
	lastPing === undefined
		? Effect.void
		: Effect.asVoid(query`
				UPDATE macs SET heard_at = MAX(COALESCE(heard_at, 0), ${lastPing})
				WHERE device = ${tag.slice(macTag("").length)}
			`);
