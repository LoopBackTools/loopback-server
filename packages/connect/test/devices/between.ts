/**
 * The service, with every answer in the tester's hands: what a Mac is told, what passes through a
 * pairing window, and what is said of the person's devices.
 */
import type { Device as Listed, PairingMessage, Registration } from "../../src/contract/index.ts";
import type { Device } from "./device.ts";
import { ALG, b64u, randomBytes } from "./keys.ts";
import { Wire } from "./lines.ts";
import type { Called, OtherMacs, Registered, Service } from "./lines.ts";
import { readPairing } from "./messages.ts";
import type { Told } from "./signed.ts";

const hex = (length: number) =>
	Array.from(randomBytes(length), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A made-up id of an order or a window. */
export const madeId = () => hex(16);

/** A Mac's call for its connection, waiting for the tester's answer. */
export interface Call {
	readonly mac: Device;

	/** The time it was signed at. */
	readonly at: number;
	readonly nonce: string;

	/** The pass it came with. */
	readonly pass: string;
	readonly take: () => Wire;
	readonly refuse: (status: number, code: string, now?: string) => void;
}

/** What a newer app would reveal: a statement whose keys may be of a kind this contract has no word for. */
interface FromNewer {
	readonly type: "reveal";
	readonly statement: Told;
	readonly random: string;
}

type Passed = ReadonlyArray<PairingMessage | FromNewer>;

/** What the tester does with a message from one side: what the other side is sent in its place. */
export type Tamper = (message: PairingMessage) => Passed | Promise<Passed>;

export interface Tampering {
	readonly holder?: Tamper;
	readonly joiner?: Tamper;

	/** Whether a side isn't told that the other has left. */
	readonly hidesLeaving?: boolean;
}

type Side = "holder" | "joiner";

/** A pairing window with the tester inside. */
export interface TamperedWindow {
	readonly id: string;

	/** Every message as its sender sent it. */
	readonly sent: Record<Side, Array<PairingMessage>>;

	/** Sends a side something the other never said. */
	readonly tell: (side: Side, message: PairingMessage) => Promise<void>;

	/** Sends a side something in a binary frame. */
	readonly tellBinary: (side: Side) => Promise<void>;

	/** Closes both sides. */
	readonly end: (code: number) => void;
}

/** What a device said, which is always one of the contract's messages. */
const messageIn = (text: string): PairingMessage => {
	const said = readPairing(text);

	if (said === undefined) {
		throw new Error("A test device said something the contract hasn't.");
	}

	if (said.type === "approved") {
		return { ...said, macs: [...said.macs] };
	}

	if (said.type !== "reveal") {
		return said;
	}

	const { keys } = said.statement;

	if (keys.alg !== ALG) {
		throw new Error("A test device has keys of another kind.");
	}

	return { ...said, statement: { ...said.statement, keys: { ...keys, alg: ALG } } };
};

interface Open extends TamperedWindow {
	readonly wires: Record<Side, Wire>;
}

export class Between implements Service {
	readonly address: string;
	readonly store = hex(32);

	/** Every registration it was sent. */
	readonly registrations: Array<Registration> = [];

	/** The pass it gives a Mac it registers. */
	pass = b64u(randomBytes(32));

	/** How it answers a registration. */
	answerRegistration: () => Called | Registered | Promise<Called | Registered> = () => ({
		done: true,
		pass: this.pass,
	});

	/** Every device it was asked to remove. */
	readonly removed: Array<string> = [];

	/** How it answers `GET /macs`, and how often it was asked. */
	answerMacs: () => Called | OtherMacs = () => ({ macs: [] });
	macsAsked = 0;

	/** The pass each of those calls came with. */
	readonly macsPasses: Array<string> = [];

	/** What `GET /devices` gives: nothing for an answer that isn't good. */
	listed: ReadonlyArray<Listed> | undefined;

	/** What it does with what passes through the windows opened from now on. */
	tampering: Tampering = {};

	readonly #windows = new Map<string, Open>();
	readonly #calls: Array<Call> = [];
	readonly #waiting: Array<(call: Call) => void> = [];

	constructor(address = "https://app.loopback.tools") {
		this.address = address;
	}

	async macs(_mac: Device, _at: number, pass: string) {
		this.macsAsked += 1;
		this.macsPasses.push(pass);

		return this.answerMacs();
	}

	async register(registration: Registration) {
		this.registrations.push(registration);

		return this.answerRegistration();
	}

	async remove(device: string) {
		this.removed.push(device);
	}

	async devices() {
		return this.listed;
	}

	async live(mac: Device, at: number, nonce: string, pass: string): Promise<Called> {
		const { promise, resolve } = Promise.withResolvers<Called>();

		const call: Call = {
			mac,
			at,
			nonce,
			pass,
			take: () => {
				const wire = new Wire();
				resolve({ line: wire.end });

				return wire;
			},
			refuse: (status, code, now) => {
				resolve({ status, code, now });
			},
		};

		const waiting = this.#waiting.shift();

		if (waiting === undefined) {
			this.#calls.push(call);
		} else {
			waiting(call);
		}

		return promise;
	}

	/** A Mac's next call for its connection. */
	async call(): Promise<Call> {
		const first = this.#calls.shift();

		if (first !== undefined) {
			return first;
		}

		const { promise, resolve } = Promise.withResolvers<Call>();
		this.#waiting.push(resolve);

		return promise;
	}

	/** How many calls nobody has taken. */
	get calls(): number {
		return this.#calls.length;
	}

	async openWindow() {
		const window = this.#open(this.tampering);
		this.#windows.set(window.id, window);

		return { id: window.id, seat: hex(32) };
	}

	async joinWindow(id: string, seat?: string): Promise<Called> {
		const window = this.#windows.get(id);

		return window === undefined
			? { status: 404, code: "not_found" }
			: { line: window.wires[seat === undefined ? "joiner" : "holder"].end };
	}

	window(id: string): TamperedWindow {
		const window = this.#windows.get(id);

		if (window === undefined) {
			throw new Error("No such window.");
		}

		return window;
	}

	#open(tampering: Tampering): Open {
		const wires = { holder: new Wire(), joiner: new Wire() };
		const sent: Open["sent"] = { holder: [], joiner: [] };

		const pass = (from: Side, to: Side) => {
			let last: Promise<void> = Promise.resolve();

			wires[from].onSaid((text) => {
				const message = messageIn(text);
				sent[from].push(message);

				last = last.then(async () => {
					const tampered = tampering[from];

					for (const one of tampered === undefined ? [message] : await tampered(message)) {
						void wires[to].give({ said: JSON.stringify(one) });
					}
				});
			});

			void wires[from].closed.then(async () => {
				await last;

				if (tampering.hidesLeaving === true) {
					return;
				}

				await wires[to].give({ closed: 4002 });
			});
		};

		pass("holder", "joiner");
		pass("joiner", "holder");

		return {
			id: madeId(),
			sent,
			wires,
			tell: async (side, message) => wires[side].give({ said: JSON.stringify(message) }),
			tellBinary: async (side) => wires[side].give({ binary: true }),
			end: (code) => {
				void wires.holder.give({ closed: code });
				void wires.joiner.give({ closed: code });
			},
		};
	}
}

/** A Mac's call that somebody holds back on its way to a service. */
export interface Held {
	/** Lets it through now, with what the service answers. The Mac hears that answer too. */
	readonly letThrough: () => Promise<Called>;
}

/** Stands between a Mac and a service, and holds back each call for its connection while `holds` says so. */
export const holdingBack = (service: Service) => {
	const held: Array<Held> = [];
	const state = { holds: false };

	return {
		held,
		state,
		service: {
			...service,
			live: async (...call: Parameters<Service["live"]>): Promise<Called> => {
				if (!state.holds) {
					return service.live(...call);
				}

				const { promise, resolve } = Promise.withResolvers<Called>();

				held.push({
					letThrough: async () => {
						const answer = await service.live(...call);
						resolve(answer);

						return answer;
					},
				});

				return promise;
			},
		} satisfies Service,
	};
};
