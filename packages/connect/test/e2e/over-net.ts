/** A service at a real address, as the test devices reach it from Node, each call over a real socket. */
import { Schema } from "effect";
import { WebSocket } from "ws";
import { API_PATH } from "../../src/contract/index.ts";
import type { Registration } from "../../src/contract/index.ts";
import { Devices, OtherMacs, Registered, WindowOpened } from "../../src/contract/schema.ts";
import { madeId } from "../devices/between.ts";
import type { Device } from "../devices/device.ts";
import { expectedFrom, refusedWith } from "../devices/lines.ts";
import type { Called, Heard, Line, Service } from "../devices/lines.ts";
import { signCall } from "../devices/request.ts";
import type { Signing } from "../devices/request.ts";

/**
 * A device's end of a real socket, held to `Line`: once it is closed, whatever had come by then, and then
 * the close, each time it is asked again.
 */
const lineOver = (socket: WebSocket): Line => {
	const came: Array<Heard> = [];
	let taker: ((heard: Heard) => void) | undefined;
	let closed: Heard | undefined;

	const hear = (heard: Heard) => {
		if (taker === undefined) {
			came.push(heard);
		} else {
			const take = taker;
			taker = undefined;
			take(heard);
		}
	};

	// Text comes as its bytes, in one Buffer, which is how `ws` gives a message unless asked otherwise.
	socket.on("message", (data, isBinary) => {
		hear(isBinary || !Buffer.isBuffer(data) ? { binary: true } : { said: data.toString() });
	});
	socket.on("close", (code, reason) => {
		closed = { closed: code, reason: reason.toString() };
		hear(closed);
	});

	return {
		say: (text) => {
			socket.send(text);
		},
		next: async () => {
			const first = came.shift();

			if (first !== undefined) {
				return first;
			}

			if (closed !== undefined) {
				return closed;
			}

			const { promise, resolve } = Promise.withResolvers<Heard>();
			taker = resolve;

			return promise;
		},
		close: (code = 1000) => {
			socket.close(code);
		},
	};
};

/**
 * Opens a WebSocket with `headers`: the line, or the refusal that came in its place, or nothing where no
 * answer came at all. By `ws`, as a daemon's client has to tell the last two apart and the WebSocket API
 * says the same of both (WHATWG WebSockets, "fail the WebSocket connection").
 */
export const opened = async (
	url: string,
	headers: Readonly<Record<string, string>>,
): Promise<Called> => {
	const socket = new WebSocket(url.replace(/^http/, "ws"), { headers });
	const line = lineOver(socket);
	const { promise, resolve } = Promise.withResolvers<Called>();

	socket.on("open", () => {
		resolve({ line });
	});
	socket.on("unexpected-response", (request, response) => {
		const { statusCode = 0, headers: answered } = response;

		resolve(
			refusedWith(statusCode, (name) => {
				const said = answered[name.toLowerCase()];

				return Array.isArray(said) ? said.join(", ") : said;
			}),
		);
		request.destroy();
	});
	// Also what `ws` says once a refused call is let go, when its answer has been given already.
	socket.on("error", () => {
		resolve({ silent: true });
	});

	return promise;
};

/** What an answer says, held to the contract. */
const read = async <S extends Schema.Top & { readonly DecodingServices: never }>(
	of: S,
	response: Response,
): Promise<S["Type"]> => Schema.decodeUnknownPromise(of)(await response.json());

const refusedBy = (response: Response): Called =>
	refusedWith(response.status, (name) => response.headers.get(name) ?? undefined);

/** How one device of the person's calls the service: its credential, and the proof beside it if any. */
export interface Caller {
	readonly headersFor: (method: string, url: string) => Promise<Readonly<Record<string, string>>>;
}

/** A caller by a bearer credential of the person's own, as self-hosted Loopback's gate takes one. */
export const bearer = (token: string): Caller => ({
	headersFor: async () => ({ Authorization: `Bearer ${token}` }),
});

/** The service at `origin`, as one of the person's devices calls it. */
export const overNet = async (origin: string, caller: Caller) => {
	const ask = async (method: string, path: string, body?: Schema.Json | Registration) => {
		const url = `${origin}${API_PATH}${path}`;

		return fetch(url, {
			method,
			headers: { ...(await caller.headersFor(method, url)), "Content-Type": "application/json" },
			...(body !== undefined && { body: JSON.stringify(body) }),
		});
	};

	const devices = async () =>
		read(Devices, expectedFrom(await ask("GET", "/devices"), "GET", "/devices"));

	const { store } = await devices();

	const service: Service = {
		address: origin,
		store,
		register: async (registration) => {
			const response = await ask("POST", "/devices", registration);

			if (!response.ok) {
				return refusedBy(response);
			}

			const { pass } = await read(Registered, response);

			return { done: true, pass };
		},
		live: async (mac, at, nonce, pass) => {
			const path = `/stores/${store}/live`;
			const { url, headers } = await signCall(origin, mac, path, { at, nonce, pass });

			return opened(url, headers);
		},
		macs: async (mac, at, pass) => {
			const { url, headers } = await signCall(origin, mac, `/stores/${store}/macs`, { at, pass });
			const response = await fetch(url, { headers });

			if (!response.ok) {
				return refusedBy(response);
			}

			const { macs } = await read(OtherMacs, response);

			return { macs: macs.map(({ id, registeredAt }) => ({ id, registeredAt })) };
		},
		openWindow: async (holder) =>
			read(
				WindowOpened,
				expectedFrom(await ask("POST", "/windows", { holder: holder.id }), "POST", "/windows"),
			),
		joinWindow: async (window, seat) => {
			const url = `${origin}${API_PATH}/windows/${window}/live`;

			return opened(url, {
				...(await caller.headersFor("GET", url)),
				...(seat !== undefined && { "Loopback-Connect-Seat-Token": seat }),
			});
		},
		remove: async (device) => {
			expectedFrom(await ask("POST", "/removals", { ask: madeId(), device }), "POST", "/removals");
		},
		// Nothing where it gave no good answer, as the Service says.
		devices: async () => {
			const response = await ask("GET", "/devices");

			return response.ok ? (await read(Devices, response)).devices : undefined;
		},
	};

	return {
		service,
		devices,
		/** One of a Mac's own signed calls. */
		byMac: async (mac: Device, pass: string, method: string, path: string, body?: Schema.Json) => {
			const signing: Signing = {
				method,
				pass,
				...(body !== undefined && { body: JSON.stringify(body) }),
			};

			const { url, headers } = await signCall(origin, mac, `/stores/${store}${path}`, signing);

			return fetch(url, {
				method,
				headers,
				...(signing.body !== undefined && { body: signing.body }),
			});
		},
	};
};
