/** How the test devices reach a service, whichever one it is, and the time they go by. */
import type { Registration } from "../../src/contract/index.ts";
import type { Device as AnyListed } from "../../src/contract/schema.ts";
import type { Device } from "./device.ts";

/** A device as a reader takes it, whatever a later revision added to it. */
export type Listed = typeof AnyListed.Type;

/** What came on a WebSocket: a message, something in a binary frame, or the code it was closed with, and the reason if it gave one. */
export type Heard =
	| { readonly said: string }
	| { readonly binary: true }
	| { readonly closed: number; readonly reason?: string };

/** A device's end of a WebSocket. */
export interface Line {
	readonly say: (text: string) => void;

	/** What came next. Once it is closed, that is first whatever had come by then, and then the close. */
	readonly next: () => Promise<Heard>;
	readonly close: (code?: number) => void;
}

/** What a call to the service came to: a line, a refusal, or nothing at all. */
export type Called =
	| { readonly line: Line }
	| { readonly status: number; readonly code: string; readonly now?: string | undefined }
	| { readonly silent: true };

/**
 * A refusal, from its status and headers and never the body, which a client that opens a WebSocket may
 * not be given. What stands in front of the service refuses with neither header.
 */
export const refusedWith = (
	status: number,
	header: (name: string) => string | undefined,
): Extract<Called, { readonly status: number }> => {
	const refusal = header("Loopback-Connect-Refusal");

	return {
		status,
		// One that is there and says nothing is still the service's own.
		code: refusal === "" ? "unreadable" : (refusal ?? ""),
		now: header("Loopback-Connect-Now"),
	};
};

/**
 * `response`, where it is an answer the test expected: a refusal fails there, by its method, path,
 * status and code, and its body is never read as what the test expected instead.
 */
export const expectedFrom = (response: Response, method: string, path: string): Response => {
	if (response.ok) {
		return response;
	}

	const { code } = refusedWith(response.status, (name) => response.headers.get(name) ?? undefined);

	throw new Error(
		`${method} ${path} was refused: ${String(response.status)} ${code === "" ? "with no code of the service's" : code}`,
	);
};

/** The service took a registration, and gave a Mac its pass. */
export interface Registered {
	readonly done: true;
	readonly pass?: string | undefined;
}

/** The other Macs the service says the person has, and when each was registered. */
export interface OtherMacs {
	readonly macs: ReadonlyArray<Pick<Listed, "id" | "registeredAt">>;
}

/** The service, as far as a device calls it. */
export interface Service {
	/** Where it is: its scheme and lowercase host, with nothing after it. */
	readonly address: string;

	/** The address of the person's store, which a device signs when it registers. */
	readonly store: string;
	readonly register: (registration: Registration) => Promise<Called | Registered>;

	/** A Mac's one connection, signed at the time `at`, with a `nonce` used for that call alone. */
	readonly live: (mac: Device, at: number, nonce: string, pass: string) => Promise<Called>;
	readonly openWindow: (holder: Device) => Promise<{ readonly id: string; readonly seat: string }>;
	readonly joinWindow: (window: string, seat?: string) => Promise<Called>;

	/** Removes a device of the person's, as any of their apps can. */
	readonly remove: (device: string) => Promise<void>;

	/** `GET /macs`: the person's other Macs, for a call signed as `live` is. */
	readonly macs: (mac: Device, at: number, pass: string) => Promise<Called | OtherMacs>;

	/** `GET /devices`: the devices, or nothing when it gave no good answer. */
	readonly devices: () => Promise<ReadonlyArray<Listed> | undefined>;
}

/**
 * A Mac's clocks, in a test's hands: they move only when it says so. One stands still while the Mac
 * sleeps, and the other doesn't.
 */
export class Time {
	#awake = 0;
	#asleep = 0;
	#wrong = 0;

	/** Anything from 0 up to 1, for what the Mac varies a little. */
	chance: () => number = Math.random;
	#waiting: Array<{ readonly at: number; readonly go: () => void }> = [];

	/** Milliseconds the Mac has been awake. */
	awake(): number {
		return this.#awake;
	}

	/** Milliseconds that have passed, asleep or not. */
	always(): number {
		return this.#awake + this.#asleep;
	}

	/** The date on the Mac's own clock, which may be wrong. */
	date(): number {
		return Date.now() + this.always() + this.#wrong;
	}

	/** Sets the Mac's date off by `millis`. */
	setWrong(millis: number): void {
		this.#wrong = millis;
	}

	async wait(millis: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#waiting.push({ at: this.#awake + millis, go: resolve });

		return promise;
	}

	/** Whether something waits that is due within `millis`. */
	isDue(millis: number): boolean {
		return this.#waiting.some(({ at }) => at <= this.#awake + millis);
	}

	/** Moves the clocks on, waking in turn whatever waits. */
	pass(millis: number): void {
		const until = this.#awake + millis;
		const due = this.#waiting.filter(({ at }) => at <= until).toSorted((a, b) => a.at - b.at);
		this.#waiting = this.#waiting.filter(({ at }) => at > until);
		this.#awake = until;

		for (const { go } of due) {
			go();
		}
	}

	/** The Mac sleeps, and wakes. Nothing that waits on it is woken, as it isn't told. */
	sleep(millis: number): void {
		this.#asleep += millis;
	}
}

/**
 * Both ends of a line, for a service in a test's hands. `give` puts something on the device's end, and
 * is done once the device has dealt with it and listens again, or has closed.
 */
export class Wire {
	/** Whether each `ping` is answered. How many came is in `pings`, and never in `said`. */
	answersPings = true;
	pings = 0;

	/** What the device said, oldest first. */
	readonly said: Array<string> = [];
	readonly #coming: Array<{ readonly heard: Heard; readonly dealt: () => void }> = [];
	#taker: ((heard: Heard) => void) | undefined;
	#dealing: (() => void) | undefined;
	#onSaid: ((text: string) => void) | undefined;
	readonly #closed = Promise.withResolvers<number>();
	#over = false;

	/** Whether the device closed it. */
	#isClosed = false;

	/** The code the device closed with, once it has. */
	readonly closed: Promise<number> = this.#closed.promise;

	/** The device's end. */
	readonly end: Line = {
		say: (text) => {
			if (text === "ping") {
				this.pings += 1;

				if (this.answersPings) {
					void this.give({ said: "pong" });
				}
			} else if (!this.#over) {
				this.said.push(text);
				this.#onSaid?.(text);
			}
		},
		next: async () => {
			this.#dealing?.();
			this.#dealing = undefined;
			const first = this.#coming.shift();

			if (first !== undefined) {
				this.#dealing = first.dealt;

				return first.heard;
			}

			if (this.#isClosed) {
				return { closed: 1000 };
			}

			const { promise, resolve } = Promise.withResolvers<Heard>();
			this.#taker = resolve;

			return promise;
		},
		close: (code = 1000) => {
			this.#finish();
			this.#closed.resolve(code);
		},
	};

	/** Hands over what the device says from now on as it says it. */
	onSaid(take: (text: string) => void): void {
		this.#onSaid = take;
	}

	async give(heard: Heard): Promise<void> {
		if (this.#over) {
			return undefined;
		}

		const { promise, resolve } = Promise.withResolvers<void>();

		if ("closed" in heard) {
			this.#over = true;
		}

		if (this.#taker === undefined) {
			this.#coming.push({ heard, dealt: resolve });
		} else {
			const taker = this.#taker;
			this.#taker = undefined;
			this.#dealing = resolve;
			taker(heard);
		}

		return promise;
	}

	/** Done once the device has dealt with all it was given, and listens again. */
	async quiet(): Promise<void> {
		while (!this.#over && (this.#taker === undefined || this.#coming.length > 0)) {
			// oxlint-disable-next-line no-await-in-loop -- looks again after whatever else is ready to run
			await new Promise((resolve) => {
				setTimeout(resolve, 0);
			});
		}
	}

	/** Whether the line is closed, from either end. */
	get over(): boolean {
		return this.#over;
	}

	#finish(): void {
		this.#over = true;
		this.#isClosed = true;
		this.#dealing?.();
		this.#dealing = undefined;
		this.#taker?.({ closed: 1000 });
		this.#taker = undefined;

		for (const { dealt } of this.#coming) {
			dealt();
		}
	}
}
