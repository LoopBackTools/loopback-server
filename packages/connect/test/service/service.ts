// How the tests call Connect: as a person, as a Mac with its signature, and over its two WebSockets.
// Every call goes to the Worker's own `fetch`.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import type { Schema } from "effect";
import { vi } from "vitest";
import { API_PATH } from "../../src/contract/index.ts";
import type {
	Devices,
	Problem,
	Registration,
	RemovalAnswer,
	Removals,
	Seen,
	ToMac,
	WindowOpened,
} from "../../src/contract/index.ts";
import { endSignIn, eraseFrom, liftStop, stopAccount } from "../../src/store/index.ts";
import { madeId } from "../devices/between.ts";
import { expectedFrom } from "../devices/lines.ts";
import { machineOf, newDevice, registrationOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { b64u, fields, fromB64u, randomBytes } from "../devices/keys.ts";
import { signCall } from "../devices/request.ts";
import type { Signing } from "../devices/request.ts";
import type { Removing } from "../devices/signed.ts";
import { askedAt, timeOf } from "./clock.ts";
import { alarmBegins, isDone } from "./worker.ts";
import { passFor } from "./passes.ts";

export const ORIGIN = "https://connect.test";

/** Sends a request to Connect. */
export const send = async (path: string, init: RequestInit = {}) =>
	exports.default.fetch(new Request(`${ORIGIN}${API_PATH}${path}`, init));

/** What a test sends, right or wrong: anything JSON writes. */
export type Sent =
	| Schema.Json
	| Registration
	| { readonly [name: string]: Schema.Json | Seen | undefined };

let people = 0;

let sayings = 0;

/** How long a token is good for, in seconds, as hosted's are. */
const TOKENS_LAST = 300;

/** When a stop, or its lifting, was said: each after the last. */
const nextSaying = (): number => (sayings += 1);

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
		devices: async (): Promise<Devices> =>
			expectedFrom(await ask("GET", "/devices"), "GET", "/devices").json(),
		/** Registers a device, by one of this person's sign-ins if it matters which. */
		register: async (device: Device, signIn: string | false = false) =>
			ask("POST", "/devices", await registrationOf(device, stub().id.toString()), signIn),
		remove: async (body: Readonly<Record<string, string | undefined>>): Promise<Removals> =>
			expectedFrom(
				await ask("POST", "/removals", { ask: madeId(), ...body }),
				"POST",
				"/removals",
			).json(),
		openWindow: async (holder: Device): Promise<WindowOpened> =>
			expectedFrom(await ask("POST", "/windows", { holder: holder.id }), "POST", "/windows").json(),
		/** One window's WebSocket, or the refusal in its place, by one of their sign-ins if it matters which. */
		join: async (window: string, seat?: string, signIn?: string) =>
			send(`/windows/${window}/live`, {
				headers: {
					Authorization: `Bearer ${name}${signIn === undefined ? "" : `.${signIn}`}`,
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
		erase: async (goodForSeconds = TOKENS_LAST) =>
			Effect.runPromise(eraseFrom(exports.ConnectStore, name, { goodForSeconds }, {})),
		/** One of their sign-ins was ended. */
		endSignIn: async (signIn: string, goodForSeconds = TOKENS_LAST) =>
			Effect.runPromise(endSignIn(exports.ConnectStore, name, { signIn, goodForSeconds }, {})),
		/** We stopped their account, by their store's name. */
		stop: async (saidAt = nextSaying()) =>
			Effect.runPromise(
				stopAccount(exports.ConnectStore, { store: stub().id.toString(), saidAt }, {}),
			),
		/** We lifted that. */
		lift: async (saidAt = nextSaying()) =>
			Effect.runPromise(
				liftStop(exports.ConnectStore, { store: stub().id.toString(), saidAt }, {}),
			),
		/** Runs the store's alarm now, if one is set, or lets the runtime that took it, and waits for all it started. */
		alarm: async () => {
			const hasRun = await runDurableObjectAlarm(stub());

			await runInDurableObject(stub(), async (_store, { id, storage }) => {
				const store = id.toString();

				// One that is due is the runtime's to run, whether it took it already or it was set again since.
				if (((await storage.getAlarm()) ?? 0) <= Date.now()) {
					await alarmBegins(store);
				}

				await isDone(store);
			});

			return hasRun;
		},
		/** Breaks the store's tables, so that each call it takes from now on dies there. */
		breakStore: async () =>
			runInDurableObject(stub(), (_store, { storage }) => {
				storage.sql.exec("DROP TABLE person");

				return { storage: "broken" };
			}),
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

/** What a Mac answered one removal with, as the service gives it to an app. */
export const answerTo = async (who: Person, order: string | undefined): Promise<RemovalAnswer> => {
	const response = await who.ask("GET", `/removals/${order ?? ""}`);

	if (response.status !== 200) {
		throw new Error(`It has no answer: ${await response.text()}`);
	}

	return response.json();
};

/** The rows of each table of a person's store that has any, but for its record of migrations. */
export const rowsOf = async (person: Pick<Person, "everything">) =>
	Object.fromEntries(
		(await person.everything())
			.filter((of) => of.rows.length > 0 && of.table !== "effect_sql_migrations")
			.map((of) => [of.table, of.rows]),
	);

/** What is in a person's storage, its alarm included. */
export const left = async ({ stub }: Pick<Person, "stub">) =>
	runInDurableObject(stub(), async (_store, { storage }) => ({
		tables: storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.toArray()
			.map(({ name }) => name)
			.filter((name) => !name.startsWith("_cf_")),
		alarm: await storage.getAlarm(),
	}));

/** What is left in a store that was never made: nothing at all. */
export const NOTHING = { tables: [], alarm: null };

/** The code a response refuses with, which its headers must say as its body does. */
export const refusal = async (response: Response): Promise<string> => {
	const body: Problem = await response.json();
	const said = response.headers.get("Loopback-Connect-Refusal");

	if (said !== body.code) {
		throw new Error(`The body refuses with ${body.code}, and the headers with ${String(said)}.`);
	}

	return `${response.status} ${body.code}`;
};

interface SignedCall extends Omit<Signing, "pass"> {
	readonly upgrade?: boolean;

	/** The pass it carries, or `false` for none. Left out, it is the one this key has in that store. */
	readonly pass?: string | false;
}

/** A request signed as a Mac signs one, with its pass. */
export const signed = async (
	device: Parameters<typeof signCall>[1],
	path: string,
	{ upgrade = false, pass, ...signing }: SignedCall = {},
): Promise<Request> => {
	const [, , store = ""] = path.split("/");

	const { url, headers } = await signCall(ORIGIN, device, path, {
		at: askedAt(store),
		...signing,
		pass: pass === false ? undefined : (pass ?? (await passFor(store, device))),
	});

	const { method, body } = signing;

	return new Request(url, {
		...(method !== undefined && { method }),
		...(body !== undefined && { body }),
		headers: { ...headers, ...(upgrade && { Upgrade: "websocket" }) },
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

/** An id that no device was ever registered by: one only a Mac's own list could name. */
export const stranger = () => b64u(randomBytes(32));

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
		{ order, ask, device: asked }: Removing,
		out: ReadonlyArray<{ readonly id: string; readonly name: string }>,
		at: Seen,
		by = key,
	) =>
		by.sign(
			fields(
				"loopback-connect/removed/1",
				order,
				ask,
				asked,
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

/**
 * Does `act` while the statement a person's store runs `at`th from now fails, and answers that statement,
 * or nothing where fewer were run. No other store may be asked anything meanwhile.
 */
export const failingAt = async (
	{ stub }: Pick<Person, "stub">,
	at: number,
	act: () => Promise<void>,
): Promise<string | undefined> => {
	const spy = await runInDurableObject(stub(), (_store, { storage }) => {
		// Every store's SQL is of the one class, which is all there is to take hold of here.
		// oxlint-disable-next-line typescript/no-unsafe-assignment -- the platform's types leave a prototype as any
		const kind: SqlStorage = Object.getPrototypeOf(storage.sql);
		// oxlint-disable-next-line typescript/unbound-method -- it is only ever called on the SQL it was asked of
		const { exec } = kind;
		const all = vi.spyOn(kind, "exec");

		return {
			all: all.mockImplementation(function asked(this: SqlStorage, sql, ...values) {
				if (all.mock.calls.length === at) {
					throw new Error("The statement failed.");
				}

				// oxlint-disable-next-line typescript/no-unsafe-argument -- the platform takes a statement's values as any
				return exec.call(this, sql, ...values);
			}),
		};
	});

	try {
		await act();

		return spy.all.mock.calls[at - 1]?.[0].trim().replaceAll(/\s+/g, " ");
	} finally {
		spy.all.mockRestore();
	}
};

/** Answers a promise that is done once a person's store has dealt with the next message a Mac sends it. */
export const nextDealtWith = async ({
	stub,
}: Pick<Person, "stub">): Promise<{ readonly dealtWith: Promise<void> }> =>
	runInDurableObject(stub(), (store) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const deal = store.webSocketMessage.bind(store);

		store.webSocketMessage = async (...message) => {
			try {
				await deal(...message);
			} finally {
				resolve();
			}
		};

		return { dealtWith: promise };
	});

/** Waits until `check` holds, ten seconds at most, for what a test has no answer to wait on. */
export const until = async (check: () => Promise<boolean>): Promise<void> => {
	for (let tries = 0; tries < 500; tries += 1) {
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
