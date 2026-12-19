// How the tests call Connect: as a person, as a Mac with its signature, and over its two WebSockets.
// Every call goes to the Worker's own `fetch`.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import type { Schema } from "effect";
import { API_PATH } from "../../src/contract/index.ts";
import type {
	Devices,
	Problem,
	Registration,
	Removals,
	Seen,
	ToMac,
	WindowOpened,
} from "../../src/contract/index.ts";
import { eraseFrom } from "../../src/store/index.ts";
import { machineOf, newDevice, registrationOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { b64u, fields, fromB64u, randomBytes, sha256 } from "../devices/keys.ts";
import { timeOf } from "./clock.ts";

export const ORIGIN = "https://connect.test";

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Sends a request to Connect. */
export const send = async (path: string, init: RequestInit = {}) =>
	exports.default.fetch(new Request(`${ORIGIN}${API_PATH}${path}`, init));

/** What a test sends, right or wrong: anything JSON writes. */
export type Sent =
	| Schema.Json
	| Registration
	| { readonly [name: string]: Schema.Json | Seen | undefined };

let people = 0;

/** A person no other test knows. `as` says how they call: in an app, or on the web. */
export const newPerson = () => {
	people += 1;

	const name = `p${people}-${b64u(randomBytes(6))
		.toLowerCase()
		.replaceAll(/[^a-z0-9]/g, "x")}`;

	const ask = async (method: string, path: string, body?: Sent, web: boolean | string = false) =>
		send(path, {
			method,
			headers: {
				Authorization: `Bearer ${name}${web === false ? "" : `.${web === true ? "web" : web}`}`,
				"Content-Type": "application/json",
			},
			...(body !== undefined && { body: JSON.stringify(body) }),
		});

	const stub = () => exports.ConnectStore.getByName(name);

	return {
		name,
		ask,
		store: stub().id.toString(),
		stub,
		devices: async (): Promise<Devices> => (await ask("GET", "/devices")).json(),
		/** Registers a device, by one of this person's sign-ins if it matters which. */
		register: async (device: Device, signIn: string | false = false) =>
			ask("POST", "/devices", await registrationOf(device, stub().id.toString()), signIn),
		remove: async (body: Sent): Promise<Removals> => (await ask("POST", "/removals", body)).json(),
		openWindow: async (holder: Device): Promise<WindowOpened> =>
			(await ask("POST", "/windows", { holder: holder.id })).json(),
		/** One window's WebSocket, or the refusal in its place. */
		join: async (window: string, seat?: string) =>
			send(`/windows/${window}/live`, {
				headers: {
					Authorization: `Bearer ${name}`,
					Upgrade: "websocket",
					...(seat !== undefined && { "Loopback-Connect-Seat-Token": seat }),
				},
			}),
		/** Registers a new device of this person's. */
		add: async (kind: Device["kind"], called: string) => {
			const device = await newDevice(kind, called);

			const response = await ask(
				"POST",
				"/devices",
				await registrationOf(device, stub().id.toString()),
			);

			if (response.status !== 200) {
				throw new Error(`Couldn't register: ${response.status} ${await response.text()}`);
			}

			return device;
		},
		/** Their account was deleted. */
		erase: async () => Effect.runPromise(eraseFrom(exports.ConnectStore, name, {})),
		/** Runs the store's alarm now, if one is set. */
		alarm: async () => runDurableObjectAlarm(stub()),
		/** Every row of every table of the store, as text. */
		everything: async () =>
			runInDurableObject(stub(), (_store, { storage }) =>
				storage.sql
					.exec<{ name: string }>(
						String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\_%' ESCAPE '\'`,
					)
					.toArray()
					.map(({ name: table }) => ({
						table,
						rows: storage.sql.exec(`SELECT * FROM "${table}"`).toArray(),
					})),
			),
	};
};

export type Person = ReturnType<typeof newPerson>;

/** The code a response refuses with. */
export const refusal = async (response: Response): Promise<string> => {
	const body: Problem = await response.json();

	return `${response.status} ${body.code}`;
};

export interface Signing {
	readonly method?: string;
	readonly body?: string;
	readonly at?: number;
	readonly nonce?: string;
	readonly upgrade?: boolean;
}

/** A request signed as a Mac signs one. */
export const signed = async (
	device: Pick<Device, "machine" | "kind" | "name" | "id" | "person" | "approval">,
	path: string,
	{ method = "GET", body, at, nonce = b64u(randomBytes(16)), upgrade = false }: Signing = {},
): Promise<Request> => {
	const key = machineOf(device);
	const url = `${ORIGIN}${API_PATH}${path}`;
	const created = Math.floor((at ?? Date.now()) / 1000);

	const digest =
		body === undefined
			? undefined
			: `sha-256=:${base64(await sha256(new Uint8Array(new TextEncoder().encode(body))))}:`;

	const parameters =
		`("@method" "@target-uri"${digest === undefined ? "" : ' "content-digest"'});created=${created}` +
		`;nonce="${nonce}";keyid="${key.public}";alg="ecdsa-p256-sha256";tag="loopback-connect-1"`;

	const base = [
		`"@method": ${method}`,
		`"@target-uri": ${url}`,
		...(digest === undefined ? [] : [`"content-digest": ${digest}`]),
		`"@signature-params": ${parameters}`,
	].join("\n");

	const signature = await key.sign(new Uint8Array(new TextEncoder().encode(base)));

	return new Request(url, {
		method,
		...(body !== undefined && { body }),
		headers: {
			"Signature-Input": `connect=${parameters}`,
			Signature: `connect=:${base64(fromB64u(signature))}:`,
			...(digest !== undefined && {
				"Content-Digest": digest,
				"Content-Type": "application/json",
			}),
			...(upgrade && { Upgrade: "websocket" }),
		},
	});
};

export const fetchIt = async (request: Request) => exports.default.fetch(request);

/** One end of a WebSocket, whose messages a test takes in turn. */
export const listen = (response: Response) => {
	const socket = response.webSocket;

	if (socket === null) {
		throw new Error(`Not a socket: ${response.status}`);
	}

	const heard: Array<string> = [];
	const waiting: Array<(message: string) => void> = [];
	const closed = Promise.withResolvers<number>();
	const why = Promise.withResolvers<string>();

	socket.addEventListener("message", ({ data }) => {
		const text = String(data);
		const next = waiting.shift();

		if (next === undefined) {
			heard.push(text);
		} else {
			next(text);
		}
	});
	socket.addEventListener("close", ({ code, reason }) => {
		closed.resolve(code);
		why.resolve(reason);
	});
	socket.accept();

	const next = async (): Promise<string> => {
		const now = heard.shift();

		if (now !== undefined) {
			return now;
		}

		const { promise, resolve } = Promise.withResolvers<string>();
		waiting.push(resolve);

		return promise;
	};

	return {
		socket,
		/** What came and nobody took. */
		heard,
		next,
		/** The code it was closed with, once it is. */
		closed: closed.promise,
		/** The reason it was closed with, once it is. */
		why: why.promise,
	};
};

/** A Mac that keeps its list's number and print, as far as the service can tell. */
export const macOn = (person: Person, device: Device) => {
	const key = machineOf(device);

	/** A `seen` of this Mac's, with any print: the service never sees a list. */
	const seen = async (number: number, print = b64u(randomBytes(32)), by = key): Promise<Seen> => ({
		number,
		print,
		sig: await by.sign(fields("loopback-connect/seen/1", String(number), fromB64u(print))),
	});

	const removed = async (
		order: string,
		out: ReadonlyArray<{ readonly id: string; readonly name: string }>,
		at: Seen,
		by = key,
	) =>
		by.sign(
			fields(
				"loopback-connect/removed/1",
				order,
				...out.flatMap(({ id, name }) => [id, name]),
				String(at.number),
				fromB64u(at.print),
				fromB64u(at.sig),
			),
		);

	const open = async () =>
		fetchIt(await signed(device, `/stores/${person.store}/live`, { upgrade: true }));

	return {
		seen,
		removed,
		open,
		/** One of this Mac's signed calls, under its person's store. */
		call: async (method: string, path: string, body?: Sent) =>
			fetchIt(
				await signed(device, `/stores/${person.store}${path}`, {
					method,
					...(body !== undefined && { body: JSON.stringify(body) }),
				}),
			),
		connect: async () => {
			const line = listen(await open());

			return {
				...line,
				// oxlint-disable-next-line typescript/no-unsafe-return -- what the service sent, read as the contract's: a test compares it whole
				take: async (): Promise<ToMac> => JSON.parse(await line.next()),
				say: (message: Sent) => {
					line.socket.send(JSON.stringify(message));
				},
			};
		},
	};
};

/** Waits until `check` holds, for what a test has no answer to wait on. */
export const until = async (check: () => Promise<boolean>): Promise<void> => {
	for (let tries = 0; tries < 100; tries += 1) {
		// oxlint-disable-next-line no-await-in-loop -- each try waits for the last
		if (await check()) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- as above
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
	}

	throw new Error("It never came to hold.");
};

export { timeOf };
