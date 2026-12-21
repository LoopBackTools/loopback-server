import { log } from "@loopbacktools/server/log";
import { Context, Option, Schema } from "effect";
import type { ToMac } from "../contract/index.ts";
import { MINUTE, SAID_A_MINUTE } from "../domain/limits.ts";
import { CONNECT, EVENTS } from "../log/index.ts";
import { Called } from "./calls.ts";

/** The store's writer, for what its sockets log outside Effect. */
const write = log(CONNECT);

/**
 * The store's open WebSockets, which the platform keeps while the store sleeps. Each carries a tag
 * saying whose it is: a Mac's one connection, or one side of a pairing window.
 */
export interface OpenSockets {
	/** Takes a new socket under `tag`, opened by a Mac's call or another's, and answers the caller's end. */
	readonly accept: (
		tag: string,
		called?: Called,
	) => { readonly client: WebSocket; readonly ours: WebSocket };
	/** The open sockets under `tag`. */
	readonly under: (tag: string) => ReadonlyArray<WebSocket>;
	/** Every open socket. */
	readonly open: () => ReadonlyArray<WebSocket>;
	/** When a Mac was last heard from: `stored`, or its last `ping`, which wakes nothing. */
	readonly heard: (mac: string, stored: number | null) => number | null;
	/**
	 * Counts one message on the connection under `tag`, and answers whether it is past what may be said
	 * in a minute. It is counted in memory, as a write for each is what the limit is there to save: a
	 * store that stopped has lost the count, and one whose Mac never stops talking never stops.
	 */
	readonly isTooMuch: (tag: string, now: number) => boolean;
	/** Sends a Mac messages, in order. One that isn't connected misses them. */
	readonly tell: (mac: string, ...messages: ReadonlyArray<ToMac>) => void;
}

export class Sockets extends Context.Service<Sockets, OpenSockets>()("loopback/connect/Sockets") {}

/** A Mac's own tag. */
export const macTag = (mac: string): string => `mac:${mac}`;

/**
 * What a socket carries, from its opening to its last event: whose it is, the call that opened a Mac's, how
 * much was said on a window's, and whether it was closed here. Its tags say whose it is too, but only while it
 * is open: where both ends close at once, the platform has let them go before it says that it closed.
 */
const Carried = Schema.Struct({
	tag: Schema.String,
	called: Schema.optional(Called),
	said: Schema.optional(Schema.Number),
	closedHere: Schema.optional(Schema.Literal(true)),
});

const readCarried = Schema.decodeUnknownOption(Carried);

/** What a socket of the store's carries, or nothing where other code wrote it, in a form we can't read. */
export const carriedBy = (socket: WebSocket): typeof Carried.Type | undefined =>
	Option.getOrUndefined(readCarried(socket.deserializeAttachment()));

/** Has a socket carry something more, or something else. One that can't be read carries what it did. */
const carry = (socket: WebSocket, more: Partial<typeof Carried.Type>): void => {
	const carried = carriedBy(socket);

	if (carried !== undefined) {
		socket.serializeAttachment({ ...carried, ...more });
	}
};

/** Counts one message more on a window's socket, and answers how many that makes. */
export const countSaid = (socket: WebSocket): number => {
	const said = (carriedBy(socket)?.said ?? 0) + 1;
	carry(socket, { said });

	return said;
};

/**
 * Whether a socket was closed here. What comes on it after that is too late to count. One that the other
 * end closed is another matter: what it said first still counts, and may be heard only as it closes.
 */
export const isClosedHere = (socket: WebSocket): boolean => carriedBy(socket)?.closedHere === true;

/**
 * Whether a Mac's open connection was opened by a newer call than this one: one signed later, or, where
 * both were signed in the same second, taken later. When a call is taken isn't enough, as somebody on the
 * Mac's network can hold one back.
 */
export const isNewer = (socket: WebSocket, { signed, taken }: Called): boolean => {
	const called = carriedBy(socket)?.called;

	return (
		called !== undefined &&
		(called.signed > signed || (called.signed === signed && called.taken > taken))
	);
};

/**
 * Closes a socket. One closing or closed already is left as it is, as `close` leaves it, and marked
 * closed here all the same.
 */
export const close = (socket: WebSocket, code: number, reason: string): void => {
	carry(socket, { closedHere: true });
	socket.close(code, reason);
};

/** Closes a socket that we can't go on with. Nothing is lost: whoever it is of connects again. */
export const giveUp = (socket: WebSocket): void => {
	close(socket, 1011, "Something went wrong here. Connect again.");
};

/**
 * The close code a socket that refused a message while open is closed with: Message Too Big, as the
 * platform refuses a message larger than it takes.
 */
const SEND_REFUSED = 1009;

/**
 * Sends on a socket. One no longer open misses it: nobody is there to hear it. One still open that
 * refuses it, as the platform refuses a message too large to take, would stay open having missed it:
 * the refusal is logged, and the socket closed with `SEND_REFUSED`, so whoever it is of connects again.
 */
export const send = (socket: WebSocket, text: string): void => {
	if (socket.readyState !== WebSocket.OPEN) {
		return;
	}

	try {
		socket.send(text);
	} catch (error) {
		write.error(EVENTS.frameRefused, "A socket refused a message, so it's closed", {}, error);
		close(socket, SEND_REFUSED, "A message couldn't be sent.");
	}
};

export const socketsOf = (ctx: DurableObjectState): OpenSockets => {
	// One that can't be read is closed as it is found, and is nobody's from then on.
	const open = (tag?: string) =>
		ctx.getWebSockets(tag).filter((socket) => {
			if (socket.readyState !== WebSocket.OPEN) {
				return false;
			}

			if (carriedBy(socket) === undefined) {
				giveUp(socket);

				return false;
			}

			return true;
		});

	const under = (tag: string) => open(tag);
	const said = new Map<string, { readonly since: number; readonly times: number }>();

	return {
		accept: (tag, called) => {
			const { 0: client, 1: ours } = new WebSocketPair();
			ctx.acceptWebSocket(ours, [tag]);
			ours.serializeAttachment({ tag, called } satisfies typeof Carried.Type);
			said.delete(tag);

			return { client, ours };
		},
		under,
		open: () => open(),
		heard: (mac, stored) => {
			const pings = under(macTag(mac)).flatMap(
				(socket) => ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? [],
			);

			return pings.length === 0 ? stored : Math.max(...pings, stored ?? 0);
		},
		isTooMuch: (tag, now) => {
			const before = said.get(tag);
			const isNew = before === undefined || now - before.since >= MINUTE;
			const { since, times } = isNew ? { since: now, times: 0 } : before;
			said.set(tag, { since, times: times + 1 });

			return times >= SAID_A_MINUTE;
		},
		tell: (mac, ...messages) => {
			for (const socket of under(macTag(mac))) {
				for (const message of messages) {
					send(socket, JSON.stringify(message));
				}
			}
		},
	};
};
