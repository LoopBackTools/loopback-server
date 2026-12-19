import { Clock, Effect, Option, Predicate, Schema } from "effect";
import type { SeenMessage, ToMac } from "../contract/index.ts";
import { CLOSE } from "../contract/index.ts";
import { FromMac } from "../contract/schema.ts";
import { publicKey, verify } from "../domain/keys.ts";
import { refuseFor } from "../domain/refusals.ts";
import { isName, removedBytes, seenBytes, targetOf } from "../domain/statement.ts";
import type { Target } from "../domain/statement.ts";
import { EVENTS } from "../log/index.ts";
import type { Called } from "./calls.ts";
import { keepSeen, seenOf, stillTheirs } from "./macs.ts";
import { answered, removalsAfresh, takeOwed } from "./removals.ts";
import type { Removed } from "./removals.ts";
import { close, isNewer, macTag, send, Sockets } from "./sockets.ts";
import { change, query } from "./storage.ts";
import { hasTunnelNews, reachedAt, wakeTunnels } from "./tunnels.ts";
import { cutOff } from "./unanswered.ts";

/**
 * A Mac's one connection. It is told the last `seen` it gave before anything else, so a Mac whose list
 * was put back to an older one finds out, whichever way it was put back.
 */

/** A `state`, as it is read. */
type State = Extract<typeof FromMac.Type, { readonly type: "state" }>;

const UNREADABLE = "That message couldn't be read.";
const TOO_MUCH = "This Mac said too much. Wait longer before each new try.";

/** The most one message from a Mac may be, in characters: 64 devices shut out, each with a long name. */
const LONGEST = 64 * 1024;

/** A `seen`. The first on a connection also says how many removals wait, and may bring a new pass. */
const seenMessage = (seen: SeenMessage["seen"], waiting?: number, pass?: string) =>
	JSON.stringify({
		type: "seen",
		...(seen !== undefined && { seen }),
		...(waiting !== undefined && { waiting }),
		...(pass !== undefined && { pass }),
	} satisfies SeenMessage);

/**
 * Opens a Mac's connection, by the call with this `nonce`, made when `called` says, closing the one it
 * had, and answers the caller's end of it. The first thing it is told is the `seen` we hold and how many
 * removals wait, and then those, oldest first: its door stays closed until it has carried them out. They
 * are read, and sent, in one step with the socket's opening, so a removal asked for meanwhile is either
 * counted or sent after, and never lost. With that `seen` goes its new `pass`, if the edge made one.
 *
 * Two calls may reach the store in another order than the Mac made them, as where the first was kept
 * waiting until the Mac gave up on it, or was held back on its way. So one that is older than the call
 * behind the connection the Mac has changes nothing.
 */
export const openLive = Effect.fn("Connect.live")(function* (
	mac: string,
	nonce: string,
	called: Called,
	pass?: string,
) {
	const sockets = yield* Sockets;

	return yield* change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* stillTheirs(mac);

			const before = sockets.under(macTag(mac));

			if (before.some((socket) => isNewer(socket, called))) {
				return yield* refuseFor("retry_later", 1);
			}

			// When it called, and not when that was got to: it may have given up and gone to sleep since.
			yield* query`
				UPDATE macs SET heard_at = MAX(COALESCE(heard_at, 0), ${Math.min(called.taken, now)}) WHERE device = ${mac}
			`;
			yield* wakeTunnels(mac, now);

			const seen = yield* seenOf(mac);
			const removals = yield* removalsAfresh(mac);
			const tunnel = yield* hasTunnelNews(mac);

			yield* query`UPDATE macs SET told_at = ${tunnel ? now : null} WHERE device = ${mac}`;

			const { client, ours } = sockets.accept(macTag(mac), called);

			for (const socket of before) {
				// Its reason is the number of the call that opened the newer one, by which a Mac knows its own.
				close(socket, CLOSE.replaced, nonce);
			}

			send(ours, seenMessage(seen, removals.length, pass));

			for (const removal of removals) {
				send(ours, JSON.stringify(removal));
			}

			if (tunnel) {
				send(ours, JSON.stringify({ type: "tunnel" } satisfies ToMac));
			}

			return client;
		}),
	);
});

/** A Mac's own machine key. Its call was checked with that same key, so it can be read here. */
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
					said_at = ${now}, heard_at = ${now}
				WHERE device = ${mac}
			`;

			if (message.address !== undefined) {
				yield* reachedAt(mac, message.address, now);
			}

			return before;
		}),
	);

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(FromMac));

/** Whether both of a `removed`'s signatures are the Mac's own. */
const removedIsGood = (key: Parameters<typeof verify>[0], message: Removed, target: Target) =>
	Effect.zipWith(
		verify(key, message.seen.sig, seenBytes(message.seen)),
		verify(key, message.signature, removedBytes(message, target, message.out, message.seen)),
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

		const sockets = yield* Sockets;

		// One that was away may have any number of removals to answer, so those aren't counted.
		const isCounted = message.type !== "removed" || !(yield* takeOwed(mac));

		if (isCounted && sockets.isTooMuch(tag, yield* Clock.currentTimeMillis)) {
			yield* Effect.logWarning(
				"A Mac said too much in a minute, so its connection was closed",
			).pipe(Effect.annotateLogs({ event: EVENTS.saidTooMuch }));
			close(socket, CLOSE.tooMuch, TOO_MUCH);

			return;
		}

		switch (message.type) {
			case "state": {
				const good = yield* verify(key, message.seen.sig, seenBytes(message.seen));
				send(socket, seenMessage(yield* state(mac, message, good)));

				return;
			}

			case "removed": {
				const target = targetOf(message);

				if (
					target === undefined ||
					message.out.some(({ name }) => !isName(name)) ||
					!(yield* removedIsGood(key, message, target))
				) {
					close(socket, CLOSE.unreadable, UNREADABLE);

					return;
				}

				const answer = yield* answered(mac, message, target);

				// It says it was asked for something else. A Mac repeats what it was sent, so this is none of ours.
				if (answer === undefined) {
					close(socket, CLOSE.unreadable, UNREADABLE);

					return;
				}

				const { before, again, isBehind } = answer;
				send(socket, seenMessage(before));

				if (isBehind) {
					yield* cutOff(mac);
				}

				if (again !== undefined) {
					send(socket, JSON.stringify(again));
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
