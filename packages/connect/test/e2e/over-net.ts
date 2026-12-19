/** A service at a real address, as the test devices reach it from Node, each call over a real socket. */
import { Schema } from "effect";
import { API_PATH } from "../../src/contract/index.ts";
import type { Registration } from "../../src/contract/index.ts";
import {
	Devices,
	OtherMacs,
	Problem,
	Registered,
	WindowOpened,
} from "../../src/contract/schema.ts";
import { madeId } from "../devices/between.ts";
import type { Device } from "../devices/device.ts";
import type { Called, Heard, Line, Service } from "../devices/lines.ts";
import { signCall } from "../devices/request.ts";
import type { Signing } from "../devices/request.ts";

const lineOver = (socket: WebSocket): Line => {
	const came: Array<Heard> = [];
	let taker: ((heard: Heard) => void) | undefined;

	const hear = (heard: Heard) => {
		if (taker === undefined) {
			came.push(heard);
		} else {
			const take = taker;
			taker = undefined;
			take(heard);
		}
	};

	socket.addEventListener("message", ({ data }) => {
		hear({ said: String(data) });
	});
	socket.addEventListener("close", ({ code, reason }) => {
		hear({ closed: code, reason });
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
 * Opens a WebSocket with `headers`. Node says of a refusal only that the connection failed, so to the
 * device it is as if nothing had come back.
 */
const opened = async (url: string, headers: Readonly<Record<string, string>>): Promise<Called> => {
	const socket = new WebSocket(url.replace(/^http/, "ws"), { headers });
	const line = lineOver(socket);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	socket.addEventListener("open", () => {
		resolve(true);
	});
	socket.addEventListener("error", () => {
		resolve(false);
	});

	return (await promise) ? { line } : { silent: true };
};

/** What an answer says, held to the contract. */
const read = async <S extends Schema.Top & { readonly DecodingServices: never }>(
	of: S,
	response: Response,
): Promise<S["Type"]> => Schema.decodeUnknownPromise(of)(await response.json());

const refusedBy = async (response: Response): Promise<Called> => {
	const { code, now } = await read(Problem, response);

	return { status: response.status, code, now };
};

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

	const devices = async () => read(Devices, await ask("GET", "/devices"));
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
			read(WindowOpened, await ask("POST", "/windows", { holder: holder.id })),
		joinWindow: async (window, seat) => {
			const url = `${origin}${API_PATH}/windows/${window}/live`;

			return opened(url, {
				...(await caller.headersFor("GET", url)),
				...(seat !== undefined && { "Loopback-Connect-Seat-Token": seat }),
			});
		},
		remove: async (device) => {
			await ask("POST", "/removals", { ask: madeId(), device });
		},
		devices: async () => (await devices()).devices,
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
