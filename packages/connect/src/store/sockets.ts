import { Context } from "effect";
import type { ToMac } from "../contract/index.ts";

/**
 * The store's open WebSockets, which the platform keeps while the store sleeps. Each carries a tag
 * saying whose it is: a Mac's one connection, or one side of a pairing window.
 */
export interface OpenSockets {
	/** Takes a new socket under `tag`, and answers the caller's end of it. */
	readonly accept: (tag: string) => { readonly client: WebSocket; readonly ours: WebSocket };
	/** The open sockets under `tag`. */
	readonly under: (tag: string) => ReadonlyArray<WebSocket>;
	/** Every open socket. */
	readonly open: () => ReadonlyArray<WebSocket>;
	/** The tag of a socket. */
	readonly tagOf: (socket: WebSocket) => string | undefined;
	/** When a Mac was last heard from: `stored`, or its last `ping`, which wakes nothing. */
	readonly heard: (mac: string, stored: number | null) => number | null;
	/** Sends a Mac messages, in order. One that isn't connected misses them. */
	readonly tell: (mac: string, ...messages: ReadonlyArray<ToMac>) => void;
}

export class Sockets extends Context.Service<Sockets, OpenSockets>()("loopback/connect/Sockets") {}

/** A Mac's own tag. */
export const macTag = (mac: string): string => `mac:${mac}`;

/** Closes a socket, which may be closing already. */
export const close = (socket: WebSocket, code: number, reason: string): void => {
	try {
		socket.close(code, reason);
	} catch {
		// Closing already.
	}
};

/** Sends on a socket, which may be closing already: then nobody is there to hear it. */
export const send = (socket: WebSocket, text: string): void => {
	try {
		socket.send(text);
	} catch {
		// Closing already.
	}
};

export const socketsOf = (ctx: DurableObjectState): OpenSockets => {
	const open = (tag?: string) =>
		ctx.getWebSockets(tag).filter(({ readyState }) => readyState === WebSocket.OPEN);

	const under = (tag: string) => open(tag);

	return {
		accept: (tag) => {
			const { 0: client, 1: ours } = new WebSocketPair();
			ctx.acceptWebSocket(ours, [tag]);

			return { client, ours };
		},
		under,
		open: () => open(),
		tagOf: (socket) => ctx.getTags(socket)[0],
		heard: (mac, stored) => {
			const pings = under(macTag(mac)).flatMap(
				(socket) => ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? [],
			);

			return pings.length === 0 ? stored : Math.max(...pings, stored ?? 0);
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
