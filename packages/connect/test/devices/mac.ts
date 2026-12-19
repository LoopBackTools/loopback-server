/**
 * A Mac, written from the contract alone (its sections 1 to 4): the list of who may reach it, its
 * door, its connection to the service, and its own app. Nothing the service says can add to the list.
 *
 * The app's and the daemon's parts are one object here. What the contract has the daemon check, of
 * what the app or a device hands it, is checked all the same.
 */
import type { RemovedMessage, Registration, Seen, StateMessage } from "../../src/contract/index.ts";
import { AgentCalls } from "./agents.ts";
import type { AgentCall } from "./agents.ts";
import { machineOf, registrationOf, signEach, statementOf } from "./device.ts";
import type { Device } from "./device.ts";
import { b64u, randomBytes } from "./keys.ts";
import type { Called, Line, OtherMacs, Registered, Service, Time } from "./lines.ts";
import { isSeen, isSignatures, isStatement, readFromService } from "./messages.ts";
import type { FromService, Removal } from "./messages.ts";
import { joinWindow, Macs, openWindow } from "./pairing.ts";
import type { Answered, Approval, Holding, Joining, Self, Target } from "./pairing.ts";
import {
	approveBytes,
	entryField,
	grantBytes,
	knownOf,
	onBytes,
	printOf,
	proofBytes,
	removedBytes,
	sameKeys,
	seenBytes,
	signedByEach,
	statementFault,
	THIS_MAC,
	transcriptOf,
	verified,
} from "./signed.ts";
import type { Agents, Both, Entry } from "./signed.ts";
import {
	approverOf,
	has,
	isSame,
	nextPass,
	passAccepted,
	passRefused,
	ProtectedStorage,
	withoutBranch,
} from "./stored.ts";
import type { Item, Owed, Passes, Stored, Where } from "./stored.ts";

const SECOND = 1000;

const NUMBER_LASTS = 120 * SECOND;

const DOOR_WAITS = 10 * SECOND;

/** How long a use on an open connection waits with the door. */
const USE_WAITS = 15 * SECOND;

const REFUSED_FOR = 3600 * SECOND;

const LONGEST_WAIT = 300 * SECOND;

const PING_EVERY = 30 * SECOND;

/** This many pings with no answer mean that the connection to the service is lost. */
const PINGS_LOST = 2;

const MOST_LISTED = 64;

/** How many services this Mac has left may be owed word of it at once. */
const MOST_OWED = 4;

const VERSION = "0.12.2";

/** How many connections one device may have open. */
const MOST_VISITS = 32;

/** How far the two clocks part before the Mac has slept, and not merely read one after the other. */
const SLEPT = SECOND;

/** The service doesn't know this Mac: it was removed, or its store was lost or never made. */
const UNKNOWN = new Set(["mac.unknown", "account.deleted", "not_found"]);

const AGENTS: ReadonlyArray<Agents> = ["no", "list", "read"];

/** What asking the service came to. With no pass it isn't asked at all. */
type Asked = "known" | "unknown" | "silence" | "another answer" | "no pass" | "over";

/** One question to the service, whose answer the door waits for. */
interface Asking {
	readonly answer: (asked: Asked) => void;

	/** What came that counts as an answer: a good first `seen`, or anything else the service said. */
	answered: "no" | "seen" | "other";

	/** The 10 seconds that run now, if any do. */
	seconds: symbol | undefined;
}

const UNREADABLE = "storage can't be read";

const ALREADY = "already listed";

const BEHIND = "the list was an old one";

/** The codes after which a Mac waits longer each time before it connects again. */
const SLOWER = new Set([1011, 4005, 4009]);

/** What a change to the list comes to: what it answers, and the list to write, if it changes. */
interface Decided {
	readonly answer: string;
	readonly next?: Partial<Omit<Stored, "number" | "print" | "past">>;

	/** What to write beside the list, which stays the version it is. */
	readonly beside?: Partial<
		Pick<Stored, "answers" | "expecting" | "owed" | "passes" | "refused" | "waits">
	>;
}

/** The item as it is now, and whether it was an old one, which has been emptied by now. */
interface Look {
	readonly item: Item | undefined;
	readonly wasBehind: boolean;
}

type Door = "open" | "waiting" | "closed";

/** Why a device wasn't let in. Only one told that it isn't listed is given this Mac's `seen`. */
export interface Barred {
	readonly why: string;
	readonly seen?: Seen;
}

/** A device's open connection through the door. */
export interface Visit {
	readonly entry: string;

	/** This Mac's `seen`, as its first line gives it. */
	readonly seen: Seen;
	readonly isOpen: () => boolean;

	/** Something the device asks: what `answer` gives, or why not. It waits while the door does. */
	readonly ask: <Answer>(answer: () => Promise<Answer>) => Promise<Answer | string>;

	/** Something for the device, as a terminal's output is. Whether it was sent. */
	readonly send: () => Promise<boolean>;
}

interface Connection {
	readonly line: Line;

	/** The pass it was called for with. */
	readonly pass: string;

	/** Whether its first `seen` has come. */
	started: boolean;

	/** How many removals the first `seen` said wait, if it did. */
	waiting: number | undefined;

	/** The orders carried out on it. */
	readonly carried: Set<string>;

	/** When it began, on the clock that stands still in sleep. */
	readonly since: number;

	/** Whether it ended in a way after which the next try waits longer. */
	isSlower: boolean;

	/** The `seen` the service last gave on it or kept: none if that was empty. */
	holds: Pick<Seen, "number" | "print"> | undefined;

	/** The print each message it hasn't answered yet was sent with, and the order it was for. */
	readonly unanswered: Array<{
		readonly held: string | undefined;
		readonly order: string | undefined;
	}>;

	/** How many pings it hasn't answered. */
	pings: number;
}

export interface MacSetup {
	readonly device: Device;

	/** The one this Mac's app has built in, which Connect is first turned on with. */
	readonly service: Service;

	/** Every service that can be reached at its address. */
	readonly reachable?: Array<Service>;
	readonly time: Time;
	readonly storage?: ProtectedStorage;
	readonly macs?: Macs;
}

export class Mac implements Target {
	readonly device: Device;
	readonly storage: ProtectedStorage;

	/** The Macs this one may reach, which pairing as the joiner gave it. */
	readonly macs: Macs;

	/** Why Connect is off, or the door closed, as the app says it. */
	why: string | undefined;

	/** Orders answered, oldest first. */
	readonly carriedOut: Array<string> = [];

	readonly #builtIn: Service;
	readonly #reachable: Array<Service>;
	readonly #time: Time;

	// All from here on is memory, gone when the daemon stops.
	#memory: Pick<Stored, "number" | "print"> | undefined;
	readonly #given = new Map<string, number>();
	readonly #numbers = new Map<string, number>();
	readonly #windows: Array<number> = [];
	#signed: Seen | undefined;
	#registration: Registration | undefined;

	/** The service this Mac asks, as storage last said it. */
	#asks: Service;

	/** The last `seen` that service gave. */
	#gave: Seen | undefined;

	/** What this Mac shows that service, as storage last said it. */
	#shows: Passes | undefined;

	/** A pass from its app, which is stored only once a call with it was accepted. */
	#fromApp: string | undefined;

	/** Made anew when the daemon stops, so that what it was doing ends. */
	#run = Symbol("run");

	/** The services being told that this Mac has left them. */
	readonly #telling = new Set<string>();
	readonly #agents: AgentCalls;
	#door: Door = "closed";

	/** Resolved, and made anew, each time the door changes. */
	#turned = Promise.withResolvers<void>();

	/** Every open connection through the door, and the entry it is of. */
	readonly #visits = new Map<symbol, string>();
	#connection: Connection | undefined;
	#loop: symbol | undefined;
	#asking: Asking | undefined;
	#network = true;
	#ahead = 0;
	#refusedSince: number | undefined;
	#slept = 0;
	#tookOver = false;

	/**
	 * Whether a removal waits, from the moment this daemon hears it, or an order came that couldn't be
	 * stored. Storage says the same, where it could be written.
	 */
	#waits = false;

	/** Whether silence no longer opens the door, so that only a good first `seen` does. */
	#needsSeen = false;

	/** One for each call this daemon made for a connection. */
	readonly #nonces = new Set<string>();

	constructor({ device, service, reachable, time, storage, macs }: MacSetup) {
		this.device = device;
		this.storage = storage ?? new ProtectedStorage();
		this.macs = macs ?? new Macs();
		this.#builtIn = service;
		this.#reachable = reachable ?? [service];
		this.#asks = service;
		this.#time = time;
		this.#agents = new AgentCalls(time, async () => this.#otherMacs());
		this.#slept = time.always() - time.awake();
	}

	/** What another daemon of this Mac would start with, but for its storage. */
	get setup(): MacSetup {
		return {
			device: this.device,
			service: this.#builtIn,
			reachable: this.#reachable,
			time: this.#time,
			macs: this.macs,
		};
	}

	get id(): string {
		return this.device.id;
	}

	get name(): string {
		return this.device.name;
	}

	get machine(): string {
		return machineOf(this.device).public;
	}

	get door(): Door {
		return this.#door;
	}

	/** Whether Connect is on, in this copy of the daemon. */
	get on(): boolean {
		return !this.#tookOver && this.storage.read()?.on === true;
	}

	/** The services this Mac has left that haven't heard so, as the app shows them. */
	get owed(): ReadonlyArray<Owed> {
		return this.storage.read()?.owed ?? [];
	}

	get refused(): boolean {
		return this.storage.read()?.refused === true;
	}

	get listed(): ReadonlyArray<Entry> {
		return this.storage.read()?.listed ?? [];
	}

	get shutOut(): ReadonlyArray<Entry> {
		return (this.storage.read()?.shutOut ?? []).map(({ entry }) => entry);
	}

	/** The list and those shut out, byte for byte, without what else is stored beside them. */
	get list(): string {
		const { number, print, listed, shutOut } = this.storage.read() ?? {};

		return JSON.stringify({ number, print, listed, shutOut });
	}

	// --- starting and stopping ------------------------------------------------------------------------

	/** The daemon starts. Done once the service has been asked, or hasn't answered. */
	async start(): Promise<Asked> {
		this.#tellAllLeft();

		return this.on ? this.#ask() : "over";
	}

	/** The daemon stops, as when the Mac loses power. */
	stop(): void {
		this.#run = Symbol("run");
		this.#agents.forget();
		this.#leave();
		this.#shut();
	}

	/** The same Mac, its daemon started anew: all it has is what was stored. */
	restarted(): Mac {
		this.stop();

		return new Mac({ ...this.setup, storage: this.storage });
	}

	/** Another copy of this Mac, with a copy of its storage, as a disk copied to another machine has. */
	copied(): Mac {
		return new Mac({ ...this.setup, storage: new ProtectedStorage(this.storage.copy()) });
	}

	/**
	 * The person turns Connect on at this Mac, with a finger: the app signs a number of the daemon's, with
	 * the service in it. Another one than this Mac asks now is a move. With `tellLater` the person goes on
	 * although the old one can't be told.
	 */
	async turnOn(to = this.#service, tellLater = false): Promise<string> {
		const number = this.freshNumber();

		const signature = await this.device.approval.sign(
			onBytes(this.id, number, to.address, to.store),
		);

		return this.turnOnWith(number, signature, to, tellLater);
	}

	/** The daemon's part of turning Connect on. */
	async turnOnWith(
		number: string,
		signature: string,
		to = this.#service,
		tellLater = false,
	): Promise<string> {
		const bytes = onBytes(this.id, number, to.address, to.store);

		if (!this.#use(number) || !(await verified(this.device.approval.public, signature, bytes))) {
			return "not approved";
		}

		if (!this.#reachable.some((one) => isSame(one, to))) {
			this.#reachable.push(to);
		}

		// A copy that another took over from stays off until it is started again.
		if (this.#tookOver) {
			return "over";
		}

		const { item: now, wasBehind } = await this.#look();

		if (wasBehind) {
			return BEHIND;
		}

		if (now !== undefined && !isSame(now, to)) {
			return this.#move(now, to, tellLater);
		}

		// It isn't registered if the service never accepted it, or last refused it or its pass.
		if (
			now === undefined ||
			now.refused ||
			now.expecting !== undefined ||
			now.passes === undefined ||
			now.passes.refused
		) {
			return this.#register(to);
		}

		await this.#change(async (item) =>
			item?.on === false ? { answer: "on", next: { on: true } } : { answer: "on already" },
		);

		return this.#ask();
	}

	/** Turns Connect off, which takes nothing. The service is given that version before the connection ends. */
	async turnOff(why?: string): Promise<string> {
		this.why = why;
		this.#shut();

		const answer = await this.#change(async (now) =>
			now?.on === true ? { answer: "off", next: { on: false } } : { answer: "off already" },
		);

		if (answer === "off") {
			await this.#tell();
		}

		this.#leave();

		return answer;
	}

	/** The Mac lost its network, or has one again. */
	networkIs(up: boolean): void {
		this.#network = up;

		if (this.#asking !== undefined) {
			this.#asking.seconds = undefined;
		}

		if (up && this.#loop !== undefined) {
			void this.#ask();
		}
	}

	/**
	 * The person opens the app at this Mac, which reads the Mac's pass from the service and says it again.
	 * Whether the Mac is listed there: one that isn't was removed, or never registered.
	 */
	async openApp(): Promise<boolean> {
		const devices = await this.#service.devices();
		const pass = devices?.find(({ id, leaving }) => id === this.id && !leaving)?.mac?.pass;
		const { passes } = this.storage.read() ?? {};

		// Taken only where this Mac has none, or the one it has was refused.
		if (pass !== undefined && (passes === undefined || passes.refused)) {
			this.#fromApp = pass;

			if (this.on) {
				void this.#ask();
			}
		}

		return pass !== undefined;
	}

	/** A new connection, which this daemon opened itself. */
	reconnect(): void {
		void this.#ask();
	}

	/**
	 * Registers this Mac. Its list is emptied, with those shut out, in the write that says an empty `seen`
	 * is now expected, and only then is anything signed. A registration whose answer was lost is sent again
	 * as it was. For a move, `left` is the version that turned Connect off at the old service, and what that
	 * service is owed, if anything: the write that changes the service is this one.
	 */
	async #register(to: Service, left?: Left): Promise<string> {
		this.#leave();
		this.#shut();

		if (this.#registration === undefined || left !== undefined) {
			const emptied = await this.#change(async (now) =>
				left !== undefined && now?.print !== left.print
					? { answer: "the list changed meanwhile" }
					: {
							answer: "emptied",
							next: {
								address: to.address,
								store: to.store,
								listed: [],
								shutOut: [],
								expecting: (now?.number ?? 0) + 1,
								on: true,
								waits: false,
								passes: undefined,
								...(left !== undefined && {
									answers: [],
									owed: [...(now?.owed ?? []).filter((one) => !isSame(one, to)), ...left.owed],
								}),
							},
						},
			);

			if (emptied !== "emptied") {
				return emptied;
			}

			this.#waits = false;
			this.#fromApp = undefined;

			if (left !== undefined) {
				this.#refusedSince = undefined;
				this.#needsSeen = false;
				this.#gave = undefined;
				this.#agents.forget();
				this.#tellAllLeft();
			}

			this.#registration = await registrationOf(this.device, to.store);

			// One that is still listed goes first, or the service would hold a `seen` from before.
			if ((await to.devices())?.some(({ id, leaving }) => id === this.id && !leaving) === true) {
				await to.remove(this.id);
			}
		}

		const registration = this.#registration;
		let answer = await to.register(registration);

		// Whatever the service has under this id, it goes first.
		if ("code" in answer && answer.code === "device.exists") {
			await to.remove(this.id);
			answer = await to.register(registration);
		}

		if (isSilence(answer)) {
			this.why = "The service didn't answer.";

			return "silence";
		}

		this.#registration = undefined;

		if (!("done" in answer)) {
			this.why = "The service didn't take this Mac.";

			return "another answer";
		}

		this.#fromApp = answer.pass;
		const accepted = await this.#mark({ refused: false });

		return accepted ? this.#ask() : UNREADABLE;
	}

	// --- the service it asks --------------------------------------------------------------------------

	/**
	 * The service this Mac asks: the one in the stored item, and no other. Before there is an item it is
	 * the one the app has built in, and while the item can't be read it is what that said last.
	 */
	get #service(): Service {
		const now = this.storage.read();

		if (now !== undefined) {
			this.#asks = this.#at(now);
		}

		return this.#asks;
	}

	/**
	 * The pass for the next call for a connection, if this Mac has one. While the item can't be read it is
	 * what that said last.
	 */
	get #pass(): string | undefined {
		const now = this.storage.read();

		if (now !== undefined) {
			this.#shows = now.passes;
		}

		return this.#fromApp ?? nextPass(this.#shows);
	}

	#at(where: Where): Service {
		const there = this.#reachable.find((one) => isSame(one, where));

		if (there === undefined) {
			throw new Error("Nothing answers at that address.");
		}

		return there;
	}

	/**
	 * Moves to another service, or another person's store. Connect is turned off at the old one, and it
	 * goes on once that one has given back the `seen` of it. Otherwise it stops there, with nothing moved,
	 * unless the person said to go on all the same.
	 */
	async #move(now: Item, to: Service, tellLater: boolean): Promise<string> {
		if (now.owed.filter((one) => !isSame(one, to)).length >= MOST_OWED) {
			return "too many services haven't heard yet";
		}

		const { address, store } = this.#service;
		const gave = this.#gave;
		const off = await this.turnOff("Connect is being moved.");
		const then = await this.#current();

		if (off === BEHIND || then === undefined) {
			return off === BEHIND ? BEHIND : UNREADABLE;
		}

		const owed: Owed = {
			address,
			store,
			...(gave !== undefined && { gave }),
			seen: await this.#seenOf(then),
			leftAt: new Date(this.#time.date()).toISOString(),
			passes: then.passes,
		};

		const heard = await this.#tellLeft(owed);

		if (!heard && !tellLater) {
			this.why = "The service this Mac uses now can't be told.";

			return "the old service hasn't heard";
		}

		return this.#register(to, { print: then.print, owed: heard ? [] : [owed] });
	}

	/** Goes on telling each service this Mac has left. */
	#tellAllLeft(): void {
		for (const one of this.owed) {
			void this.#keepTelling(one);
		}
	}

	/** Tells one until it has heard, waiting longer each time, for as long as it is owed that. */
	async #keepTelling(one: Owed): Promise<void> {
		const run = this.#run;
		const { print } = one.seen;

		if (this.#telling.has(print)) {
			return;
		}

		this.#telling.add(print);

		for (let wait = SECOND; ; wait = Math.min(wait * 2, LONGEST_WAIT)) {
			// oxlint-disable-next-line no-await-in-loop -- one try after another
			await this.#time.wait(wait);
			const now = this.storage.read();

			if (this.#run !== run || (now !== undefined && !isOwed(now, print))) {
				break;
			}

			const left = now?.owed.find(({ seen }) => seen.print === print) ?? one;

			// oxlint-disable-next-line no-await-in-loop -- as above
			if (await this.#tellLeft(left)) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await this.#change(async (item) =>
					item === undefined
						? { answer: UNREADABLE }
						: {
								answer: "heard",
								beside: { owed: item.owed.filter(({ seen }) => seen.print !== print) },
							},
				);
			}
		}

		this.#telling.delete(print);
	}

	/**
	 * Tells a service this Mac has left that Connect is off there. Whether it has that version, or a newer
	 * one, or doesn't know this Mac. Nothing else it says counts: it opens no door, and changes no list. A
	 * pass it doesn't take settles nothing either, as that may be good again later.
	 */
	async #tellLeft({ address, store, seen: owed, passes }: Owed): Promise<boolean> {
		const service = this.#at({ address, store });
		const pass = nextPass(passes);

		if (pass === undefined) {
			return false;
		}

		const over = this.#time.wait(DOOR_WAITS).then(() => undefined);

		const calling = this.#call<never>(async (at) =>
			service.live(this.device, at, b64u(randomBytes(16)), pass),
		);

		const called = await Promise.race([calling, over]);

		if (called === undefined) {
			void calling.then((late) => {
				if ("line" in late) {
					late.line.close();
				}
			});

			return false;
		}

		if (!("line" in called)) {
			if ("code" in called && called.code === "pass.invalid") {
				await this.#keepOwedPasses(owed.print, passRefused(passes, pass));
			}

			return "code" in called && UNKNOWN.has(called.code);
		}

		const { line } = called;

		try {
			const first = await nextSeen(line, over, false);

			if (first === "unknown" || first === undefined) {
				return first === "unknown";
			}

			if (first.seen !== undefined) {
				if (!(await this.#isOurs(first.seen))) {
					return false;
				}

				if (isAtLeast(first.seen, owed)) {
					return true;
				}
			}

			await this.#keepOwedPasses(owed.print, passAccepted(pass, first.pass));

			const held = first.seen?.print;

			const state: StateMessage = {
				type: "state",
				doing: "awake",
				version: VERSION,
				seen: owed,
				...(held !== undefined && { held }),
			};

			line.say(JSON.stringify(state));
			const then = await nextSeen(line, over, true);

			if (then === "unknown" || then === undefined) {
				return then === "unknown";
			}

			// It answers with what it held before. It keeps ours only if that is what we named.
			return (
				then.seen?.print === held ||
				(then.seen !== undefined && (await this.#isOurs(then.seen)) && isAtLeast(then.seen, owed))
			);
		} finally {
			line.close();
		}
	}

	/** Keeps what this Mac now shows a service it has left, which is owed the version with this print. */
	async #keepOwedPasses(print: string, passes: Passes | undefined): Promise<void> {
		await this.#change(async (now) => {
			const left = now?.owed.find(({ seen }) => seen.print === print);

			return now === undefined || left === undefined || isSamePasses(left.passes, passes)
				? { answer: "as it was" }
				: {
						answer: "kept",
						beside: { owed: now.owed.map((one) => (one === left ? { ...one, passes } : one)) },
					};
		});
	}

	// --- storage --------------------------------------------------------------------------------------

	/**
	 * The item as it is now, compared with the last print this daemon had in memory. One whose past
	 * doesn't hold that print is an old one put back, and is emptied here. Nothing, when there is none or
	 * it can't be read: the two look the same, and an old reading never stands in.
	 */
	async #look(): Promise<Look> {
		let wasBehind = false;

		for (;;) {
			const item = this.storage.read();

			if (item === undefined) {
				return { item, wasBehind };
			}

			if (this.#memory === undefined || has(item, this.#memory.print)) {
				this.#memory = { number: item.number, print: item.print };

				return { item, wasBehind };
			}

			// oxlint-disable-next-line no-await-in-loop -- read again after each
			wasBehind = (await this.#clearBehind(item)) || wasBehind;
		}
	}

	async #current(): Promise<Item | undefined> {
		const { item } = await this.#look();

		return item;
	}

	/**
	 * A list found to be behind: emptied, and Connect turned off, in one write. Its number is above every
	 * version this Mac knows of, and all their prints are in its past. Whether this daemon wrote that.
	 */
	async #clearBehind(now: Item): Promise<boolean> {
		const versions = new Map(this.#given);

		if (this.#memory !== undefined) {
			versions.set(this.#memory.print, this.#memory.number);
		}

		const number = Math.max(now.number, ...versions.values()) + 1;
		const print = await printOf(now.print, number, [], []);

		const wrote = this.storage.write(now.stamp, {
			number,
			print,
			past: [...new Set([...now.past, now.print, ...versions.keys()])],
			listed: [],
			shutOut: [],
			answers: now.answers,
			on: false,
			refused: now.refused,
			waits: false,
			address: now.address,
			store: now.store,
			passes: now.passes,
			owed: now.owed,
		});

		if (wrote) {
			this.#memory = { number, print };
			this.why = "The list on this Mac was an old one.";
			this.#waits = false;
			this.#shut();

			if (this.#connection !== undefined) {
				await this.#sayState(this.#connection);
			}

			this.#leave();
		}

		return wrote;
	}

	/**
	 * Decides on a change from the item as it is, and writes it only if nothing was written meanwhile. If
	 * something was, it decides again from what is there then. An empty list is made only where this
	 * daemon never had one, and where none can be written it gives up. On a list that was behind nothing is
	 * decided at all: it has been emptied, and whatever was asked isn't done.
	 */
	async #change(decide: (now: Item | undefined) => Promise<Decided>): Promise<string> {
		for (;;) {
			// oxlint-disable-next-line no-await-in-loop -- each try waits for the last
			const { item: now, wasBehind } = await this.#look();

			if (wasBehind) {
				return BEHIND;
			}

			if (now === undefined && this.#memory !== undefined) {
				return UNREADABLE;
			}

			// oxlint-disable-next-line no-await-in-loop -- as above
			const { answer, next, beside } = await decide(now);

			if (next === undefined && beside === undefined) {
				return answer;
			}

			const wrote =
				next === undefined
					? now !== undefined && this.storage.write(now.stamp, { ...now, ...beside })
					: // oxlint-disable-next-line no-await-in-loop -- as above
						await this.#writeVersion(now, next);

			if (wrote) {
				return answer;
			}

			if (now === undefined && this.storage.read() === undefined) {
				return UNREADABLE;
			}
		}
	}

	async #writeVersion(now: Item | undefined, next: NonNullable<Decided["next"]>): Promise<boolean> {
		const {
			listed = [],
			shutOut = [],
			answers = [],
			on = false,
			refused = false,
			waits = false,
			owed = [],
			address = this.#builtIn.address,
			store = this.#builtIn.store,
		} = {
			...now,
			...next,
		};

		const expecting = "expecting" in next ? next.expecting : now?.expecting;
		const passes = "passes" in next ? next.passes : now?.passes;
		const number = (now?.number ?? 0) + 1;

		const print = await printOf(
			now?.print ?? "",
			number,
			listed,
			shutOut.map(({ entry }) => entry),
		);

		const past = now === undefined ? [] : [...now.past, now.print];
		const beside = { answers, expecting, on, refused, waits, address, store, passes, owed };
		const stored = { number, print, past, listed, shutOut, ...beside };

		if (!this.storage.write(now?.stamp, stored)) {
			return false;
		}

		this.#memory = { number, print };

		return true;
	}

	/** Writes something beside the list, which stays the version it is. */
	async #mark(beside: NonNullable<Decided["beside"]>): Promise<boolean> {
		const answer = await this.#change(async (now) =>
			now === undefined ? { answer: UNREADABLE } : { answer: "marked", beside },
		);

		return answer === "marked";
	}

	/** This Mac's `seen` for the version it has. One version is signed once while the daemon runs. */
	async #seenOf({ number, print }: Stored): Promise<Seen> {
		if (this.#signed?.print !== print) {
			const sig = await machineOf(this.device).sign(seenBytes(number, print));
			this.#signed = { number, print, sig };
		}

		return this.#signed;
	}

	/** Whether a `seen` somebody gave this Mac has its own good signature. One that hasn't is passed over. */
	async #isOurs(seen: Seen): Promise<boolean> {
		const ours =
			isSeen(seen) && (await verified(this.machine, seen.sig, seenBytes(seen.number, seen.print)));

		if (ours) {
			this.#given.set(seen.print, seen.number);
		}

		return ours;
	}

	/**
	 * Whether the list is at least the version of a good `seen`. One that is behind it, or whose past
	 * doesn't hold its print, is an old one put back, and is cleared.
	 */
	async #isUpTo(seen: Seen): Promise<boolean> {
		const now = await this.#current();

		if (now === undefined) {
			return false;
		}

		if (now.number >= seen.number && has(now, seen.print)) {
			return true;
		}

		await this.#clearBehind(now);

		return false;
	}

	// --- the service ----------------------------------------------------------------------------------

	/**
	 * Asks the service, on a new connection, with the door waiting. Done once it has been asked. With no pass
	 * it makes no call: then there is no silence either, and the door stays shut until its app gives one.
	 */
	async #ask(): Promise<Asked> {
		this.#leave();

		if (this.#pass === undefined) {
			this.why = "This Mac has no pass. Its app has to be opened.";
			this.#shut();

			return "no pass";
		}

		const asked = this.#wait();
		void this.#keepConnected();

		return asked;
	}

	/** The door waits for the service's answer. One closed by a refusal opens only at a good one. */
	async #wait(): Promise<Asked> {
		this.#asking?.answer("over");
		this.#turn(this.refused ? "closed" : "waiting");
		const { promise, resolve } = Promise.withResolvers<Asked>();
		this.#asking = { answer: resolve, answered: "no", seconds: undefined };
		void this.#countSeconds(this.#asking);

		return promise;
	}

	/** Whether the service said that a removal waits, which isn't carried out yet. */
	get #removalWaits(): boolean {
		return this.#waits || this.storage.read()?.waits === true;
	}

	/**
	 * 10 seconds with a network and no answer at all open the door, unless this Mac was last refused, a
	 * removal waits, or only a good first `seen` may open it.
	 */
	async #countSeconds(asking: Asking): Promise<void> {
		if (!this.#network) {
			return;
		}

		const seconds = Symbol("ten seconds");
		asking.seconds = seconds;
		await this.#time.wait(DOOR_WAITS);

		if (this.#asking === asking && asking.seconds === seconds && asking.answered === "no") {
			this.#asking = undefined;

			if (this.#removalWaits) {
				this.why = "A device was removed, and the service can't be asked which.";
			} else if (!this.#needsSeen) {
				this.#openDoor();
			}

			asking.answer("silence");
		}
	}

	/** The connection to the service was lost, after its first `seen`. */
	#lost(): void {
		if (this.#loop !== undefined && this.#asking?.answered !== "no") {
			void this.#wait();
		}
	}

	/** Something came that counts as an answer, so the door no longer opens by itself. */
	#answered(answered: "seen" | "other", asked?: Asked): void {
		if (this.#asking !== undefined) {
			this.#asking.answered = answered;

			if (asked !== undefined) {
				this.#asking.answer(asked);
			}
		}
	}

	#turn(door: Door): void {
		this.#door = door;
		this.#turned.resolve();
		this.#turned = Promise.withResolvers();
	}

	/** Has an open door wait again, with every use of it. */
	#waitAgain(): void {
		if (this.#door === "open") {
			this.#turn("waiting");
		}
	}

	#openDoor(): void {
		if (this.on && !this.refused) {
			this.#turn("open");
		}
	}

	/** Closes the door, with every connection through it. */
	#shut(): void {
		this.#visits.clear();
		this.#turn("closed");
	}

	/** Lets go of the connection to the service, so that nothing more on it counts, and tries no more. */
	#leave(): void {
		const { line } = this.#connection ?? {};
		this.#loop = undefined;
		this.#connection = undefined;
		this.#asking?.answer("over");
		this.#asking = undefined;
		line?.close();
	}

	/** Connects, and again whenever the connection ends, waiting longer each time it got nowhere. */
	async #keepConnected(): Promise<void> {
		const mine = Symbol("connected");
		this.#loop = mine;

		for (let wait = SECOND; this.#loop === mine; wait = Math.min(wait * 2, LONGEST_WAIT)) {
			// oxlint-disable-next-line no-await-in-loop -- one connection after another
			if (await this.#connect(mine)) {
				wait = SECOND;
			}

			// oxlint-disable-next-line no-await-in-loop -- as above
			await this.#time.wait(wait);
		}
	}

	/** One connection, from opening to its end. Whether the service knew this Mac on it. */
	async #connect(mine: symbol): Promise<boolean> {
		const pass = this.#pass;

		if (pass === undefined) {
			this.#answered("other", "no pass");

			return false;
		}

		// After an answer such as a 429, a later try that gets none at all is silence like any other.
		if (this.#asking?.answered === "other") {
			this.#asking.answered = "no";
			void this.#countSeconds(this.#asking);
		}

		const called = await this.#call<never>(async (at) => {
			const nonce = b64u(randomBytes(16));
			this.#nonces.add(nonce);

			return this.#service.live(this.device, at, nonce, pass);
		});

		if (!("line" in called)) {
			if (this.#loop === mine) {
				await this.#turnedAway(called, pass);
			}

			return false;
		}

		if (this.#loop !== mine) {
			called.line.close();

			return false;
		}

		const connection: Connection = {
			line: called.line,
			pass,
			started: false,
			waiting: undefined,
			carried: new Set(),
			since: this.#time.awake(),
			isSlower: false,
			holds: undefined,
			unanswered: [],
			pings: 0,
		};

		this.#connection = connection;
		void this.#keepPinging(connection);

		while (this.#connection === connection) {
			// oxlint-disable-next-line no-await-in-loop -- one message after another
			const heard = await connection.line.next();

			if (this.#connection === connection) {
				if ("closed" in heard) {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#ended(connection, heard.closed, heard.reason);
				} else {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#heard(connection, heard.said);
				}
			}
		}

		connection.line.close();

		const lasted = this.#time.awake() - connection.since;

		return connection.started && (!connection.isSlower || lasted >= LONGEST_WAIT);
	}

	/**
	 * Makes a signed call. When it is refused because of the time, it is signed again at once by the
	 * service's own, which this Mac then goes on by for its calls, and for nothing else.
	 */
	async #call<Good extends OtherMacs>(
		make: (at: number) => Promise<Called | Good>,
	): Promise<Called | Good> {
		const first = await make(this.#time.date() + this.#ahead);

		if (!("code" in first) || first.code !== "signature.clock" || first.now === undefined) {
			return first;
		}

		this.#ahead = Date.parse(first.now) - this.#time.date();
		const second = await make(this.#time.date() + this.#ahead);

		return "code" in second && second.code === "signature.clock" ? { silent: true } : second;
	}

	/** Says it is still there every 30 seconds, and lets go of a connection that no longer answers. */
	async #keepPinging(connection: Connection): Promise<void> {
		for (;;) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await this.#time.wait(PING_EVERY);

			if (this.#connection !== connection) {
				return;
			}

			if (connection.pings >= PINGS_LOST) {
				this.#drop(connection);

				return;
			}

			connection.pings += 1;
			connection.line.say("ping");
		}
	}

	/** Lets go of one connection, to try again. */
	#drop(connection: Connection, code?: number): void {
		this.#connection = undefined;
		connection.line.close(code);

		if (connection.started) {
			this.#lost();
		}
	}

	/** A call that came to no connection, made with this pass. */
	async #turnedAway(called: Exclude<Called, { readonly line: Line }>, pass: string): Promise<void> {
		if (isSilence(called) || !("code" in called)) {
			return;
		}

		if (UNKNOWN.has(called.code)) {
			await this.#refuse("The service doesn't know this Mac.");
		} else if (called.code === "pass.invalid") {
			await this.#refusedPass(pass);
		} else {
			this.why = `The service answered ${called.status}.`;
			this.#answered("other", "another answer");
		}
	}

	/**
	 * The service doesn't take this pass. That is no word on the Mac, which tries on. But it can't hear that a
	 * removal waits, so an open door shuts, and from here on only a good first `seen` opens it.
	 */
	async #refusedPass(pass: string): Promise<void> {
		this.why = "The service doesn't take this Mac's pass. Its app has to be opened.";
		this.#needsSeen = true;
		this.#waitAgain();

		if (this.#fromApp === pass) {
			this.#fromApp = undefined;
		}

		await this.#change(async (now) => {
			const passes = passRefused(now?.passes, pass);

			return now === undefined || isSamePasses(now.passes, passes)
				? { answer: "as it was" }
				: { answer: "refused", beside: { passes } };
		});
		this.#answered("other", "another answer");
	}

	/**
	 * The service doesn't know this Mac: the door closes, and it is written down that it was refused. Told
	 * that it was removed, or told the same for an hour, it also turns Connect off in that write.
	 */
	async #refuse(why: string, removed = false): Promise<void> {
		this.why = why;
		this.#shut();
		this.#refusedSince ??= this.#time.awake();
		const off = removed || this.#time.awake() - this.#refusedSince >= REFUSED_FOR;

		await this.#change(async (now) => {
			const on = now?.on === true && !off;

			return now === undefined || (now.refused && now.on === on)
				? { answer: "refused already" }
				: { answer: "refused", next: { refused: true, on } };
		});
		this.#answered("other", "unknown");

		if (off) {
			this.#leave();
		}
	}

	/** The service, or the network, closed the connection. */
	async #ended(connection: Connection, code: number, reason = ""): Promise<void> {
		if (code === 4004 && this.#nonces.has(reason)) {
			// A late try of its own took this one's place, so it connects again. It isn't silence either.
			if (!connection.started) {
				this.#answered("other", "another answer");
			}

			this.#drop(connection);
		} else if (code === 4004) {
			this.why = "Another copy of Loopback took over.";
			this.#tookOver = true;
			this.#leave();
			this.#shut();
		} else if (code === 4006) {
			this.#connection = undefined;
			await this.#refuse("This Mac was removed.", true);
		} else {
			connection.isSlower = SLOWER.has(code);

			if (code === 4009) {
				this.why = "This Mac said too much to the service.";
				this.#needsSeen = true;
				this.#waitAgain();
			}

			this.#drop(connection);
		}
	}

	async #heard(connection: Connection, text: string): Promise<void> {
		// What came on this connection may have been sent before a removal, if the Mac has slept since.
		if (this.#hasSlept()) {
			return;
		}

		if (text === "pong") {
			connection.pings = 0;

			return;
		}

		const message = readFromService(text, connection.started);

		if (message === undefined) {
			// Something did come, so it is no silence.
			connection.isSlower = true;
			this.why = "This Mac couldn't read what the service said.";
			this.#answered("other", "another answer");
			this.#drop(connection, 4005);
		} else if (message === "unknown") {
			return;
		} else if (message.type === "seen") {
			await this.#heardSeen(connection, message);
		} else if (message.type === "removal" && connection.started) {
			await this.#carryOut(connection, message);
		}
	}

	async #heardSeen(
		connection: Connection,
		{ seen, waiting, pass }: Extract<FromService, { readonly type: "seen" }>,
	): Promise<void> {
		const isFirst = !connection.started;

		// Held from here on, and an open door shuts, before anything else is looked at.
		if (isFirst && waiting !== 0) {
			this.#waits = true;
			this.#waitAgain();
		}

		const now = await this.#current();

		if (this.#connection !== connection) {
			return;
		}

		// Written down whatever comes of the `seen` that brought it.
		if (
			now === undefined ||
			(isFirst && waiting !== 0 && !now.waits && !(await this.#mark({ waits: true })))
		) {
			this.#unstored(connection);

			return;
		}

		if (seen === undefined) {
			if (now.expecting === undefined) {
				this.#connection = undefined;
				connection.line.close();
				await this.#refuse("The service lost what this Mac told it.");

				return;
			}
		} else if (await this.#isOurs(seen)) {
			this.#gave = seen;
			connection.holds = isFirst ? seen : connection.holds;

			if (!(await this.#isUpTo(seen))) {
				return;
			}
		} else {
			if (isFirst) {
				this.why = "The service gave something this Mac never signed.";
				this.#needsSeen = true;
				this.#waitAgain();
			}

			return;
		}

		const isExpected =
			seen !== undefined && now.expecting !== undefined && seen.number >= now.expecting;

		const isOver = isFirst && waiting === 0 && now.waits;

		// Stored at once, the one it was accepted with and a newer one beside it: held only in memory it would
		// be lost at a restart, perhaps once the service has dropped the older key.
		const passes = isFirst ? passAccepted(connection.pass, pass) : now.passes;
		const isNewPass = !isSamePasses(now.passes, passes);

		if (isExpected || isOver || isNewPass) {
			const marked = await this.#mark({
				...(isExpected && { expecting: undefined }),
				...(isOver && { waits: false }),
				...(isNewPass && { passes }),
			});

			if (!marked) {
				this.#unstored(connection);

				return;
			}
		}

		if (this.#connection !== connection) {
			return;
		}

		if (isFirst) {
			connection.started = true;
			connection.waiting = waiting;
			this.#fromApp = undefined;
			this.#needsSeen = false;
			this.#waits = waiting !== 0;
			this.#answered("seen");
			await this.#sayState(connection, seen === undefined ? 2 : 1);
			await this.#openIfAsked(connection);
		} else {
			await this.#heardAnswer(connection, seen);
		}
	}

	/** Something the service said couldn't be written down: a new connection brings it again, later. */
	#unstored(connection: Connection): void {
		if (this.#connection === connection) {
			connection.isSlower = true;
			this.#answered("other", "another answer");
			this.#drop(connection);
		}
	}

	/** The `seen` the service held before something this Mac sent it. */
	async #heardAnswer(connection: Connection, seen: Seen | undefined): Promise<void> {
		const answered = connection.unanswered.shift();

		// It kept its own, as what we named isn't what it holds.
		if (answered === undefined || seen?.print !== answered.held) {
			connection.holds = seen;

			if (connection.unanswered.length === 0 && seen?.print !== this.storage.read()?.print) {
				await this.#sayState(connection);
			}
		} else if (answered.order !== undefined) {
			const { order } = answered;

			// The order is finished, so what it shut out needn't be kept.
			await this.#change(async (now) =>
				now === undefined
					? { answer: UNREADABLE }
					: {
							answer: "finished",
							beside: { answers: now.answers.filter((one) => one.order !== order) },
						},
			);
		}
	}

	/** The door opens once as many orders have been carried out as the service said wait, and that is stored. */
	async #openIfAsked(connection: Connection): Promise<void> {
		if (this.#connection !== connection || !isAllCarriedOut(connection) || this.#removalWaits) {
			return;
		}

		this.#refusedSince = undefined;

		if (this.refused && !(await this.#mark({ refused: false }))) {
			return;
		}

		if (this.#connection === connection) {
			this.#openDoor();
			this.#answered("seen", "known");
		}
	}

	async #sayState(connection: Connection, times = 1): Promise<void> {
		const now = await this.#current();

		if (now === undefined || this.#connection !== connection) {
			return;
		}

		const seen = await this.#seenOf(now);

		const state: StateMessage = {
			type: "state",
			doing: "awake",
			version: VERSION,
			seen,
			...heldIn(connection),
		};

		for (let n = 0; n < times; n += 1) {
			this.#say(connection, state);
		}
	}

	#say(connection: Connection, message: StateMessage | RemovedMessage): void {
		const { seen } = message;
		const order = message.type === "removed" ? message.order : undefined;
		connection.unanswered.push({ held: message.held, order });
		connection.line.say(JSON.stringify(message));

		// It names what the service holds, so a higher one is kept.
		if (connection.holds === undefined || seen.number > connection.holds.number) {
			connection.holds = seen;
		}
	}

	/** Tells the service the list changed. */
	async #tell(): Promise<void> {
		if (this.#connection?.started === true) {
			await this.#sayState(this.#connection);
		}
	}

	// --- removing -------------------------------------------------------------------------------------

	/**
	 * Carries out an order, each time it comes: what it names goes if it is on the list now. Then every
	 * name it has shut out is signed with the `seen` as it is now, as a kept signature would name an old
	 * one.
	 */
	async #carryOut(connection: Connection, { order, entry, device }: Removal): Promise<void> {
		// The last of those that wait says in its own write that none does any more.
		const ends = this.#removalWaits && isAllCarriedOut(connection, order);

		const took = await this.#takeOut(
			(one) => one.entry === entry || one.id === device,
			order,
			ends,
		);

		if (took === UNREADABLE) {
			this.#waits = true;
			this.#waitAgain();
			this.#unstored(connection);

			return;
		}

		if (ends) {
			this.#waits = false;
		}

		const now = await this.#current();
		const answer = now?.answers.find((one) => one.order === order);

		if (now === undefined || answer === undefined || this.#connection !== connection) {
			return;
		}

		const seen = await this.#seenOf(now);
		const out = answer.out.map(({ id, name }) => ({ id, name }));
		const signature = await machineOf(this.device).sign(removedBytes(order, out, seen));
		this.#say(connection, { type: "removed", order, out, seen, signature, ...heldIn(connection) });
		connection.carried.add(order);
		this.carriedOut.push(order);
		await this.#openIfAsked(connection);
	}

	/** `ends` says that this is the last order of those that waited. */
	async #takeOut(which: (entry: Entry) => boolean, order?: string, ends = false): Promise<string> {
		let gone: ReadonlyArray<Entry> = [];

		const answer = await this.#change(async (now) => {
			const first = now?.listed.find(which);
			const before = now?.answers.find((one) => one.order === order);
			const others = now?.answers.filter((one) => one !== before) ?? [];
			gone = [];

			if (now === undefined || first === undefined) {
				const isNew = order !== undefined && before === undefined;

				// Nothing to take out is an answer too.
				return {
					answer: now === undefined ? UNREADABLE : "not listed",
					...((isNew || ends) && {
						beside: {
							...(isNew && { answers: [...others, { order, out: [] }] }),
							...(ends && { waits: false }),
						},
					}),
				};
			}

			const { out, listed, shutOut } = withoutBranch(now, first);
			gone = out;
			const names = out.map(({ id, name }) => ({ id, name }));
			const earlier = (before?.out ?? []).filter(({ id }) => names.every((one) => one.id !== id));

			return {
				answer: "removed",
				next: {
					listed,
					shutOut,
					...(ends && { waits: false }),
					...(order !== undefined && {
						answers: [...others, { order, out: [...names, ...earlier].slice(0, MOST_LISTED) }],
					}),
				},
			};
		});

		for (const [visit, entry] of this.#visits) {
			if (gone.some((one) => one.entry === entry)) {
				this.#visits.delete(visit);
			}
		}

		return answer;
	}

	/** The person removes a device here, or from a device that is on the list. */
	async remove(entry: string): Promise<string> {
		const answer = await this.#takeOut((one) => one.entry === entry);
		await this.#tell();

		return answer;
	}

	/** The person clears the list, and those shut out. No removal waits for an emptied one. */
	async clear(): Promise<string> {
		const answer = await this.#change(async (now) =>
			now === undefined || now.listed.length + now.shutOut.length === 0
				? { answer: "empty already" }
				: { answer: "cleared", next: { listed: [], shutOut: [], waits: false } },
		);

		if (answer === "cleared") {
			this.#waits = false;
		}

		this.#visits.clear();
		await this.#tell();

		return answer;
	}

	// --- widening -------------------------------------------------------------------------------------

	/** A number to sign an approval over: used once, within 2 minutes, asleep or not. */
	freshNumber(): string {
		const number = b64u(randomBytes(32));
		this.#numbers.set(number, this.#time.always() + NUMBER_LASTS);

		return number;
	}

	async number(): Promise<string | undefined> {
		return this.freshNumber();
	}

	#use(number: string): boolean {
		const until = this.#numbers.get(number);
		this.#numbers.delete(number);

		return until !== undefined && this.#time.always() <= until;
	}

	/** Why nothing may be added to the list now, if so. */
	#notNow(now: Item | undefined): string | undefined {
		if (now === undefined || !now.on || this.#tookOver) {
			return "Connect is off";
		}

		if (now.refused) {
			return "the service doesn't know this Mac";
		}

		return now.expecting === undefined ? undefined : "the service hasn't given our `seen` back";
	}

	/** Takes an approval of a new device, from this Mac's own app or a device on the list. */
	async approve(asked: Approval): Promise<Answered> {
		if (!this.#use(asked.number)) {
			return "its number";
		}

		let already: Agents | undefined;

		const answer = await this.#change(async (now) => {
			const decided = await this.#decideApproval(now, asked);

			already =
				decided.answer === ALREADY
					? now?.listed.find(({ id }) => id === asked.both.joiner.statement.id)?.agents
					: undefined;

			return decided;
		});

		await this.#tell();

		return already === undefined ? answer : { already };
	}

	async #decideApproval(now: Item | undefined, asked: Approval): Promise<Decided> {
		const { both, proof, agents, number, signature } = asked;
		const notNow = this.#notNow(now);

		if (now === undefined || notNow !== undefined) {
			return { answer: notNow ?? "" };
		}

		const holder = both.holder.statement;
		const joiner = both.joiner.statement;

		if (
			!isStatement(holder) ||
			!isStatement(joiner) ||
			!isSignatures(proof) ||
			!AGENTS.includes(agents)
		) {
			return { answer: "its form" };
		}

		const own = statementOf(this.device, "holder");

		const approver =
			holder.id === this.id
				? { entry: THIS_MAC, keys: own.keys }
				: now.listed.find(({ id }) => id === holder.id);

		if (approver === undefined || holder.side !== "holder") {
			return { answer: "its approver" };
		}

		if (!sameKeys(holder.keys, approver.keys)) {
			return { answer: "its approver's keys" };
		}

		const transcript = await transcriptOf(both);

		if (
			!(await verified(
				approver.keys.approval,
				signature,
				approveBytes(transcript, this.id, number, agents),
			))
		) {
			return { answer: "its signature" };
		}

		const fault = await statementFault(joiner, "joiner", own.keys, knownOf(now.listed));

		if (fault !== undefined) {
			return { answer: `the new device: ${fault}` };
		}

		if (!(await signedByEach(joiner.keys, proof, proofBytes("joiner", transcript)))) {
			return { answer: "the new device's proof" };
		}

		const already = now.listed.find(({ id }) => id === joiner.id);

		if (already !== undefined) {
			return { answer: sameKeys(already.keys, joiner.keys) ? ALREADY : "other keys" };
		}

		if (now.listed.length >= MOST_LISTED) {
			return { answer: "the list is full" };
		}

		const entry: Entry = {
			entry: crypto.randomUUID(),
			id: joiner.id,
			kind: joiner.kind,
			name: joiner.name.normalize("NFC"),
			keys: joiner.keys,
			approvedAt: new Date(this.#time.date()).toISOString(),
			approvedBy: approver.entry,
			agents,
			agentsBy: approver.entry,
		};

		return { answer: "added", next: { listed: [...now.listed, entry] } };
	}

	/** Takes a grant: `entry` as it will stand, signed by whoever it says set its `agents`. */
	async grant(entry: Entry, number: string, signature: string): Promise<string> {
		if (!this.#use(number)) {
			return "its number";
		}

		const answer = await this.#change(async (now) =>
			this.#decideGrant(now, entry, number, signature),
		);

		await this.#tell();

		return answer;
	}

	async #decideGrant(
		now: Item | undefined,
		entry: Entry,
		number: string,
		signature: string,
	): Promise<Decided> {
		const notNow = this.#notNow(now);

		if (now === undefined || notNow !== undefined) {
			return { answer: notNow ?? "" };
		}

		const key =
			entry.agentsBy === THIS_MAC
				? this.device.approval.public
				: now.listed.find((one) => one.entry === entry.agentsBy)?.keys.approval;

		if (key === undefined) {
			return { answer: "its approver" };
		}

		const listed = now.listed.find((one) => one.entry === entry.entry);
		const shut = now.shutOut.find((one) => one.entry.entry === entry.entry);
		const approver = listed === undefined ? shut?.approver : approverOf(now.listed, listed);

		if (
			approver === undefined ||
			!(await verified(key, signature, grantBytes(this.id, number, entry, approver)))
		) {
			return { answer: "its signature" };
		}

		if (listed !== undefined) {
			if (AGENTS.indexOf(entry.agents) <= AGENTS.indexOf(listed.agents)) {
				return { answer: "nothing to raise" };
			}

			const { agents, agentsBy } = entry;

			return same(entry, { ...listed, agents, agentsBy })
				? {
						answer: "raised",
						next: { listed: now.listed.map((one) => (one === listed ? entry : one)) },
					}
				: { answer: "something else in it changed" };
		}

		const { agentsBy } = entry;

		if (shut === undefined || !same(entry, { ...shut.entry, approvedBy: agentsBy, agentsBy })) {
			return { answer: "something else in it changed" };
		}

		const keys = new Set(knownOf([entry]).map((one) => one.key));

		if (
			now.listed.some(({ id }) => id === entry.id) ||
			knownOf(now.listed).some((one) => keys.has(one.key))
		) {
			return { answer: "it is on the list by now" };
		}

		return now.listed.length >= MOST_LISTED
			? { answer: "the list is full" }
			: {
					answer: "let back in",
					next: {
						listed: [...now.listed, entry],
						shutOut: now.shutOut.filter((one) => one !== shut),
					},
				};
	}

	/** Lowers what a device's agents may do. It takes no signature, and whoever set it stays named. */
	async lower(entry: string, agents: Agents): Promise<string> {
		const answer = await this.#change(async (now) => {
			const listed = now?.listed.find((one) => one.entry === entry);

			return now === undefined ||
				listed === undefined ||
				AGENTS.indexOf(agents) >= AGENTS.indexOf(listed.agents)
				? { answer: "nothing to lower" }
				: {
						answer: "lowered",
						next: { listed: now.listed.map((one) => (one === listed ? { ...one, agents } : one)) },
					};
		});

		await this.#tell();

		return answer;
	}

	// --- the door -------------------------------------------------------------------------------------

	/** Whether the Mac slept since this was last asked. If it did, the service is asked anew. */
	#hasSlept(): boolean {
		const apart = this.#time.always() - this.#time.awake();

		if (apart - this.#slept < SLEPT) {
			return false;
		}

		this.#slept = apart;

		if (this.#loop !== undefined) {
			void this.#ask();
		}

		return true;
	}

	/**
	 * The entry behind a key, or why nothing passes. That Connect is on, that this Mac wasn't refused and
	 * that the key is on the list are read from storage each time.
	 */
	async #atTheDoor(key: string): Promise<{ readonly entry: string } | { readonly why: string }> {
		this.#hasSlept();

		if (this.#door !== "open") {
			return { why: this.#door };
		}

		const now = await this.#current();

		if (now === undefined) {
			return { why: UNREADABLE };
		}

		if (!this.on || now.refused) {
			this.#shut();

			return { why: "closed" };
		}

		const entry = now.listed.find(({ keys }) => keys.person === key || keys.machine === key)?.entry;

		return entry === undefined ? { why: "not listed" } : { entry };
	}

	/** Waits with the door, where it waits, and no longer than 15 seconds. Whether it stopped waiting. */
	async #waitWithTheDoor(): Promise<boolean> {
		this.#hasSlept();

		if (this.#door !== "waiting") {
			return true;
		}

		const over = this.#time.wait(USE_WAITS).then(() => true);

		while (this.#door === "waiting") {
			// oxlint-disable-next-line no-await-in-loop -- looks again each time the door changes
			if (await Promise.race([this.#turned.promise.then(() => false), over])) {
				return false;
			}
		}

		return true;
	}

	/**
	 * What a device that isn't let in hears. One whose key isn't on the list is told so, with this Mac's
	 * `seen`, by which it can tell that an old list is in use. An approval key on the list is told nothing.
	 */
	async #tellWhy(key: string, why: string): Promise<Barred> {
		const now = this.storage.read();

		if (why !== "not listed" || now === undefined) {
			return { why };
		}

		return now.listed.some(({ keys }) => keys.approval === key)
			? { why: "closed" }
			: { why, seen: await this.#seenOf(now) };
	}

	/**
	 * A device comes to the door, with the key its certificate has and the last `seen` this Mac gave it.
	 * An approval key is never taken here.
	 */
	async knock(key: string, given?: Seen): Promise<Visit | Barred> {
		const first = await this.#atTheDoor(key);

		if ("why" in first) {
			return this.#tellWhy(key, first.why);
		}

		if (given !== undefined && (await this.#isOurs(given)) && !(await this.#isUpTo(given))) {
			return { why: "closed" };
		}

		const now = this.storage.read();
		const seen = now === undefined ? undefined : await this.#seenOf(now);
		const there = await this.#atTheDoor(key);

		if ("why" in there || seen === undefined) {
			return this.#tellWhy(key, "why" in there ? there.why : "closed");
		}

		const visit = Symbol("visit");
		const { entry } = there;

		if ([...this.#visits.values()].filter((one) => one === entry).length >= MOST_VISITS) {
			return { why: `${MOST_VISITS} connections` };
		}

		this.#visits.set(visit, entry);

		/** Why nothing passes on this connection now, if so. */
		const barred = async (): Promise<string | undefined> => {
			if (!(await this.#waitWithTheDoor())) {
				this.#visits.delete(visit);
			}

			const still = await this.#atTheDoor(key);

			if ("entry" in still) {
				return this.#visits.has(visit) && still.entry === entry ? undefined : "closed";
			}

			if (still.why === "not listed") {
				this.#visits.delete(visit);
			}

			return still.why;
		};

		return {
			entry,
			seen,
			isOpen: () => this.#visits.has(visit),
			ask: async (answer) => (await barred()) ?? answer(),
			send: async () => (await barred()) === undefined,
		};
	}

	// --- pairing --------------------------------------------------------------------------------------

	/** Asks for the person's devices, and forgets each Mac that is gone, so no agent here reaches for it. */
	async refresh(): Promise<void> {
		const devices = await this.#service.devices();

		if (devices !== undefined) {
			this.macs.forgetGone(this.#service.store, devices);
		}
	}

	// --- its agents' calls to other Macs --------------------------------------------------------------

	/** An agent here calls another Mac: one kept under the service this Mac asks now, and that isn't gone. */
	async callFor(id: string): Promise<AgentCall | { readonly why: string }> {
		return this.macs.get(id)?.store === this.#service.store
			? this.#agents.call(id)
			: { why: "not a Mac of this account" };
	}

	/** The other Macs the service says there are, or nothing when it gave no good answer. */
	async #otherMacs(): Promise<ReadonlyArray<string> | undefined> {
		const service = this.#service;
		const { passes } = this.storage.read() ?? {};

		// The answers to its calls for a connection alone say which pass is good, so it waits for one.
		if (passes === undefined || passes.refused) {
			return undefined;
		}

		const called = await this.#call<OtherMacs>(async (at) =>
			service.macs(this.device, at, passes.pass),
		);

		if ("macs" in called) {
			return called.macs;
		}

		// Whatever call it makes, that answer says that this Mac was removed.
		if ("code" in called && UNKNOWN.has(called.code) && isSame(service, this.#service)) {
			await this.#refuse("The service doesn't know this Mac.");

			if (this.#loop !== undefined) {
				void this.#ask();
			}
		}

		return undefined;
	}

	/** Who this Mac is in a window. The daemon adds the machine key's part of a proof. */
	get self(): Self {
		return {
			device: this.device,
			known: () => [...knownOf(this.listed), ...this.macs.known()],
			prove: async (side, both) => this.#prove(side, both),
			keep: (macs, store) => {
				this.macs.keep(macs, store);
			},
		};
	}

	async #prove(side: "holder" | "joiner", both: Both) {
		const { keys } = both[side].statement;

		if (!sameKeys(keys, statementOf(this.device, side).keys)) {
			throw new Error("These aren't this Mac's keys.");
		}

		return signEach(this.device, proofBytes(side, await transcriptOf(both)));
	}

	/** Opens a window, to add a device to each of `targets`. At most 5 in an hour. */
	async hold(targets: ReadonlyArray<Target> = [this], agents: Agents = "no"): Promise<Holding> {
		return openWindow(this.self, this.#service, this.#time, this.#windows, targets, agents);
	}

	/** Joins a window that is open, as a Mac being added to others. */
	async join(window: string): Promise<Joining> {
		return joinWindow(this.self, this.#service, window);
	}
}

/**
 * Whether as many different orders have been carried out on a connection as its first `seen` said wait,
 * counting `order` as one of them. Never, if it didn't say.
 */
const isAllCarriedOut = ({ waiting, carried }: Connection, order?: string) =>
	waiting !== undefined &&
	new Set([...carried, ...(order === undefined ? [] : [order])]).size >= waiting;

/** Whether a call came to no answer at all. A 5xx is none either, whoever it came from. */
const isSilence = (answer: Called | Registered) =>
	"silent" in answer || ("status" in answer && answer.status >= 500);

/** What a move leaves behind: the version that turned Connect off, and what the old service is owed. */
interface Left {
	readonly print: string;
	readonly owed: ReadonlyArray<Owed>;
}

/** Whether two are the same passes, so that there is nothing to write. */
const isSamePasses = (one: Passes | undefined, other: Passes | undefined) =>
	one?.pass === other?.pass && one?.newer === other?.newer && one?.refused === other?.refused;

/** Whether some service is still owed the version with this print. */
const isOwed = ({ owed }: Stored, print: string) => owed.some(({ seen }) => seen.print === print);

/** Whether a `seen` of this Mac's is that version, or a newer one. */
const isAtLeast = (seen: Seen, owed: Seen) =>
	seen.print === owed.print || seen.number > owed.number;

/**
 * The next `seen` a service gives, passing over all else it says, or that it doesn't know this Mac.
 * Nothing when the connection ended, or `over` came first. `hadFirst` says whether one has come before.
 */
const nextSeen = async (
	line: Line,
	over: Promise<undefined>,
	hadFirst: boolean,
): Promise<{ readonly seen?: Seen; readonly pass?: string } | "unknown" | undefined> => {
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- one message after another
		const heard = await Promise.race([line.next(), over]);

		if (heard === undefined || "closed" in heard) {
			return heard?.closed === 4006 ? "unknown" : undefined;
		}

		const message = heard.said === "pong" ? "unknown" : readFromService(heard.said, hadFirst);

		if (message === undefined) {
			return undefined;
		}

		if (message !== "unknown" && message.type === "seen") {
			return message;
		}
	}
};

/** The print of the `seen` the service holds, named only when it holds one. */
const heldIn = ({ holds }: Connection) => (holds === undefined ? {} : { held: holds.print });

/** Whether two entries are the same in everything that is signed. */
const same = (a: Entry, b: Entry) => b64u(entryField(a)) === b64u(entryField(b));
