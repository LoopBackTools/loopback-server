import type { ServerFrame } from "@loopbacktools/contract/room";
import type { ServerEvent } from "@loopbacktools/contract/schema";
import { Predicate } from "effect";
import type { Schema } from "effect";

/** A WebSocket the test drives by hand. */
export class FakeSocket extends EventTarget {
	static readonly OPEN = 1;
	static readonly opened: Array<FakeSocket> = [];
	readonly url: string;
	readonly protocols: Array<string>;
	readyState: WebSocket["readyState"] = FakeSocket.OPEN;
	readonly sent: Array<string> = [];
	closed = false;
	/** Whether it answers a keep-alive ping, as the platform does for a store. One that died doesn't. */
	answers = true;

	constructor(url: string, protocols: Array<string>) {
		super();
		this.url = url;
		this.protocols = protocols;
		FakeSocket.opened.push(this);
	}

	send(data: string) {
		this.sent.push(data);

		if (data === "ping" && this.answers) {
			queueMicrotask(() => {
				this.pong();
			});
		}
	}

	/** The answer to a keep-alive ping. */
	pong() {
		this.dispatchEvent(new MessageEvent("message", { data: "pong" }));
	}

	close() {
		this.closed = true;
	}

	receive(frame: ServerEvent | ServerFrame | Schema.JsonObject) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}

	drop() {
		this.readyState = 3;
		this.dispatchEvent(new Event("close"));
	}

	/** Closed by the server, with `code` and `reason`, as a room or a store closes a socket. */
	closeWith(code: number, reason = "") {
		this.readyState = 3;
		this.dispatchEvent(new Closed(code, reason));
	}
}

/** A socket's close with its code, as a `CloseEvent` says it: Node 22 has no `CloseEvent`. */
class Closed extends Event {
	readonly code: number;
	readonly reason: string;

	constructor(code: number, reason: string) {
		super("close");
		this.code = code;
		this.reason = reason;
	}
}

/** The first socket opened for `feed`, by the ticket it offers (`ticketing`'s). */
export const feedSocket = (feed: "own" | "workspace") =>
	FakeSocket.opened.find((socket) => socket.protocols[1]?.startsWith(`loopback.ticket.${feed}.`));

/** A stand-in for the platform's `WebSocket`: a class whose sockets have some of a WebSocket's members. */
export type SocketClass = new (url: string, protocols: Array<string>) => Partial<WebSocket>;

/** The fake, as a stand-in. */
const standIn: SocketClass = FakeSocket;

/**
 * The fake as the client's `WebSocket` option takes it.
 *
 * SAFETY: the client opens a socket with a URL and its protocols, listens on it, and sends, closes
 * and reads the state of it, which the fake's sockets do.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake has the members of a WebSocket the client uses; giving it every member would answer, with what the fake made up, a call the client makes by mistake, which throws today
export const fakeSockets = standIn as typeof globalThis.WebSocket;

/**
 * A `fetch` answering `"<METHOD> <path>"` from `responses`, and 404 otherwise, with every call it
 * was given.
 */
export const recording = (
	responses: Record<string, (url: URL) => Response | Promise<Response>>,
) => {
	const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

	const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		// oxlint-disable-next-line @nkzw/no-instanceof -- fetch's input is a string, a URL or a Request, told apart by their classes
		const url = Predicate.isString(input) ? input : input instanceof URL ? input.href : input.url;
		calls.push({ url, init });
		const parsed = new URL(url);
		const respond = responses[`${init?.method ?? "GET"} ${parsed.pathname}`];

		return respond === undefined ? new Response("{}", { status: 404 }) : respond(parsed);
	};

	return { calls, fetch };
};

/** A server's event ticket for the feed a ticket request names: `<feed>.pass<n>` for the nth. */
export const ticketing = () => {
	let issued = 0;

	return (url: URL) => {
		issued += 1;

		return Response.json(
			{
				ticket: `${url.searchParams.get("feed") ?? "none"}.pass${issued}`,
				expiresAt: "2026-01-01T00:01:00.000Z",
			},
			{ status: 201 },
		);
	};
};

export const until = async (condition: () => boolean) => {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (condition()) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await new Promise((resolve) => {
			setTimeout(resolve, 10);
		});
	}

	throw new Error("condition never held");
};
