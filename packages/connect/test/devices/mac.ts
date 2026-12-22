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
import { isBefore, readList } from "./allowed.ts";
import type { Served, Shelf, SignedList } from "./allowed.ts";
import { ALG, b64u, randomBytes } from "./keys.ts";
import type { Called, Heard, Line, OtherMacs, Registered, Service, Time } from "./lines.ts";
import {
	isPublicKey,
	isSeen,
	isSignatures,
	isStatement,
	readFromService,
	saysOneWaits,
} from "./messages.ts";
import type { FromService, Removal } from "./messages.ts";
import { joinWindow, Macs, openWindow } from "./pairing.ts";
import type { Answered, Approval, Holding, Joining, Self, Target } from "./pairing.ts";
import {
	approveBytes,
	askedIn,
	entryField,
	grantBytes,
	idOf,
	idsOf,
	isSameAsked,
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
import type { Agents, Both, Entry, Grant, OnList, Removing } from "./signed.ts";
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
import { Silence, SILENT_FOR } from "./silence.ts";
import { HELD, Waits } from "./waits.ts";
import type { Ended } from "./waits.ts";

const SECOND = 1000;

/**
 * How long after it started a daemon makes its first call. A call is newer by the second it was signed
 * in, so one that somebody held back from the daemon before this one is never as new.
 */
export const FIRST_CALL = SECOND;

const NUMBER_LASTS = 120 * SECOND;

/** The random bytes of its own that each version of the list has in its print. */
const newSalt = () => b64u(randomBytes(32));

/** How long a service this Mac leaves has to hear so. */
const TOLD_IN = 10 * SECOND;

/** How long a use on an open connection waits with the door, and a new connection for a call of its own. */
const USE_WAITS = 25 * SECOND;

/** How long a connection may wait for the next order the service said there is. */
const ORDERS_WAIT = 60 * SECOND;

const REFUSED_FOR = 3600 * SECOND;

/** How long a call for a connection may go without its first `seen` before it is given up. */
const CALL_TAKES = 30 * SECOND;

/** How often a new signed list is asked for, and from when before its end the person is told. */
const LIST_EVERY = 3600 * SECOND;

const LIST_WARNS = 14 * 24 * LIST_EVERY;

const PING_EVERY = 30 * SECOND;

/** This many pings with no answer mean that the connection to the service is lost. */
const PINGS_LOST = 2;

const MOST_LISTED = 64;

/** How many services this Mac has left may be owed word of it at once. */
const MOST_OWED = 4;

const VERSION = "0.12.2";

/** How often a `state` is said for the service to give its `seen` back, as it answers with the one before. */
const TOLD_TWICE = 2;

/** How many connections one device may have open. */
const MOST_VISITS = 32;
const TOO_MANY = { why: `${MOST_VISITS} connections` };

/** How far the two clocks part before the Mac has slept, and not merely read one after the other. */
const SLEPT = SECOND;

const PASS_INVALID = "pass.invalid";

const CLOCK = "signature.clock";

/** The codes after which only a first `seen` opens the door, and what the app says of each. */
const FAULTS = new Map([
	[4005, "The service couldn't read what this Mac said."],
	[4009, "This Mac said too much to the service."],
]);

/** The service doesn't know this Mac: it was removed, or its store was lost or never made. */
const UNKNOWN = new Set(["mac.unknown", "account.deleted", "not_found"]);

const AGENTS: ReadonlyArray<Agents> = ["no", "list", "read"];

type SeenMessage = Extract<FromService, { readonly type: "seen" }>;

/** What asking the service came to. With no pass it isn't asked at all. */
type Asked = "known" | "unknown" | "silence" | "another answer" | "no pass" | "over";

/** One question to the service, whose answer the door waits for. */
interface Asking {
	readonly answer: (asked: Asked) => void;
}

/** A call for a connection that is out. */
interface Out {
	/** Which of this daemon's calls it is, counted from the first. */
	readonly made: number;

	/** When it was made, on the clock that stands still in sleep. */
	readonly began: number;

	/** Whether it has been out for 10 seconds, so it may be given up for a device that waits. */
	isLong: boolean;

	/** Resolved when it is given up. */
	readonly over: Promise<undefined>;
	readonly giveUp: () => void;
}

/** A new connection of a listed device, held until a call of its own has got nothing. */
interface Waiter {
	readonly entry: string;

	/** The last call made before it came: only a later one is its own. */
	readonly after: number;
}

const UNREADABLE = "storage can't be read";

const ALREADY = "already listed";

const BEHIND = "the list was an old one";

const CHANGED = "the list changed meanwhile";

const NOT_APPROVED = "not approved";

const NOT_CARRIED_OUT = "A removal couldn't be carried out on this Mac.";
const NOT_STORED = "What the service said couldn't be stored on this Mac.";
const NEVER_SIGNED = "The service gave something this Mac never signed.";
const LOST = "The service lost what this Mac told it.";
const TOOK_OVER = "Another copy of Loopback took over.";
const REMOVED = "This Mac was removed.";
const NOT_LATELY = "Loopback's service hasn't accepted this Mac in the last 24 hours.";

/** What an approval or a grant comes to when anything was removed while it was on its way. */
const REMOVED_MEANWHILE = "something was removed meanwhile, so it has to be approved again";

/** What a signed list is whose number is below one this Mac took. */
const AN_OLDER_ONE = "an older list";

const AN_OLD_LIST = "The list on this Mac was an old one.";

/** What one try at telling a service this Mac has left came to, and the code that ended it. */
interface Told {
	readonly hasHeard: boolean;
	readonly code?: number;
}

type Beside =
	| "answers"
	| "expecting"
	| "listNumber"
	| "owed"
	| "owes"
	| "passes"
	| "refused"
	| "registeredAs";

/** What a change to the list comes to: what it answers, and the list to write, if it changes. */
interface Decided {
	readonly answer: string;
	readonly next?: Partial<Omit<Stored, "number" | "print" | "past">>;

	/** What to write beside the list, which stays the version it is. */
	readonly beside?: Partial<Pick<Stored, Beside>>;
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

	/** Where the door waits for the service: since when, by this Mac's date. */
	readonly since?: string;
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
	/** The service it is to, and the run of the daemon that made it. */
	readonly where: Where;
	readonly run: symbol;
	readonly line: Line;

	/** Whether anything but a `pong` was read on it. */
	hadFirst: boolean;

	/** Whether its first `seen` has come, and was accepted. */
	started: boolean;

	/** The orders that its first `seen` said wait, once that was accepted. */
	waiting: ReadonlyArray<string> | undefined;

	/** Every order that came on it. */
	readonly came: Set<string>;

	/** The orders carried out on it. */
	readonly carried: Set<string>;

	/** The pass it was opened with. */
	readonly pass: string;

	/** Which of this daemon's calls for a connection made it, counted from the first. */
	readonly made: number;

	/** The code it ended with, if it did. */
	code: number | undefined;

	/** Whether this Mac left it, as it couldn't open the door any more. */
	isLeft: boolean;

	/** Since when nothing has kept the door shut on it, on the clock that stands still in sleep. */
	freeSince: number | undefined;

	/** The `seen` the service last gave on it or kept: none if that was empty. */
	holds: Pick<Seen, "number" | "print"> | undefined;

	/** The print each message it hasn't answered yet was sent with, and the removal it answers. */
	readonly unanswered: Array<{
		readonly held: string | undefined;
		readonly asked: Removing | undefined;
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

	/** Where the last signed list is kept. */
	readonly shelf: Shelf;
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

	/** Since when the door has waited for the service, by this Mac's date. */
	#waitsSince = "";

	/** Orders answered, oldest first. */
	readonly carriedOut: Array<string> = [];

	readonly #builtIn: Service;
	readonly #reachable: Array<Service>;
	readonly #time: Time;

	// All from here on is memory, gone when the daemon stops.
	#memory: Pick<Stored, "number" | "print"> | undefined;
	readonly #given = new Map<string, number>();

	/** Until when each holds, and which keys were in storage as it was given out. */
	readonly #numbers = new Map<
		string,
		{ readonly until: number; readonly keys: string | undefined }
	>();

	readonly #windows: Array<number> = [];
	#signed: Seen | undefined;
	#registration: Registration | undefined;

	/** The service this Mac asks, as storage last said it. */
	#asks: Service;

	/** The last `seen` that service gave. */
	#gave: Seen | undefined;

	/** Made anew when the daemon stops, so that what it was doing ends. */
	#run = Symbol("run");

	/** Resolved, and made anew, when the waits between tries start from the beginning. */
	#again = Promise.withResolvers<void>();

	/** The passes the app said, until a call with each was accepted or refused, by service and store. */
	readonly #said = new Map<string, string>();
	readonly #shelf: Shelf;

	/** The last good signed list, once it was read. */
	#allowed: SignedList | undefined;
	#reading: Promise<void> | undefined;
	#isKeepingList = false;

	/** Whether the last time a new list was asked for brought none. */
	#noNewList = false;

	/** The services this Mac has left that are being told so, by the print of what each is owed. */
	readonly #telling = new Set<string>();
	readonly #agents: AgentCalls;
	#door: Door = "closed";

	/** Resolved, and made anew, each time the door changes. */
	#turned = Promise.withResolvers<void>();

	/** Every open connection through the door, and the entry it is of. */
	readonly #visits = new Map<symbol, string>();
	#connection: Connection | undefined;
	#loop: symbol | undefined;

	/** Whether this Mac connects only to tell its service that Connect is off here, with the door closed. */
	#tells = false;
	#asking: Asking | undefined;

	/** The call that is out, until it has come to anything. */
	#out: Out | undefined;

	/** When the last call was made, on the clock that stands still in sleep. */
	#calledAt = 0;

	/** The last call that got nothing for as long as it takes to open the door. */
	#gotNothing = 0;

	/** Whether the last call was refused because of the time, so it was made again at once. */
	#isCorrected = false;
	readonly #silence: Silence;

	/** Whether silence opened the door that is open. */
	#bySilence = false;
	readonly #waiters = new Set<Waiter>();

	/** Resolved, and made anew, when a device waits for a call of its own. */
	#wanted = Promise.withResolvers<void>();
	#network = true;

	/** How often anything was removed, so that an approval can tell that it was while it was on its way. */
	#removals = 0;
	#ahead = 0;
	#refusedSince: number | undefined;
	#slept = 0;

	/** When this daemon started. */
	readonly #since: number;
	#tookOver = false;

	// What keeps the door shut, once heard. Each is held by itself, and nothing but its own end ends it: not
	// silence, a lost connection, a write that fails, or Connect being turned off and on.

	/**
	 * Whether a removal waits. It ends with as many orders as were said to wait, a later `seen` that says
	 * none does, or an emptied list.
	 */
	#waits = false;

	/** The version this Mac's list is behind, until the list could be emptied. No `seen` ends it. */
	#behind: Pick<Seen, "number" | "print"> | undefined;
	#isEmptying = false;

	/**
	 * Anything else, and how many connections this daemon had made when it heard it: only a first `seen`
	 * accepted on a later one ends it.
	 */
	#shutFor: { readonly why: string; readonly made: number } | undefined;

	/** How many calls for a connection this daemon has made. */
	#made = 0;

	/** The waits between the tries at the service it asks. */
	readonly #tries: Waits;

	/** One for each call this daemon made for a connection. */
	readonly #nonces = new Set<string>();

	constructor({ device, service, reachable, time, shelf, storage, macs }: MacSetup) {
		this.device = device;
		this.storage = storage ?? new ProtectedStorage();
		this.macs = macs ?? new Macs();
		this.#builtIn = service;
		this.#reachable = reachable ?? [service];
		this.#asks = service;
		this.#time = time;
		this.#tries = new Waits(time);
		this.#shelf = shelf;
		this.#silence = new Silence(time);
		this.#agents = new AgentCalls(time, async () => this.#otherMacs());
		this.#slept = time.always() - time.awake();
		this.#since = time.awake();
	}

	/** What another daemon of this Mac would start with, but for its storage. */
	get setup(): MacSetup {
		return {
			device: this.device,
			service: this.#builtIn,
			reachable: this.#reachable,
			time: this.#time,
			shelf: this.#shelf,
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

	/** What kind its keys are. */
	readonly alg = ALG;

	get door(): Door {
		return this.#stopped === undefined ? this.#door : "closed";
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
		void this.#keepListNew();
		this.#tellLeft();

		if (this.on) {
			return this.#ask();
		}

		this.#tellIfOwed();
		await this.#readKept();

		return "over";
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
		return new Mac({
			...this.setup,
			storage: new ProtectedStorage(this.storage.copy(), this.storage.keys),
		});
	}

	/**
	 * The person turns Connect on at this Mac, with a finger: the app signs a number of the daemon's, with
	 * the service in it. Another one than this Mac asks now is a move. With `tellLater` the person goes on
	 * although the old one can't be told. The first time, and in the one press that adds this Mac to another,
	 * the app has said that nobody can reach it yet, so it signs `empty`.
	 */
	async turnOn(to = this.#service, tellLater = false, list = this.#firstOr()): Promise<string> {
		const number = this.freshNumber();

		const signature = await this.device.approval.sign(
			onBytes(this.id, number, to.address, to.store, list),
		);

		// Its first keys are made for this press, and put into storage only once the finger was given.
		const before = this.storage.keys;
		this.storage.keys ??= this.id;
		const answer = await this.turnOnWith(number, signature, list, to, tellLater);

		if ((answer === NOT_APPROVED || answer === CHANGED) && this.storage.read() === undefined) {
			this.storage.keys = before;
		}

		return answer;
	}

	/** What the app signs of the list where the press isn't the one that adds this Mac to another. */
	#firstOr(): OnList {
		const { keys } = this.storage;
		const isFirst = this.storage.read() === undefined && keys === undefined;

		return isFirst && this.macs.all.length === 0 ? "empty" : "any";
	}

	/**
	 * Whether nobody can reach this Mac once Connect is on, and it reaches no other: nothing is stored, or
	 * only what is for this same service and store, with nobody on the list and nobody shut out. `keys` were
	 * in storage before this press. Without an item they are what is left of an earlier one.
	 */
	#isEmpty(now: Stored | undefined, to: Service, keys: string | undefined): boolean {
		return (
			this.macs.all.length === 0 &&
			(now === undefined
				? keys === undefined
				: isSame(now, to) && now.listed.length === 0 && now.shutOut.length === 0)
		);
	}

	/** The daemon's part of turning Connect on. */
	async turnOnWith(
		number: string,
		signature: string,
		list: OnList,
		to = this.#service,
		tellLater = false,
	): Promise<string> {
		const bytes = onBytes(this.id, number, to.address, to.store, list);
		const keys = this.#numbers.get(number)?.keys;

		if (!this.#use(number) || !(await verified(this.device.approval.public, signature, bytes))) {
			return NOT_APPROVED;
		}

		// Asked again in each write below, as the list can change until then.
		const fits = (now: Stored | undefined) => list !== "empty" || this.#isEmpty(now, to, keys);

		if (!fits(this.storage.read())) {
			return CHANGED;
		}

		if (!this.#reachable.some((one) => isSame(one, to))) {
			this.#reachable.push(to);
		}

		// A copy that another took over from stays off until it is started again.
		if (this.#tookOver) {
			return "over";
		}

		await this.#readKept();
		void this.#keepListNew();
		const { item: now, wasBehind } = await this.#look();

		if (wasBehind) {
			return BEHIND;
		}

		if (now !== undefined && !isSame(now, to)) {
			return this.#move(now, to, tellLater);
		}

		if (now === undefined || !this.#isRegistered(now)) {
			return this.#register(to, fits);
		}

		// The service will be told again what this Mac has, so it is no longer owed the rest.
		const turned = await this.#change(async (item) => {
			if (!fits(item)) {
				return { answer: CHANGED };
			}

			return item?.on === false
				? { answer: "on", next: { on: true, owes: false } }
				: { answer: "on already" };
		});

		return turned === CHANGED ? turned : this.#ask();
	}

	/**
	 * Whether the service accepted this Mac with the machine key it has now, and hasn't refused it or its
	 * pass since. Without a pass it can make no call, so it isn't registered either.
	 */
	#isRegistered(now: Item): boolean {
		return (
			!now.refused &&
			now.registeredAs === this.id &&
			(this.#said.has(whereIn(now)) || !isWanted(now.passes))
		);
	}

	/** Turns Connect off, which takes nothing. The service is given that version before the connection ends. */
	async turnOff(why?: string): Promise<string> {
		const answer = await this.#off(why);
		this.#tellIfOwed();

		return answer;
	}

	async #off(why?: string): Promise<string> {
		this.why = why;
		this.#silence.isAcceptedNoMore();
		this.#shut();
		this.#agents.forget();

		const answer = await this.#change(async (now) =>
			now?.on === true
				? { answer: "off", next: { on: false, owes: !now.refused } }
				: { answer: "off already" },
		);

		if (answer === "off" && this.#connection?.started === true) {
			await this.#sayState(this.#connection);
		}

		if (answer !== BEHIND) {
			this.#leave();
		}

		return answer;
	}

	/** The Mac lost its network, or has one again. */
	networkIs(up: boolean): void {
		this.#network = up;
		this.#silence.ends();

		if (up) {
			this.#startOver();
		}
	}

	/** A new connection, which this daemon opened itself. */
	reconnect(): void {
		void this.#ask();
	}

	/** It slept, or has a network again: every wait starts from the beginning, and it connects anew. */
	#startOver(): void {
		this.#silence.ends();
		this.#tries.again();
		this.#again.resolve();
		this.#again = Promise.withResolvers();

		if (this.#tells) {
			this.#tellHere();
		} else if (this.#loop !== undefined) {
			void this.#ask();
		}
	}

	/**
	 * Registers this Mac. Its list is emptied, with those shut out, in the write that says an empty `seen`
	 * is now expected, and only then is anything signed. A registration whose answer was lost is sent again
	 * as it was. For a move, `left` is the version that turned Connect off at the old service, and what that
	 * service is owed, if anything: the write that changes the service is this one.
	 */
	async #register(
		to: Service,
		fits: (now: Stored | undefined) => boolean,
		left?: Left,
	): Promise<string> {
		this.#leave();
		this.#shut();

		if (this.#registration === undefined || left !== undefined) {
			const emptied = await this.#change(async (now) =>
				!fits(now) || (left !== undefined && now?.print !== left.print)
					? { answer: CHANGED }
					: {
							answer: "emptied",
							next: {
								address: to.address,
								store: to.store,
								listed: [],
								shutOut: [],
								expecting: (now?.number ?? 0) + 1,
								on: true,
								owes: false,
								// The same Mac in the same store always has the same pass.
								passes: now?.owed.find((one) => isSame(one, to))?.passes,
								registeredAs: undefined,
								...(left !== undefined && { answers: [], owed: left.owed }),
							},
						},
			);

			if (emptied !== "emptied") {
				return emptied;
			}

			this.#waits = false;

			if (left !== undefined) {
				this.#refusedSince = undefined;
				this.#gave = undefined;
				this.#agents.forget();
				this.#tellLeft();
			}

			this.#said.delete(whereIn(to));

			this.#registration = await registrationOf(this.device, to.store);
		}

		const registration = this.#registration;

		// Otherwise the service would still hold a `seen` from before, which the new, empty list is behind.
		const devices = await to.devices();

		if (devices?.some(({ id, leaving }) => id === this.id && !leaving) === true) {
			await to.remove(this.id);
		}

		let answer = await to.register(registration);

		// Whatever the service has under this id, it goes first.
		if ("code" in answer && answer.code === "device.exists") {
			await to.remove(this.id);
			answer = await to.register(registration);
		}

		if (isLost(answer)) {
			this.why = "The service didn't answer.";

			return "silence";
		}

		this.#registration = undefined;

		if (!("done" in answer)) {
			this.why = "The service didn't take this Mac.";

			return "another answer";
		}

		if (answer.pass !== undefined) {
			this.#said.set(whereIn(to), answer.pass);
		}

		const accepted = await this.#mark({ refused: false, registeredAs: this.id });

		if (!accepted) {
			return UNREADABLE;
		}

		return this.#ask();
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

	#at(where: Where): Service {
		const there = this.#reachable.find((one) => isSame(one, where));

		if (there === undefined) {
			throw new Error("Nothing answers at that address.");
		}

		return there;
	}

	/**
	 * The service a move to `to` would give up telling, if the one this Mac uses now can't be told either.
	 * The app names it before the person chooses to go on.
	 */
	letsGo(to: Where): Where | undefined {
		const now = this.storage.read();

		return (
			now && afterLeaving<Where>(now.owed, now, isOwedOnceLeft(now) ? now : undefined, to).gone
		);
	}

	/**
	 * Moves to another service, or another person's store. Connect is turned off at the old one, and it
	 * goes on once that one has given back the `seen` of it. Otherwise it stops there, with nothing moved,
	 * unless the person said to go on all the same. A fifth that is owed has the oldest of them let go.
	 */
	async #move(now: Item, to: Service, tellLater: boolean): Promise<string> {
		const { address, store } = now;
		const goes = this.letsGo(to);
		const off = await this.#off("Connect is being moved.");
		const before = await this.#current();

		if (off === BEHIND || before === undefined) {
			return off === BEHIND ? BEHIND : UNREADABLE;
		}

		if (before.owes) {
			const mine = this.#begin(true);
			await Promise.race([this.#connect(mine), this.#time.wait(TOLD_IN)]);
			this.#leave();
		}

		const then = await this.#current();

		if (then === undefined) {
			return UNREADABLE;
		}

		// What the service said there may have shown the list to be an old one.
		if (then.print !== before.print && !then.refused) {
			return BEHIND;
		}

		const earlier = then.owed.find((one) => isSame(one, then));
		const gave = this.#gave ?? earlier?.gave;

		const left: Owed = {
			address,
			store,
			...(gave !== undefined && { gave }),
			seen: await this.#seenOf(then),
			leftAt: earlier?.leftAt ?? new Date(this.#time.date()).toISOString(),
			passes: then.passes ?? earlier?.passes,
		};

		// One that was told of it all is owed nothing more.
		const isOwed = then.owes || (then.refused && isOwedOnceLeft(then));
		const { owed, gone } = afterLeaving(then.owed, then, isOwed ? left : undefined, to);

		if ((then.owes || gone !== undefined) && !tellLater) {
			this.why =
				"The service this Mac uses now can't be told that Connect is off." +
				(goes === undefined ? "" : ` The one at ${goes.address} would never be told either.`);

			this.#tellIfOwed();

			return "the old service hasn't heard";
		}

		return this.#register(to, () => true, { print: then.print, owed });
	}

	/** Tells the service this Mac asks that Connect is off here, if it hasn't given that `seen` back. */
	#tellIfOwed(later = true): void {
		if (this.storage.read()?.owes === true && !this.on && !this.#tookOver && !this.#tells) {
			this.#tellHere(later);
		}
	}

	/**
	 * Connects to the service this Mac asks, although Connect is off, until that has given its `seen` back.
	 * What it says means the same as at any time, but the door stays closed, and no order is carried out.
	 */
	#tellHere(later = false): void {
		this.#leave();
		void this.#keepConnected(true, later);
	}

	/** Goes on telling each service this Mac has left. */
	#tellLeft(): void {
		for (const { seen } of this.storage.read()?.owed ?? []) {
			void this.#keepTelling(seen.print);
		}
	}

	/** Tells one until it has heard, waiting longer each time, for as long as it is owed that. */
	async #keepTelling(print: string): Promise<void> {
		const run = this.#run;

		if (this.#telling.has(print)) {
			return;
		}

		this.#telling.add(print);
		const waits = new Waits(this.#time);

		for (let code: number | undefined; ;) {
			const { promise: again } = this.#again;

			// oxlint-disable-next-line no-await-in-loop -- one try after another
			const isOver = await Promise.race([
				this.#time.wait(waits.next({ code })).then(() => true),
				again.then(() => false),
			]);

			this.#hasSlept();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const now = this.#run === run ? await this.#current() : undefined;
			const left = now?.owed.find(({ seen }) => seen.print === print);

			// One that can't be read now may be later. A copy that another took over from stays quiet.
			if (this.#run !== run || this.#tookOver || (now !== undefined && left === undefined)) {
				break;
			}

			if (!isOver) {
				waits.again();
			} else if (
				now !== undefined &&
				left !== undefined &&
				this.#network &&
				!this.#isConnectingTo(now, left)
			) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				const told = await this.#tellOff(left);
				code = told.code;

				if (told.hasHeard) {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#settle(({ seen }) => seen.print !== print);
				}
			}
		}

		this.#telling.delete(print);
	}

	/**
	 * Whether a service this Mac left is the one it asks again, and has a connection from it or a
	 * registration under way. It is told nothing beside that, and stays owed until it has accepted this Mac.
	 */
	#isConnectingTo(now: Item, left: Owed): boolean {
		return isSame(now, left) && (this.#loop !== undefined || this.#registration !== undefined);
	}

	/** Keeps only those of the services that are owed word of which `stays` is true. */
	async #settle(stays: (owed: Owed) => boolean): Promise<void> {
		await this.#change(async (now) =>
			now === undefined
				? { answer: UNREADABLE }
				: { answer: "heard", beside: { owed: now.owed.filter(stays) } },
		);
	}

	/**
	 * Tells a service this Mac has left that Connect is off there. It has heard once it gives that `seen`
	 * back, or a newer one, or doesn't know this Mac. Nothing else it says counts: it opens no door, and
	 * changes no list. One that refuses the pass hasn't heard, as that may be good again later.
	 */
	async #tellOff(left: Owed): Promise<Told> {
		const pass = this.#passFor(left);

		if (pass === undefined) {
			return { hasHeard: false };
		}

		const over = this.#time.wait(TOLD_IN).then(() => undefined);
		const service = this.#at(left);

		const called = await this.#call<never>(async (at) => this.#open(service, pass, over, at));

		if (!("line" in called)) {
			if ("code" in called && called.code === PASS_INVALID) {
				await this.#passRefused(left, pass);
			}

			return { hasHeard: "code" in called && UNKNOWN.has(called.code) };
		}

		const { line } = called;

		/** Says it once more, naming what the service holds. */
		const say = (held: string | undefined): void => {
			const state: StateMessage = {
				type: "state",
				doing: "awake",
				version: VERSION,
				seen: left.seen,
				...(held !== undefined && { held }),
			};

			line.say(JSON.stringify(state));
		};

		try {
			for (let n = 0; n <= TOLD_TWICE; n += 1) {
				// oxlint-disable-next-line no-await-in-loop -- one message after another
				const { seen, pass: newer, end, isOurs } = await this.#nextOf(line, over, n > 0);

				if (end !== undefined || !isOurs) {
					return { hasHeard: end?.code === 4006, ...end };
				}

				if (n === 0) {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#passAccepted(left, pass, newer);
				}

				if (seen !== undefined && isAtLeast(seen, left.seen)) {
					return { hasHeard: true };
				}

				// It answers each with what it held before. So it is told twice, and then gives this one back.
				if (n === 0) {
					say(seen?.print);
					say(left.seen.print);
				}
			}

			return { hasHeard: false };
		} finally {
			line.close();
		}
	}

	/** Calls a service for a connection, and gives it up when `over` comes first: a late one is closed. */
	async #open(
		service: Service,
		pass: string,
		over: Promise<undefined>,
		at: number,
	): Promise<Called> {
		const nonce = b64u(randomBytes(16));
		this.#nonces.add(nonce);
		const calling = service.live(this.device, at, nonce, pass);
		const called = await Promise.race([calling, over]);

		if (called === undefined) {
			void calling.then(async (late) => this.#calledLate(late, service, pass));
		}

		return called ?? { silent: true };
	}

	/**
	 * What a call came to that this Mac had given up. It opens nothing and ends no silence, but a refusal
	 * of this Mac or its pass still keeps the door shut.
	 */
	async #calledLate(late: Called, service: Where, pass: string): Promise<void> {
		if ("line" in late) {
			late.line.close();
		} else if (
			"code" in late &&
			(UNKNOWN.has(late.code) || late.code === PASS_INVALID) &&
			this.#stillCounts({ run: this.#run, where: service })
		) {
			await this.#turnedAway(late, service, pass);
		}
	}

	/** The next `seen` a service this Mac has left gives, and whether this Mac signed it, if it is one. */
	async #nextOf(line: Line, over: Promise<undefined>, hadFirst: boolean) {
		const next = await nextSeen(line, over, hadFirst);

		return { ...next, isOurs: next.seen === undefined || (await this.#isOurs(next.seen)) };
	}

	// --- its pass at a service ------------------------------------------------------------------------

	/** The services this Mac needs a pass for, which only its app can fetch. */
	get needsPass(): ReadonlyArray<Where> {
		const now = this.storage.read();

		return now === undefined
			? []
			: [...(now.on || now.owes ? [now] : []), ...now.owed].flatMap(({ address, store, passes }) =>
					isWanted(passes) && !this.#said.has(whereIn({ address, store }))
						? [{ address, store }]
						: [],
				);
	}

	/**
	 * The app says that a service accepted this Mac, and the pass it gave. It is taken only where there is
	 * none, or the one there is was refused, and is stored once a call with it was accepted.
	 */
	async registered(where: Where, pass: string): Promise<string> {
		const now = await this.#current();

		if (now === undefined) {
			return UNREADABLE;
		}

		const here = isSame(now, where);
		const there = here ? now : now.owed.find((one) => isSame(one, where));

		if (there === undefined) {
			return "not a service of this Mac's";
		}

		if (!isWanted(there.passes)) {
			return "it has one";
		}

		// Nothing is said to a service from signing a registration until that was accepted.
		if (here && this.#registration !== undefined) {
			return "it is registering";
		}

		this.#said.set(whereIn(where), pass);

		if (!here) {
			this.#again.resolve();
			this.#again = Promise.withResolvers();
		} else if (this.on) {
			void this.#ask();
		} else if (now.owes) {
			this.#tellHere();
		}

		return "taken";
	}

	#passFor(where: Where): string | undefined {
		return this.#said.get(whereIn(where)) ?? nextPass(passesAt(this.storage.read(), where));
	}

	/** A call to a service this Mac has left was accepted with `pass`, and may have brought a newer one. */
	async #passAccepted(where: Where, pass: string, newer?: string): Promise<void> {
		await this.#keepPasses(where, () => passAccepted(pass, newer));
		this.#said.delete(whereIn(where));
	}

	async #passRefused(where: Where, pass: string): Promise<void> {
		if (this.#said.get(whereIn(where)) === pass) {
			this.#said.delete(whereIn(where));
		} else {
			await this.#keepPasses(where, (kept) => passRefused(kept, pass));
		}
	}

	async #keepPasses(
		where: Where,
		next: (kept: Passes | undefined) => Passes | undefined,
	): Promise<void> {
		await this.#change(async (now) => {
			const kept = passesAt(now, where);
			const passes = next(kept);

			if (now === undefined || isSamePasses(passes, kept)) {
				return { answer: "as it was" };
			}

			return {
				answer: "kept",
				beside: isSame(now, where)
					? { passes }
					: { owed: now.owed.map((one) => (isSame(one, where) ? { ...one, passes } : one)) },
			};
		});
	}

	// --- the signed list ------------------------------------------------------------------------------

	/**
	 * Why Connect stops on this Mac, if it does: nobody is let in, nothing is paired, and no agent here
	 * calls another Mac. Its connection to the service stays, as the service can only take access away.
	 */
	get #stopped(): string | undefined {
		const list = this.#allowed;

		if (list === undefined || list.number < (this.storage.read()?.listNumber ?? 0)) {
			return "This Mac has no signed list yet.";
		}

		if (Date.parse(list.ends) <= this.#time.date()) {
			return "The signed list on this Mac has ended.";
		}

		return isBefore(VERSION, list.lowest) ? "This Loopback is too old for Connect." : undefined;
	}

	/** Why Connect is stopped, as the app says it. It starts again by itself with a good list. */
	get stopped(): string | undefined {
		return this.#stopped;
	}

	/** Whether the person is told that the list ends soon, and that no new one came. */
	get listEndsSoon(): boolean {
		return (
			this.#noNewList &&
			this.#allowed !== undefined &&
			Date.parse(this.#allowed.ends) - this.#time.date() <= LIST_WARNS
		);
	}

	/** Ends every connection to a device or another Mac while Connect is stopped. Whether it is. */
	#endIfStopped(): boolean {
		if (this.#stopped === undefined) {
			return false;
		}

		this.#visits.clear();
		this.#agents.end();

		return true;
	}

	/** Reads the list this Mac kept, once, and stores its number if that is above the one stored. */
	async #readKept(): Promise<void> {
		this.#reading ??= (async () => {
			const { kept } = this.#shelf;
			const list = kept && (await readList(kept, this.#shelf.keys));

			if (list !== undefined && (this.storage.read()?.listNumber ?? list.number) < list.number) {
				await this.#mark({ listNumber: list.number });
			}

			this.#allowed ??= list;
		})();

		await this.#reading;
	}

	/** Asks for a new list at once and then every hour, while the daemon runs. */
	async #keepListNew(): Promise<void> {
		if (this.#isKeepingList) {
			return;
		}

		this.#isKeepingList = true;

		const run = this.#run;
		await this.#readKept();

		while (this.#run === run) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const served = await this.#shelf.ask();
			// oxlint-disable-next-line no-await-in-loop -- as above
			this.#noNewList = served === undefined || (await this.takeList(served)) !== "taken";
			this.#endIfStopped();
			// oxlint-disable-next-line no-await-in-loop -- as above
			await this.#time.wait(LIST_EVERY);
		}
	}

	/** Takes a signed list, whose number is stored before the list itself is. */
	async takeList(served: Served): Promise<string> {
		const list = await readList(served, this.#shelf.keys);

		if (list === undefined) {
			return "not a list of ours";
		}

		if (Date.parse(list.ends) <= this.#time.date()) {
			return "it has ended";
		}

		const last = this.#allowed?.number ?? 0;

		const answer = await this.#change(async (now) => {
			if (list.number < Math.max(last, now?.listNumber ?? 0)) {
				return { answer: AN_OLDER_ONE };
			}

			return now === undefined || now.listNumber === list.number
				? { answer: "taken" }
				: { answer: "taken", beside: { listNumber: list.number } };
		});

		// One whose number can't be stored counts from memory all the same, but doesn't take the other's place.
		if (answer !== "taken") {
			this.#allowed = answer === AN_OLDER_ONE ? this.#allowed : list;

			return answer;
		}

		if (!this.#shelf.keep(served)) {
			return "it can't be written";
		}

		this.#allowed = list;

		return "taken";
	}

	// --- storage --------------------------------------------------------------------------------------

	/**
	 * The item as it is now, compared with the last print this daemon had in memory. One whose past
	 * doesn't hold that print is an old one put back, and is emptied here. Nothing, when there is none or
	 * it can't be read: the two look the same, and an old reading never stands in. An old one that can't be
	 * emptied is no item to go by either.
	 */
	async #look(): Promise<Look> {
		let wasBehind = false;

		for (;;) {
			const item = this.storage.read();

			if (item === undefined) {
				return { item, wasBehind };
			}

			if (this.#memory !== undefined && !has(item, this.#memory.print)) {
				this.#isBehind(this.#memory);
			}

			const behind = this.#behind;

			if (behind === undefined || isUpTo(item, behind)) {
				this.#memory = { number: item.number, print: item.print };
				this.#behind = undefined;

				return { item, wasBehind };
			}

			wasBehind = true;

			// oxlint-disable-next-line no-await-in-loop -- read again after each
			if (!(await this.#clearBehind(item)) && this.storage.read()?.stamp === item.stamp) {
				void this.#keepEmptying();

				return { item: undefined, wasBehind };
			}
		}
	}

	/** This Mac's list is behind that version. The newest of those it has heard of is held. */
	#isBehind(version: Pick<Seen, "number" | "print">): void {
		this.why = AN_OLD_LIST;

		if (this.#behind === undefined || version.number > this.#behind.number) {
			this.#behind = version;
		}

		this.#silence.isAcceptedNoMore();
		this.#notFree();
		this.#shut();
	}

	/** Tries again to empty a list that is behind, waiting longer each time, until it could. */
	async #keepEmptying(): Promise<void> {
		if (this.#isEmptying) {
			return;
		}

		this.#isEmptying = true;
		const run = this.#run;
		const waits = new Waits(this.#time);

		while (this.#behind !== undefined && this.#run === run) {
			// oxlint-disable-next-line no-await-in-loop -- one try after another
			await this.#time.wait(waits.next());

			if (this.#run === run) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await this.#look();
			}
		}

		this.#isEmptying = false;
		this.#openIfFree();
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

		for (const known of [this.#memory, this.#behind]) {
			if (known !== undefined) {
				versions.set(known.print, known.number);
			}
		}

		const newest = Math.max(now.number, ...versions.values());
		const number = newest + 1;
		const print = await printOf(now.print, newSalt(), number, [], []);

		const wrote = this.storage.write(now.stamp, {
			...now,
			number,
			print,
			past: [...new Set([...now.past, now.print, ...versions.keys()])],
			listed: [],
			shutOut: [],
			expecting: undefined,
			on: false,
			owes: !now.refused,
			listNumber: Math.max(now.listNumber, this.#allowed?.number ?? 0),
		});

		if (wrote) {
			this.#memory = { number, print };
			this.#behind = undefined;
			this.#waits = false;

			if (this.#connection !== undefined) {
				await this.#sayState(this.#connection);
			}

			this.#leave();
			this.#tellIfOwed();
		}

		return wrote;
	}

	/**
	 * Decides on a change from the item as it is, and writes it only if nothing was written meanwhile. If
	 * something was, it decides again from what is there then. An empty list is made only where this
	 * daemon never had one, and where none can be written it gives up. On a list that was behind nothing is
	 * decided at all: it has been emptied, and whatever was asked isn't done.
	 */
	async #change(
		decide: (now: Item | undefined) => Promise<Decided>,
		stands = (): boolean => true,
	): Promise<string> {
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
						await this.#writeVersion(now, next, stands);

			if (wrote) {
				return answer;
			}

			if (!stands()) {
				return REMOVED_MEANWHILE;
			}

			// Nothing else was written meanwhile, so it can't be.
			if (this.storage.read()?.stamp === now?.stamp) {
				return UNREADABLE;
			}
		}
	}

	async #writeVersion(
		now: Item | undefined,
		next: NonNullable<Decided["next"]>,
		stands: () => boolean,
	): Promise<boolean> {
		const version: Omit<Stored, "number" | "past" | "print"> = {
			listed: [],
			shutOut: [],
			answers: [],
			on: false,
			refused: false,
			address: this.#builtIn.address,
			store: this.#builtIn.store,
			owed: [],
			owes: false,
			listNumber: this.#allowed?.number ?? 0,
			...now,
			...next,
		};

		// The service still vouches for the list from before, so it is owed each one made while Connect is off.
		const beside = { ...version, owes: next.owes ?? (!version.on && !version.refused) };
		const number = (now?.number ?? 0) + 1;

		const print = await printOf(
			now?.print ?? "",
			newSalt(),
			number,
			beside.listed,
			beside.shutOut.map(({ entry }) => entry),
		);

		const past = now === undefined ? [] : [...now.past, now.print];
		const stored = { ...beside, number, print, past };

		// Nothing can come between the two, so what was removed before the write has ended it.
		if (!stands() || !this.storage.write(now?.stamp, stored)) {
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

		if (now === undefined || isUpTo(now, seen)) {
			return now !== undefined;
		}

		this.#isBehind(seen);
		await this.#look();

		return false;
	}

	// --- the service ----------------------------------------------------------------------------------

	/**
	 * Asks the service, on a new connection, with the door waiting. Done once it has been asked. With no pass
	 * it makes no call: then there is no silence either, and the door stays shut until its app gives one.
	 */
	async #ask(): Promise<Asked> {
		this.#leave();

		if (this.#passFor(this.#service) === undefined) {
			this.why = "This Mac has no pass. Its app has to be opened.";
			this.#shut();

			return "no pass";
		}

		const asked = this.#wait();
		void this.#keepConnected(false);

		return asked;
	}

	/** The door waits for the service's answer. One closed by a refusal opens only at a good one. */
	async #wait(): Promise<Asked> {
		this.#asking?.answer("over");
		this.#turn(this.refused ? "closed" : "waiting");
		const { promise, resolve } = Promise.withResolvers<Asked>();
		this.#asking = { answer: resolve };

		return promise;
	}

	/**
	 * A call got nothing. Once that has gone on for 10 seconds it opens the door, if the service accepted
	 * this Mac in the last 24 hours and nothing is held that keeps the door shut.
	 */
	#heardNothing(made: number): void {
		if (this.#tells || !this.#silence.isLong) {
			return;
		}

		this.#gotNothing = made;
		const held = this.#held ?? (this.#silence.lasts > 0 ? undefined : NOT_LATELY);

		if (held === undefined) {
			this.#openDoor(true);
		} else {
			this.why = held;
		}

		this.#asking?.answer("silence");
	}

	/**
	 * The service answered, or a connection to it opened. That ends a silence, and shuts a door whatever
	 * opened it: only an accepted first `seen` opens it then, or another silence.
	 */
	#heardSomething(): void {
		this.#silence.ends();
		this.#waitAgain();
	}

	/** Shuts a door that silence opened once the last acceptance is 24 hours old. */
	#shutIfOld(): void {
		if (this.#bySilence && this.#silence.lasts === 0) {
			this.why = NOT_LATELY;
			this.#waitAgain();
		}
	}

	/** Holds a listed device's new connection until a call made since has got nothing. Whether it may go on. */
	async #callOfItsOwn(entry: string): Promise<boolean> {
		const waiter: Waiter = { entry, after: this.#made };
		const over = this.#time.wait(USE_WAITS).then(() => true);
		this.#waiters.add(waiter);
		this.#giveUpIfWanted();
		this.#wanted.resolve();
		this.#wanted = Promise.withResolvers();

		try {
			while (this.#door === "waiting" || (this.#bySilence && this.#gotNothing <= waiter.after)) {
				// oxlint-disable-next-line no-await-in-loop -- looks again each time the door changes
				if (await Promise.race([this.#turned.promise.then(() => false), over])) {
					return false;
				}
			}

			return true;
		} finally {
			this.#waiters.delete(waiter);
		}
	}

	/** Whether a device waits, at a door that silence opened, for a call that hasn't been made yet. */
	get #isWanted(): boolean {
		return this.#bySilence && [...this.#waiters].some(({ after }) => after >= this.#made);
	}

	/** A call that has been out for 10 seconds is given up for a device that waits for the next. */
	#giveUpIfWanted(): void {
		if (this.#out?.isLong === true && this.#isWanted) {
			this.#out.giveUp();
		}
	}

	#turn(door: Door, bySilence = false): void {
		if (door === "waiting" && this.#door !== "waiting") {
			this.#waitsSince = new Date(this.#time.date()).toISOString();
		}

		// What kept it from opening is over.
		if (door === "open") {
			this.why = undefined;
		}

		this.#door = door;
		this.#bySilence = bySilence;
		this.#turned.resolve();
		this.#turned = Promise.withResolvers();
	}

	/** While the door waits: why, and since when, as the app says it. */
	get waiting(): { readonly why: string; readonly since: string } | undefined {
		return this.#door === "waiting"
			? {
					why: this.#held ?? this.why ?? "The service hasn't answered yet.",
					since: this.#waitsSince,
				}
			: undefined;
	}

	/** What keeps the door shut now, if anything does. */
	get #held(): string | undefined {
		if (this.#waits) {
			return "A device was removed, and the service can't be asked which.";
		}

		return this.#behind === undefined ? this.#shutFor?.why : AN_OLD_LIST;
	}

	/**
	 * Something was heard that keeps the door shut until a first `seen` is accepted on a connection made
	 * after now. The one there is can't be that, so it is left.
	 */
	#shutUntilSeen(why: string): void {
		this.#holdUntilSeen(why);

		if (this.#connection !== undefined) {
			this.#leaveForNew(this.#connection);
		}
	}

	#holdUntilSeen(why: string): void {
		this.why = why;
		this.#shutFor = { why, made: this.#made };
		this.#notFree();
		this.#waitAgain();
	}

	#removalIsWaiting(): void {
		this.#waits = true;
		this.#silence.isAcceptedNoMore();
		this.#notFree();
		this.#waitAgain();
	}

	/** Something keeps the door shut from now on. A minute without that has the waits start over. */
	#notFree(connection = this.#connection): void {
		const { freeSince } = connection ?? {};

		if (connection !== undefined) {
			connection.freeSince = undefined;
		}

		if (freeSince !== undefined && this.#time.awake() - freeSince >= HELD) {
			this.#tries.again();
		}
	}

	/** Lets go of a connection that can't open the door any more, for a new one. With Connect off none can. */
	#leaveForNew(connection: Connection): void {
		if (this.#connection === connection) {
			connection.isLeft = !this.#tells;
			this.#asking?.answer("another answer");
			this.#drop(connection, connection.code);
		}
	}

	/** Leaves a connection on which an order still waits and none has come for a minute. */
	async #watchOrders(connection: Connection): Promise<void> {
		for (let carried = -1; carried !== connection.carried.size;) {
			carried = connection.carried.size;
			// oxlint-disable-next-line no-await-in-loop -- looks again after each minute
			await this.#time.wait(ORDERS_WAIT);
		}

		if (this.#waits) {
			this.#leaveForNew(connection);
		}
	}

	/** Has an open door wait again, with every use of it. */
	#waitAgain(): void {
		if (this.#door === "open") {
			this.#turn("waiting");
		}
	}

	#openDoor(bySilence = false): void {
		if (!this.on || this.refused) {
			return;
		}

		const isNew = bySilence && !this.#bySilence;
		this.#turn("open", bySilence);

		if (isNew) {
			void this.#time.wait(this.#silence.lasts).then(() => {
				this.#shutIfOld();
			});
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
		this.#out?.giveUp();
		this.#out = undefined;
		this.#loop = undefined;
		this.#tells = false;
		this.#connection = undefined;
		this.#asking?.answer("over");
		this.#asking = undefined;
		line?.close();
	}

	/** What this daemon now does at its service: asks it, or only tells it that Connect is off here. */
	#begin(tells: boolean): symbol {
		const mine = Symbol("connected");
		this.#loop = mine;
		this.#tells = tells;

		return mine;
	}

	/**
	 * Connects, and again whenever the connection ends, waiting longer each time it got nowhere. With
	 * `later` it waits before the first try too.
	 */
	async #keepConnected(tells: boolean, later = false): Promise<void> {
		const mine = this.#begin(tells);

		if (later) {
			await this.#time.wait(this.#tries.next());
		}

		while (this.#loop === mine) {
			// oxlint-disable-next-line no-await-in-loop -- one connection after another
			const ended = await this.#connect(mine);

			const wait = this.#loop !== mine || ended.isAtOnce === true ? 0 : this.#tries.next(ended);

			if (wait > 0) {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await this.#pause(wait);
			}
		}
	}

	/**
	 * Waits before the next call. That is made sooner where a silence has gone on for 10 seconds by then,
	 * as only a call can open the door, and at once where a device waits for one of its own. It is still
	 * never less than a second after the one before.
	 */
	async #pause(wait: number): Promise<void> {
		if (!this.#isWanted) {
			const { promise: wanted } = this.#wanted;
			const { left, isLong } = this.#silence;
			await Promise.race([this.#time.wait(isLong ? wait : Math.min(wait, left)), wanted]);
		}

		const soonest = this.#calledAt + SECOND - this.#time.awake();

		if (this.#isWanted && soonest > 0) {
			await this.#time.wait(soonest);
		}
	}

	/** Makes a call, which is out until it has come to anything or is given up. */
	#callNow(): Out {
		const { promise: over, resolve } = Promise.withResolvers<undefined>();
		this.#made += 1;
		this.#calledAt = this.#time.awake();

		const out: Out = {
			made: this.#made,
			began: this.#calledAt,
			isLong: false,
			over,
			giveUp: () => {
				resolve(undefined);
			},
		};

		this.#out = out;
		this.#silence.called();
		void this.#time.wait(CALL_TAKES).then(out.giveUp);

		void this.#time.wait(SILENT_FOR).then(() => {
			// What was out as the Mac fell asleep counts for nothing.
			if (this.#out === out && !this.#hasSlept()) {
				out.isLong = true;
				this.#heardNothing(out.made);
				this.#giveUpIfWanted();
			}
		});

		return out;
	}

	/** One connection, from opening to its end. */
	async #connect(mine: symbol): Promise<Ended> {
		const service = this.#service;
		const pass = this.#passFor(service);

		if (pass === undefined) {
			this.why = "This Mac has no pass. Its app has to be opened.";
			this.#asking?.answer("no pass");

			return {};
		}

		await this.#mayCall();

		if (this.#loop !== mine) {
			return {};
		}

		const out = this.#callNow();
		const called = await this.#open(service, pass, out.over, this.#time.date() + this.#ahead);

		// Nothing from before a sleep counts towards a silence.
		this.#hasSlept();

		if (this.#loop !== mine) {
			await this.#calledLate(called, service, pass);

			return {};
		}

		this.#out = undefined;

		if (!("line" in called)) {
			return this.#turnedAway(called, service, pass, out.made);
		}

		this.#heardSomething();
		this.#isCorrected = false;

		const connection: Connection = {
			where: service,
			run: this.#run,
			line: called.line,
			hadFirst: false,
			started: false,
			waiting: undefined,
			came: new Set(),
			carried: new Set(),
			pass,
			made: out.made,
			code: undefined,
			isLeft: false,
			freeSince: undefined,
			holds: undefined,
			unanswered: [],
			pings: 0,
		};

		this.#connection = connection;
		void this.#keepPinging(connection);

		void this.#time.wait(CALL_TAKES - (this.#time.awake() - out.began)).then(() => {
			if (this.#connection === connection && !connection.hadFirst) {
				this.#drop(connection);
			}
		});

		while (this.#connection === connection) {
			// oxlint-disable-next-line no-await-in-loop -- one message after another
			const heard = await connection.line.next();

			if (this.#connection === connection) {
				if ("binary" in heard) {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#unreadable(connection);
				} else if ("closed" in heard) {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#ended(connection, heard.closed, heard.reason);
				} else {
					// oxlint-disable-next-line no-await-in-loop -- as above
					await this.#heard(connection, heard.said);
				}
			} else {
				// oxlint-disable-next-line no-await-in-loop -- as above
				await this.#heardLate(connection, heard);
			}
		}

		connection.line.close();
		await this.#hearRest(connection);

		this.#notFree(connection);

		return { code: connection.code, isLeft: connection.isLeft };
	}

	/** Waits until this daemon has run for a second, before which it signs no call, and has a network. */
	async #mayCall(): Promise<void> {
		const left = this.#since + FIRST_CALL - this.#time.awake();

		if (left > 0) {
			await this.#time.wait(left);
		}

		while (!this.#network) {
			// oxlint-disable-next-line no-await-in-loop -- looks again each time
			await this.#again.promise;
		}
	}

	/**
	 * Makes a signed call. When it is refused because of the time, it is signed again at once by the
	 * service's own, which this Mac then goes on by for its calls, and for nothing else.
	 */
	async #call<Good extends OtherMacs>(
		make: (at: number) => Promise<Called | Good>,
	): Promise<Called | Good> {
		const first = await make(this.#time.date() + this.#ahead);

		if (!("code" in first) || first.code !== CLOCK || first.now === undefined) {
			return first;
		}

		this.#ahead = Date.parse(first.now) - this.#time.date();

		return make(this.#time.date() + this.#ahead);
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
		this.#waitAgain();
	}

	/** A call that came to no connection. Nothing at all is a silence, and everything else ends one. */
	async #turnedAway(
		called: Exclude<Called, { readonly line: Line }>,
		where: Where,
		pass: string,
		made = 0,
	): Promise<Ended> {
		if (isSilence(called) || !("code" in called)) {
			this.#heardNothing(made);

			return {};
		}

		this.#heardSomething();
		const { code, status, now } = called;

		// Signed again at once by the service's time, which this Mac then goes on by for its calls, and for
		// nothing else. One refused the same way again waits like any other.
		this.#isCorrected = code === CLOCK && now !== undefined && !this.#isCorrected;

		if (code === CLOCK && now !== undefined) {
			this.#ahead = Date.parse(now) - this.#time.date();
		}

		if (UNKNOWN.has(code)) {
			await this.#refuse("The service doesn't know this Mac.");
		} else if (code === PASS_INVALID) {
			// It says nothing of this Mac, which goes on trying. But it can't hear that a removal waits.
			this.#shutUntilSeen("The service doesn't take this Mac's pass. Its app has to be opened.");
			await this.#passRefused(where, pass);
			this.#asking?.answer("another answer");
		} else if (!this.#isCorrected) {
			this.why = `The service answered ${status}.`;
			this.#asking?.answer("another answer");
		}

		return { isAtOnce: this.#isCorrected };
	}

	/**
	 * The service doesn't know this Mac: the door closes, and it is written down that it was refused. Told
	 * that it was removed, or told the same for an hour, it also turns Connect off in that write.
	 */
	async #refuse(why: string, removed = false): Promise<void> {
		this.#holdUntilSeen(why);
		this.#shut();
		this.#agents.forget();
		this.#refusedSince ??= this.#time.awake();
		const off = removed || this.#time.awake() - this.#refusedSince >= REFUSED_FOR;

		await this.#change(async (now) => {
			const on = now?.on === true && !off;

			return now === undefined || (now.refused && now.on === on)
				? { answer: "refused already" }
				: { answer: "refused", next: { refused: true, on, ...(!on && { owes: false }) } };
		});
		this.#asking?.answer("unknown");

		// While Connect is off it has nothing more to tell a service that doesn't know this Mac.
		if (off || this.#tells) {
			this.#leave();
		} else if (this.#connection !== undefined) {
			this.#leaveForNew(this.#connection);
		}
	}

	/** The service, or the network, closed the connection. */
	async #ended(connection: Connection, code: number, reason = ""): Promise<void> {
		connection.code = code;

		if (code === 4004 && this.#nonces.has(reason)) {
			// A late try of its own took this one's place, so it connects again. It isn't silence either.
			if (!connection.started) {
				this.#asking?.answer("another answer");
			}

			this.#drop(connection);
		} else if (code === 4004) {
			this.why = TOOK_OVER;
			this.#tookOver = true;
			this.#leave();
			this.#shutUntilSeen(TOOK_OVER);
			this.#shut();
		} else if (code === 4006) {
			this.#connection = undefined;
			await this.#refuse(REMOVED, true);
		} else {
			const why = FAULTS.get(code);

			if (why !== undefined) {
				this.#shutUntilSeen(why);
			}

			this.#drop(connection);
		}
	}

	/** Whether what came on a connection still says anything: not once the daemon stopped, or has moved. */
	#stillCounts({ run, where }: Pick<Connection, "run" | "where">): boolean {
		return this.#run === run && isSame(where, this.#service);
	}

	/** Reads what had still come on a connection this Mac let go of. */
	async #hearRest(connection: Connection): Promise<void> {
		for (;;) {
			// oxlint-disable-next-line no-await-in-loop -- one message after another
			const heard = await connection.line.next();

			// oxlint-disable-next-line no-await-in-loop -- as above
			await this.#heardLate(connection, heard);

			if ("closed" in heard) {
				return;
			}
		}
	}

	/**
	 * Something is read only once this Mac has let go of the connection it came on. It opens no door and
	 * answers nothing, but what would keep the door shut still does.
	 */
	async #heardLate(connection: Connection, heard: Heard): Promise<void> {
		if (!this.#stillCounts(connection)) {
			return;
		}

		if ("closed" in heard) {
			const { closed, reason = "" } = heard;
			const why = closed === 4004 && !this.#nonces.has(reason) ? TOOK_OVER : FAULTS.get(closed);

			if (closed === 4006) {
				await this.#refuse(REMOVED, true);
			} else if (why !== undefined) {
				this.#shutUntilSeen(why);
			}

			return;
		}

		const said = "said" in heard ? heard.said : undefined;

		if (said === "pong") {
			return;
		}

		const isFirst = !connection.hadFirst;
		connection.hadFirst = true;
		const message = said === undefined ? undefined : readFromService(said, !isFirst);

		if (message === undefined) {
			await this.#unreadable(connection, isFirst ? said : undefined);
		} else if (message !== "unknown" && message.type === "seen") {
			await this.#seenLate(connection, message, isFirst);
		} else if (message !== "unknown" && message.type === "removal") {
			this.#endApprovals();
			this.#shutUntilSeen(NOT_CARRIED_OUT);
		}
	}

	async #seenLate(
		connection: Connection,
		{ seen, waiting }: SeenMessage,
		isFirst: boolean,
	): Promise<void> {
		if (isFirst && waiting?.length !== 0) {
			this.#removalIsWaiting();
		}

		if (seen === undefined) {
			const now = await this.#current();

			if (now !== undefined && now.expecting === undefined) {
				await this.#refuse(LOST);
			}
		} else if (await this.#isOurs(seen)) {
			if (this.#stillCounts(connection)) {
				await this.#isUpTo(seen);
			}
		} else {
			this.#shutUntilSeen(NEVER_SIGNED);
		}

		// The first `seen` of the connection there is now may have come already, and ended none of it.
		if (this.#held !== undefined && this.#connection !== undefined) {
			this.#leaveForNew(this.#connection);
		}
	}

	async #heard(connection: Connection, text: string): Promise<void> {
		// What came on this connection may have been sent before a removal, if the Mac has slept since.
		if (this.#hasSlept()) {
			await this.#heardLate(connection, { said: text });

			return;
		}

		if (text === "pong") {
			connection.pings = 0;

			if (connection.started && this.#held === undefined) {
				this.#silence.accepted();
			}

			return;
		}

		const isFirst = !connection.hadFirst;
		connection.hadFirst = true;
		const message = readFromService(text, !isFirst);

		// The first message is a `seen`, and anything else there is as badly formed.
		if (message === undefined || (isFirst && !isSeenMessage(message))) {
			await this.#unreadable(connection, isFirst ? text : undefined);
		} else if (message === "unknown") {
			return;
		} else if (message.type === "seen") {
			await this.#heardSeen(connection, message);
		} else if (message.type === "removal") {
			await this.#heardRemoval(connection, message);
		}
	}

	/**
	 * Something came that isn't in the contract's form, or not in a text frame. It may have been word of a
	 * removal, so it's no silence. A first message that says so itself counts, whatever is wrong with it.
	 */
	async #unreadable(connection: Connection, first?: string): Promise<void> {
		this.#holdUntilSeen("This Mac couldn't read what the service said.");

		if (first !== undefined && saysOneWaits(first)) {
			this.#removalIsWaiting();
		}

		connection.code = 4005;
		this.#leaveForNew(this.#connection ?? connection);
	}

	/**
	 * An order is carried out only while Connect is on, so until then one of those said to wait goes on
	 * waiting. The door is shut from when it comes until it is stored: until then the list still holds
	 * whoever it removes. One that can't be is heard again later.
	 */
	async #heardRemoval(connection: Connection, removal: Removal): Promise<void> {
		connection.came.add(removal.order);
		this.#waitAgain();
		this.#endApprovals();

		if (this.#tells && this.#waits) {
			return;
		}

		if (this.#tells || !(await this.#carryOut(connection, removal))) {
			this.#shutUntilSeen(NOT_CARRIED_OUT);
		}

		this.#openIfFree();
	}

	async #heardSeen(connection: Connection, message: SeenMessage): Promise<void> {
		const { seen, waiting, pass } = message;
		const isFirst = !connection.started;

		// The door waits since the connection opened, and this is held before anything else is looked at.
		if (isFirst && waiting?.length !== 0) {
			this.#removalIsWaiting();
		}

		const now = await this.#current();

		if (this.#connection !== connection) {
			if (this.#stillCounts(connection)) {
				await this.#seenLate(connection, message, isFirst);
			}

			return;
		}

		if (now === undefined) {
			this.#leaveForNew(connection);

			return;
		}

		if (seen === undefined) {
			if (now.expecting === undefined) {
				await this.#refuse(LOST);

				return;
			}
		} else if (await this.#isOurs(seen)) {
			this.#gave = seen;
			connection.holds = isFirst ? seen : connection.holds;

			if (!this.#stillCounts(connection) || !(await this.#isUpTo(seen))) {
				this.#leaveForNew(connection);

				return;
			}
		} else {
			this.#shutUntilSeen(NEVER_SIGNED);

			return;
		}

		const isExpecting = now.expecting !== undefined;

		const isExpected =
			seen !== undefined && now.expecting !== undefined && seen.number >= now.expecting;

		// All that an accepted one changes is one write, and it isn't accepted before that. The pass it came
		// with is stored then, and a newer one beside it: held only in memory it would be lost at a restart,
		// perhaps once the service has dropped the older key. A service owed word from before is owed none now.
		const passes = isFirst ? passAccepted(connection.pass, pass) : now.passes;
		const owed = isFirst ? now.owed.filter((one) => !isSame(one, now)) : now.owed;

		const accepted: Decided["beside"] = {
			...(isExpected && { expecting: undefined }),
			...(isFirst && now.refused && { refused: false }),
			...(!isSamePasses(now.passes, passes) && { passes }),
			...(owed.length < now.owed.length && { owed }),
		};

		if (Object.keys(accepted).length > 0 && !(await this.#mark(accepted))) {
			this.#shutUntilSeen(NOT_STORED);

			return;
		}

		if (this.#connection !== connection) {
			return;
		}

		if (isFirst) {
			connection.started = true;
			connection.waiting = waiting;
			this.#said.delete(whereIn(now));
			this.#waits = waiting?.length !== 0;
			this.#refusedSince = undefined;

			if (this.#shutFor !== undefined && connection.made > this.#shutFor.made) {
				this.#shutFor = undefined;
			}

			// With anything held, as where it says that a removal waits, it leaves no acceptance behind.
			if (this.#held === undefined) {
				this.#silence.accepted();
			}
		}

		if (this.#tells && seen?.print === now.print) {
			await this.#isTold(seen);
		} else if (isFirst) {
			await this.#sayState(connection, isExpecting || this.#tells ? TOLD_TWICE : 1);
			this.#openIfFree();
			await this.#forgetFinished(connection);

			// One made before that was heard never ends it.
			if (this.#shutFor !== undefined) {
				this.#leaveForNew(connection);
			} else if (this.#waits) {
				void this.#watchOrders(connection);
			}
		} else {
			await this.#heardAnswer(connection, seen);
		}
	}

	/** The service has given the `seen` back that turned Connect off here, so it needn't be told again. */
	async #isTold({ print }: Seen): Promise<void> {
		const answer = await this.#change(async (now) =>
			now?.print === print
				? { answer: "told", beside: { owes: false } }
				: { answer: "changed since" },
		);

		if (answer === "told") {
			this.#leave();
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
		} else if (answered.asked !== undefined) {
			const { asked } = answered;

			// The order is finished, so what it shut out needn't be kept.
			await this.#change(async (now) =>
				now === undefined
					? { answer: UNREADABLE }
					: {
							answer: "finished",
							beside: { answers: now.answers.filter((one) => !isSameAsked(one, asked)) },
						},
			);
		}
	}

	/** The door opens once a first `seen` was accepted on the connection there is, and nothing is held. */
	#openIfFree(): void {
		const connection = this.#connection;

		if (connection?.started !== true || this.#held !== undefined || this.refused) {
			return;
		}

		connection.freeSince ??= this.#time.awake();
		this.#openDoor();
		this.#asking?.answer("known");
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
		const asked = message.type === "removed" ? askedIn(message) : undefined;
		connection.unanswered.push({ held: message.held, asked });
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
		} else {
			// Nothing has failed there yet, so it is told of a change at once.
			this.#tellIfOwed(false);
		}
	}

	// --- removing -------------------------------------------------------------------------------------

	/**
	 * Carries out an order, each time it comes: the device goes if it is on the list now, whatever entry
	 * it holds there. Then every
	 * name it has shut out is signed with the `seen` as it is now, as a kept signature would name an old
	 * one. Whether it could be.
	 */
	async #carryOut(connection: Connection, removal: Removal): Promise<boolean> {
		const { order, device } = removal;
		const asked = askedIn(removal);

		// No agent here reaches for a Mac that was removed.
		this.macs.forget(device);

		const took = await this.#takeOut((one) => one.id === device, asked);

		if (took === UNREADABLE || took === BEHIND) {
			return false;
		}

		if (this.#connection !== connection) {
			return true;
		}

		if (this.#waits && isAllCarriedOut(connection, order)) {
			this.#waits = false;
		}

		const now = await this.#current();

		if (now === undefined) {
			return true;
		}

		const { out: names = [] } = now.answers.find((one) => isSameAsked(one, asked)) ?? {};
		const seen = await this.#seenOf(now);
		const out = names.map(({ id, name }) => ({ id, name }));
		const signature = await machineOf(this.device).sign(removedBytes(asked, out, seen));
		this.#say(connection, {
			type: "removed",
			...asked,
			out,
			seen,
			signature,
			...heldIn(connection),
		});
		connection.carried.add(order);
		this.carriedOut.push(order);
		await this.#forgetFinished(connection);

		return true;
	}

	/**
	 * Forgets the names kept for each order that the first `seen` of this connection didn't name, and that
	 * hasn't come on it either. The service has none of them any more, so nothing else would ever finish them,
	 * and they would fill the stored item. Where that can't be written, the next order tries.
	 */
	async #forgetFinished(connection: Connection): Promise<void> {
		const { waiting, came } = connection;

		if (waiting === undefined) {
			return;
		}

		const there = new Set([...waiting, ...came]);

		await this.#change(async (now) => {
			const answers = now?.answers.filter(({ order }) => there.has(order)) ?? [];

			return now === undefined || answers.length === now.answers.length
				? { answer: "nothing to forget" }
				: { answer: "forgotten", beside: { answers } };
		});
	}

	async #takeOut(which: (entry: Entry) => boolean, asked?: Removing): Promise<string> {
		let gone: ReadonlyArray<Entry> = [];

		const answer = await this.#change(async (now) => {
			const first = now?.listed.find(which);
			const before = now?.answers.find((one) => asked !== undefined && isSameAsked(one, asked));
			const others = now?.answers.filter((one) => one !== before) ?? [];
			gone = [];

			// One that was shut out with another, and is now removed itself, is never offered again.
			const left = now?.shutOut.filter((one) => !which(one.entry)) ?? [];

			if (now !== undefined && first === undefined && left.length < now.shutOut.length) {
				return {
					answer: "removed",
					next: {
						shutOut: left,
						...(asked !== undefined && {
							answers: [...others, before ?? { ...asked, out: [] }],
						}),
					},
				};
			}

			if (now === undefined || first === undefined) {
				// Nothing is taken out, so there is nothing to store.
				return { answer: now === undefined ? UNREADABLE : "not listed" };
			}

			const { out, listed, shutOut } = withoutBranch({ ...now, shutOut: left }, first);
			gone = out;
			const names = out.map(({ id, name }) => ({ id, name }));
			const earlier = (before?.out ?? []).filter(({ id }) => names.every((one) => one.id !== id));

			return {
				answer: "removed",
				next: {
					listed,
					shutOut,
					...(asked !== undefined && {
						answers: [...others, { ...asked, out: [...names, ...earlier].slice(0, MOST_LISTED) }],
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
		this.#endApprovals();
		const answer = await this.#takeOut((one) => one.entry === entry);
		await this.#tell();

		return answer;
	}

	/** The person clears the list, and those shut out. No removal waits for an emptied one. */
	async clear(): Promise<string> {
		this.#endApprovals();

		const answer = await this.#change(async (now) =>
			now === undefined || now.listed.length + now.shutOut.length === 0
				? { answer: "empty already" }
				: { answer: "cleared", next: { listed: [], shutOut: [] } },
		);

		if (answer === "cleared") {
			this.#waits = false;
			this.#openIfFree();
		}

		this.#visits.clear();
		await this.#tell();

		return answer;
	}

	// --- widening -------------------------------------------------------------------------------------

	/** A number to sign an approval over: used once, within 2 minutes, asleep or not. */
	freshNumber(): string {
		const number = b64u(randomBytes(32));
		const until = this.#time.always() + NUMBER_LASTS;
		this.#numbers.set(number, { until, keys: this.storage.keys });

		return number;
	}

	async number(): Promise<string | undefined> {
		return this.freshNumber();
	}

	/**
	 * Something is removed, or was to be. That ends every approval and grant that was on its way: no number
	 * given out before is good any more, nor is one that was used for a change that isn't stored yet. The
	 * device removed may be the very one that was being added.
	 */
	#endApprovals(): void {
		this.#numbers.clear();
		this.#removals += 1;
	}

	/** Whether nothing was removed since now, for a change that a removal ends. */
	#untilRemoval(): () => boolean {
		const before = this.#removals;

		return () => this.#removals === before;
	}

	#use(number: string): boolean {
		const until = this.#numbers.get(number)?.until;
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

		if (this.#endIfStopped()) {
			return "Connect is stopped";
		}

		return now.expecting === undefined ? undefined : "the service hasn't given our `seen` back";
	}

	/** Takes an approval of a new device, from this Mac's own app or a device on the list. */
	async approve(asked: Approval): Promise<Answered> {
		await this.#readKept();

		if (!this.#use(asked.number)) {
			return "its number";
		}

		const stands = this.#untilRemoval();
		let already: Agents | undefined;

		const answer = await this.#change(async (now) => {
			const decided = await this.#decideApproval(now, asked);

			already =
				decided.answer === ALREADY
					? now?.listed.find(({ id }) => id === asked.both.joiner.statement.id)?.agents
					: undefined;

			return decided;
		}, stands);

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
				? { entry: THIS_MAC, kind: own.kind, keys: await idsOf(own.keys) }
				: now.listed.find(({ id }) => id === holder.id);

		if (approver === undefined || holder.side !== "holder" || holder.kind !== approver.kind) {
			return { answer: "its approver" };
		}

		// The whole keys are only what the holder says. The list has the id of each, in its role.
		if (holder.keys.alg !== ALG || !sameKeys(await idsOf(holder.keys), approver.keys)) {
			return { answer: "its approver's keys" };
		}

		const transcript = await transcriptOf(both);

		if (
			!(await verified(
				holder.keys.approval,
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

		const keys = await idsOf(joiner.keys);
		const already = now.listed.find(({ id }) => id === joiner.id);

		if (already !== undefined) {
			return { answer: sameKeys(already.keys, keys) ? ALREADY : "other keys" };
		}

		if (now.listed.length >= MOST_LISTED) {
			return { answer: "the list is full" };
		}

		const entry: Entry = {
			entry: crypto.randomUUID(),
			id: joiner.id,
			kind: joiner.kind,
			name: joiner.name,
			keys,
			approvedAt: new Date(this.#time.date()).toISOString(),
			approvedBy: approver.entry,
			agents,
			agentsBy: approver.entry,
		};

		return { answer: "added", next: { listed: [...now.listed, entry] } };
	}

	/** Takes a grant: `entry` as it will stand, signed by whoever it says set its `agents`. */
	async grant(entry: Entry, number: string, grant: Grant): Promise<string> {
		await this.#readKept();

		if (!this.#use(number)) {
			return "its number";
		}

		const answer = await this.#change(
			async (now) => this.#decideGrant(now, entry, number, grant),
			this.#untilRemoval(),
		);

		await this.#tell();

		return answer;
	}

	async #decideGrant(
		now: Item | undefined,
		entry: Entry,
		number: string,
		{ alg, approval, signature }: Grant,
	): Promise<Decided> {
		const notNow = this.#notNow(now);

		if (now === undefined || notNow !== undefined) {
			return { answer: notNow ?? "" };
		}

		// No other key of that device will do: its machine key signs without a finger.
		const key =
			entry.agentsBy === THIS_MAC
				? this.device.approval.id
				: now.listed.find((one) => one.entry === entry.agentsBy && one.keys.alg === ALG)?.keys
						.approval;

		if (alg !== ALG || !isPublicKey(approval) || (await idOf(approval)) !== key) {
			return { answer: "its approver" };
		}

		const listed = now.listed.find((one) => one.entry === entry.entry);
		const shut = now.shutOut.find((one) => one.entry.entry === entry.entry);
		const approver = listed === undefined ? shut?.approver : approverOf(now.listed, listed);

		if (
			approver === undefined ||
			!(await verified(approval, signature, grantBytes(this.id, number, entry, approver)))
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
		this.#startOver();

		return true;
	}

	/**
	 * The entry behind a key, or why nothing passes. That Connect is on, that this Mac wasn't refused and
	 * that the key is on the list are read from storage each time.
	 */
	async #atTheDoor(key: string): Promise<{ readonly entry: string } | { readonly why: string }> {
		await this.#readKept();
		this.#hasSlept();

		if (this.#endIfStopped()) {
			return { why: "closed" };
		}

		this.#shutIfOld();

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

		const id = await idOf(key);

		// Keys of a kind it doesn't know let nobody in, whatever is said of them.
		const entry = now.listed.find(
			({ keys }) => keys.alg === ALG && (keys.person === id || keys.machine === id),
		)?.entry;

		return entry === undefined ? { why: "not listed" } : { entry };
	}

	/** Waits with the door, where it waits, and no longer than 25 seconds. Whether it stopped waiting. */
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
	/** Whether a device has as many connections as it may, with those that are held at the door. */
	#isFull(entry: string): boolean {
		const held = [...this.#waiters].map((one) => one.entry);

		return [...this.#visits.values(), ...held].filter((one) => one === entry).length >= MOST_VISITS;
	}

	async #tellWhy(key: string, why: string): Promise<Barred> {
		const now = this.storage.read();

		if (why === "waiting") {
			return { why, since: this.#waitsSince };
		}

		if (why !== "not listed" || now === undefined) {
			return { why };
		}

		const id = await idOf(key);

		// On the list, but not for this. It isn't told that it was removed, which it would believe.
		return now.listed.some(({ keys }) => [keys.person, keys.approval, keys.machine].includes(id))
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

		if (this.#isFull(first.entry)) {
			return TOO_MANY;
		}

		// A device that gets this far shows that the internet works again. So where silence opened the door,
		// the service is asked once more for it: it may be the very one that was removed meanwhile.
		if (this.#bySilence && !(await this.#callOfItsOwn(first.entry))) {
			return this.#tellWhy(key, "waiting");
		}

		const now = this.storage.read();
		const seen = now === undefined ? undefined : await this.#seenOf(now);
		const there = await this.#atTheDoor(key);

		if ("why" in there || seen === undefined) {
			return this.#tellWhy(key, "why" in there ? there.why : "closed");
		}

		const visit = Symbol("visit");
		const { entry } = there;

		if (this.#isFull(entry)) {
			return TOO_MANY;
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
			isOpen: () => !this.#endIfStopped() && this.#visits.has(visit),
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

	/**
	 * The person opens the app at this Mac, which reads the Mac's pass from the service and says it again.
	 * Whether the Mac is listed there: one that isn't was removed, or never registered.
	 */
	async openApp(): Promise<boolean> {
		const service = this.#service;
		const devices = await service.devices();
		const pass = devices?.find(({ id, leaving }) => id === this.id && !leaving)?.mac?.pass;

		if (pass !== undefined) {
			await this.registered(service, pass);
		}

		return pass !== undefined;
	}

	// --- its agents' calls to other Macs --------------------------------------------------------------

	/** An agent here calls another Mac: one kept under the service this Mac asks now, and that isn't gone. */
	async callFor(id: string): Promise<AgentCall | { readonly why: string }> {
		await this.#readKept();

		if (this.#endIfStopped()) {
			return { why: "Connect is stopped" };
		}

		if (!this.on) {
			return { why: "Connect is off" };
		}

		if (this.macs.get(id)?.store !== this.#service.store) {
			return { why: "not a Mac of this account" };
		}

		const call = await this.#agents.call(id);

		return "why" in call
			? call
			: {
					...call,
					isOpen: () => this.macs.get(id) !== undefined && !this.#endIfStopped() && call.isOpen(),
				};
	}

	/** The other Macs the service says there are, or nothing when it gave no good answer. */
	async #otherMacs(): Promise<ReadonlyArray<string> | undefined> {
		const run = this.#run;
		await this.#mayCall();
		const service = this.#service;
		const { passes } = this.storage.read() ?? {};

		// The answers to its calls for a connection alone say which pass is good, so it waits for one.
		if (this.#run !== run || passes === undefined || passes.refused) {
			return undefined;
		}

		const { pass } = passes;
		const called = await this.#call<OtherMacs>(async (at) => service.macs(this.device, at, pass));

		if ("macs" in called) {
			return called.macs
				.filter((one) => this.macs.isStill(service.store, one.id, one))
				.map(({ id }) => id);
		}

		// Whatever call it makes, that answer says that this Mac was removed.
		if ("code" in called && UNKNOWN.has(called.code) && isSame(service, this.#service)) {
			await this.#refuse("The service doesn't know this Mac.");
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
		await this.#readKept();

		if (this.#endIfStopped()) {
			throw new Error("Connect is stopped.");
		}

		return openWindow(this.self, this.#service, this.#time, this.#windows, targets, agents);
	}

	/** Joins a window that is open, as a Mac being added to others. */
	async join(window: string): Promise<Joining> {
		await this.#readKept();

		if (this.#endIfStopped()) {
			throw new Error("Connect is stopped.");
		}

		return joinWindow(this.self, this.#service, window);
	}
}

/**
 * Whether each order that a connection's first `seen` named has been carried out on it, with `order` the
 * latest. No other makes up for one that was lost. Never, if it named none because it wasn't accepted.
 */
const isAllCarriedOut = ({ waiting, carried }: Connection, order: string) =>
	waiting?.every((one) => one === order || carried.has(one)) ?? false;

/** Whether the answer to a registration was lost. With a 5xx, whoever it is from, it may have been taken. */
const isLost = (answer: Called | Registered) =>
	"silent" in answer || ("status" in answer && answer.status >= 500);

/** Whether a call got nothing at all from the service, as a 5xx without its own header says too. */
const isSilence = (answer: Called) =>
	"silent" in answer || ("status" in answer && answer.status >= 500 && answer.code === "");

/** What a move leaves behind: the version that turned Connect off, and what the old service is owed. */
interface Left {
	readonly print: string;
	readonly owed: ReadonlyArray<Owed>;
}

/** A service and the store there, as one word. */
const whereIn = ({ address, store }: Where) => `${address} ${store}`;

/** What a Mac shows a service: the one it asks, or one it has left. */
const passesAt = (now: Item | undefined, where: Where): Passes | undefined =>
	now === undefined || isSame(now, where)
		? now?.passes
		: now.owed.find((one) => isSame(one, where))?.passes;

/** Whether two are the same passes, so that there is nothing to write. */
const isSamePasses = (one: Passes | undefined, other: Passes | undefined) =>
	one?.pass === other?.pass && one?.newer === other?.newer && one?.refused === other?.refused;

/** Whether one from the app is taken: only where this Mac has none, or the one it has was refused. */
const isWanted = (passes: Passes | undefined): boolean => passes === undefined || passes.refused;

/**
 * Whether the service a Mac uses is owed word once it leaves. One that refused it knows nothing of it. But
 * a refusal may be from the service before: one the Mac moved back to stays owed until it has accepted it.
 */
const isOwedOnceLeft = (now: Item) => !now.refused || now.owed.some((one) => isSame(one, now));

/**
 * The services a Mac still owes word once it goes from one to another, and the one it lets go of for that.
 * One it had moved back to is an old one like the others again, in its old place. The one it goes to counts
 * for nothing, so no other has to make room for it.
 */
const afterLeaving = <Old extends Where>(
	owed: ReadonlyArray<Old>,
	from: Where,
	left: Old | undefined,
	to: Where,
) => {
	const at = owed.findIndex((one) => isSame(one, from));
	const others = owed.filter((_, n) => n !== at);
	const all = left === undefined ? others : at < 0 ? [...others, left] : owed.with(at, left);
	const counted = all.filter((one) => !isSame(one, to));
	const gone = counted.length > MOST_OWED ? counted[0] : undefined;

	return { owed: all.filter((one) => one !== gone), gone };
};

const isSeenMessage = (message: FromService | "unknown") =>
	message !== "unknown" && message.type === "seen";

/** Whether a list is at least that version: it isn't behind it, and that one is in its past. */
const isUpTo = (now: Item, { number, print }: Pick<Seen, "number" | "print">) =>
	now.number >= number && has(now, print);

/**
 * Whether a `seen` of this Mac's settles what a service is owed: it is that version or a newer one. Another
 * version of the same number does too, as the service would never take the one it is owed then.
 */
const isAtLeast = (seen: Seen, owed: Seen) => seen.number >= owed.number;

/** A `seen` a service gave, or that none came, and the code that ended the connection if one did. */
type Next = Partial<SeenMessage> & { readonly end?: { readonly code?: number } };

/**
 * The next `seen` a service gives, passing over all else it says. Before the first has come on the
 * connection, which `hadFirst` says, anything else is badly formed.
 */
const nextSeen = async (line: Line, over: Promise<undefined>, hadFirst: boolean): Promise<Next> => {
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- one message after another
		const heard = await Promise.race([line.next(), over]);

		if (heard === undefined || "closed" in heard) {
			return { end: heard === undefined ? {} : { code: heard.closed } };
		}

		const message =
			"binary" in heard
				? undefined
				: heard.said === "pong"
					? "pong"
					: readFromService(heard.said, hadFirst);

		if (message === undefined || (!hadFirst && message !== "pong" && !isSeenMessage(message))) {
			return { end: { code: 4005 } };
		}

		if (message !== "pong" && message !== "unknown" && message.type === "seen") {
			return message;
		}
	}
};

/** The print of the `seen` the service holds, named only when it holds one. */
const heldIn = ({ holds }: Connection) => (holds === undefined ? {} : { held: holds.print });

/** Whether two entries are the same in everything that is signed. */
const same = (a: Entry, b: Entry) => b64u(entryField(a)) === b64u(entryField(b));
