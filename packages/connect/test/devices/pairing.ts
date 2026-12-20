/**
 * The two sides of a pairing window, as the contract's section 2 has them. The one that opened the
 * window holds it, and the one being added joins it. What goes wrong anywhere ends the window, and
 * the joiner then keeps nothing.
 */
import { Data, Predicate } from "effect";
import type { ApprovedMac, Seen, Signatures } from "../../src/contract/index.ts";
import { statementOf } from "./device.ts";
import type { Device } from "./device.ts";
import { ALG, b64u, fromB64u, randomBytes } from "./keys.ts";
import type { Listed, Heard, Line, Service, Time } from "./lines.ts";
import { readPairing } from "./messages.ts";
import type { Said, SaidOf } from "./messages.ts";
import {
	approveBytes,
	commitOf,
	idsOf,
	knownOf,
	macsBytes,
	proofBytes,
	signedByEach,
	sixDigits,
	squareCode,
	statementFault,
	threeDigits,
	transcriptOf,
	UNKNOWN_KEYS,
	verified,
} from "./signed.ts";
import type { Agents, Both, Known, Revealed, Scan } from "./signed.ts";

/** What the holder sends a Mac, to have the joiner added. */
export interface Approval {
	readonly both: Both;

	/** The joiner's. */
	readonly proof: Readonly<Signatures>;
	readonly agents: Agents;
	readonly number: string;
	readonly signature: string;
}

/** A Mac a holder can approve a device on: its own, or one it reaches through that Mac's door. */
export interface Target {
	readonly id: string;
	readonly name: string;

	/** What kind its keys are. Its id is of its true machine key, as the holder has it. */
	readonly alg: string;

	/** A fresh number of its, if it can be reached. */
	readonly number: () => Promise<string | undefined>;

	/** What it answers, or nothing where it was sent the approval and gave no answer. */
	readonly approve: (approval: Approval) => Promise<Answered | undefined>;
}

/** What a Mac answers an approval. One that has the device already says what its agents may do there. */
export type Answered = string | { readonly already: Agents };

/** Who a device is, in a window. */
export interface Self {
	readonly device: Device;

	/** Every key this device knows already, and whose it is. */
	readonly known: () => ReadonlyArray<Known>;
	readonly prove: (side: "holder" | "joiner", both: Both) => Promise<Signatures>;

	/** Keeps the Macs of a pairing, with the store of the person they belong to. */
	readonly keep: (macs: ReadonlyArray<ApprovedMac>, store: string) => void;
}

/** A Mac a device may reach, and the store of the person it belongs to. */
export interface KeptMac extends Readonly<ApprovedMac> {
	readonly store: string;

	/** When the service says it was registered, from its first good answer. */
	readonly registeredAt?: string | undefined;
}

/** The Macs a device may reach, by their true ids, and the last `seen` each gave it. */
export class Macs {
	readonly #kept = new Map<string, KeptMac>();
	readonly #seen = new Map<string, Seen>();

	/** One for each time a Mac was kept, so that a connection from before it went doesn't outlive that. */
	readonly #since = new Map<string, symbol>();

	/** Keeps Macs from a pairing. An older `seen` of theirs is dropped. */
	keep(macs: ReadonlyArray<ApprovedMac>, store: string): void {
		for (const { id, alg, name } of macs) {
			this.#kept.set(id, { id, alg, name, store });
			this.#since.set(id, Symbol("kept"));
			this.#seen.delete(id);
		}
	}

	get all(): ReadonlyArray<KeptMac> {
		return [...this.#kept.values()];
	}

	get(id: string): KeptMac | undefined {
		return this.#kept.get(id);
	}

	/** What says whether a Mac was kept all along: another once it went and was added anew, or nothing. */
	sinceOf(id: string): symbol | undefined {
		return this.#since.get(id);
	}

	seenOf(id: string): Seen | undefined {
		return this.#seen.get(id);
	}

	setSeen(id: string, seen: Seen): void {
		this.#seen.set(id, seen);
	}

	/**
	 * Forgets each Mac that is gone from the devices of the store it came from, or is leaving them. Another
	 * store's say nothing of it, and no key is ever taken from there.
	 */
	forgetGone(store: string, devices: ReadonlyArray<Listed>): void {
		for (const mac of this.all) {
			const isThere = devices.some(
				(one) => one.kind === "mac" && !one.leaving && this.isStill(store, mac.id, one),
			);

			if (mac.store === store && !isThere) {
				this.forget(mac.id);
			}
		}
	}

	/**
	 * Whether `said`, from that store, is the Mac that is kept under this id. One that was registered at
	 * another time was removed in between, so it counts as gone. One kept without a time takes the first.
	 */
	isStill(
		store: string,
		id: string,
		said: { readonly id: string; readonly registeredAt: string },
	): boolean {
		const mac = this.#kept.get(id);

		if (mac === undefined || mac.store !== store || said.id !== id) {
			return false;
		}

		if (mac.registeredAt === undefined) {
			this.#kept.set(id, { ...mac, registeredAt: said.registeredAt });
		}

		return (mac.registeredAt ?? said.registeredAt) === said.registeredAt;
	}

	forget(id: string): void {
		this.#kept.delete(id);
		this.#since.delete(id);
		this.#seen.delete(id);
	}

	known(): ReadonlyArray<Known> {
		return knownOf(this.all.map(({ id }) => ({ id, keys: { machine: id } })));
	}
}

/** How a window ended for its holder. */
export interface Held {
	readonly kept: boolean;
	readonly why?: string;

	/** The Macs that have the joiner now. Where it kept nothing, the holder offers to remove it there. */
	readonly added: ReadonlyArray<Target>;

	/** What each Mac answered the approval. */
	readonly answers: ReadonlyArray<Answered>;

	/** The Macs that gave no answer, and may have it: the holder looks at their lists when it can. */
	readonly unsure: ReadonlyArray<Target>;

	/** The Macs that had it already with something else allowed than was just approved, and what. */
	readonly differs: ReadonlyArray<{ readonly target: Target; readonly agents: Agents }>;
}

export interface Holding {
	readonly window: string;

	/** The square code's text, while the window is open. */
	readonly code: () => Promise<string | undefined>;

	/** Whether it came to ask for the six digits. */
	readonly asks: Promise<boolean>;

	/** Types the six digits. Whether they were taken at all, right or wrong. */
	readonly type: (digits: string) => boolean;

	/** The three digits, if it came to show them. */
	readonly shows: Promise<string | undefined>;
	readonly done: Promise<Held>;
}

/** How a window ended for its joiner. */
export interface Joined {
	readonly kept: boolean;
	readonly why?: string;
}

export interface Joining {
	/** The six digits, if it came to show them. */
	readonly shows: Promise<string | undefined>;

	/** Whether it came to ask for the three digits. */
	readonly asks: Promise<boolean>;

	/** Types the three digits. Whether they were taken at all, right or wrong. */
	readonly type: (digits: string) => boolean;
	readonly done: Promise<Joined>;
}

/** How many Macs one window may add a device to, as their names and keys have to fit in one message. */
const MOST_MACS = 16;

/** Why a window ended early. Thrown and caught in this file alone. */
class Ended extends Data.TaggedError("Ended")<{ readonly why: string }> {}

const say = (line: Line, message: Said) => {
	line.say(JSON.stringify(message));
};

/** What was heard, if it is one of the messages that may come next. Anything else ends the window. */
const oneOf = <Type extends Said["type"]>(
	heard: Heard,
	...types: ReadonlyArray<Type>
): SaidOf<Type> => {
	if ("closed" in heard) {
		throw new Ended({ why: `closed with ${heard.closed}` });
	}

	const said = "binary" in heard ? undefined : readPairing(heard.said);

	const expected = (one: Said | undefined): one is SaidOf<Type> =>
		one !== undefined && types.some((type) => type === one.type);

	if (!expected(said)) {
		throw new Ended({ why: "out of turn" });
	}

	return said;
};

/** Digits a person types, once, and only while they are asked for. */
const typing = () => {
	const typed = Promise.withResolvers<string>();
	const asks = Promise.withResolvers<boolean>();
	let taking = false;

	return {
		typed: typed.promise,
		asks: asks.promise,
		ask: () => {
			taking = true;
			asks.resolve(true);
		},
		end: () => {
			taking = false;
			asks.resolve(false);
		},
		type: (digits: string) => {
			if (!taking) {
				return false;
			}

			taking = false;
			typed.resolve(digits);

			return true;
		},
	};
};

/** The digits, unless something came first: nothing may, while a side waits for them. */
const typedBefore = async (typed: Promise<string>, next: Promise<Heard>): Promise<string> => {
	const first = await Promise.race([typed, next]);

	if (!Predicate.isString(first)) {
		oneOf(first);
		throw new Ended({ why: "out of turn" });
	}

	return first;
};

const newSide = (device: Device, side: "holder" | "joiner"): Revealed => ({
	statement: statementOf(device, side),
	random: b64u(randomBytes(16)),
});

/** Takes what the other side revealed, if it is what it committed to and the rules allow it. */
const takeReveal = async (
	{ device, known }: Self,
	side: "holder" | "joiner",
	commit: string,
	{ statement, random }: SaidOf<"reveal">,
	refuse: () => void,
): Promise<Revealed> => {
	// Said to the other side, as one of the two has to be updated. It is all that can be told of such keys.
	if (statement.keys.alg !== ALG) {
		refuse();
		throw new Ended({ why: UNKNOWN_KEYS });
	}

	if ((await commitOf({ statement, random })) !== commit) {
		throw new Ended({ why: "not what it committed to" });
	}

	const { keys } = statementOf(device, side);
	const fault = await statementFault(statement, side, keys, known());

	if (fault !== undefined) {
		throw new Ended({ why: `its statement: ${fault}` });
	}

	return { statement, random };
};

const isEnded = (error: unknown): error is Ended => Predicate.isTagged(error, "Ended");

/** Why the other side refused. What it says of that isn't signed, so it only decides what is shown. */
const refusedBy = ({ because }: SaidOf<"refused">) =>
	new Ended({ why: because === UNKNOWN_KEYS ? "it doesn't know our keys" : "refused" });

/** Runs one side to its end. Only its own endings are caught. */
const ending = async (run: () => Promise<void>): Promise<Joined> => {
	try {
		await run();

		return { kept: true };
	} catch (error) {
		if (isEnded(error)) {
			return { kept: false, why: error.why };
		}

		throw error;
	}
};

/**
 * Closes this side's end. One that has just said its last word leaves the closing to the other, whose
 * answer to it `theirs` is, as a word said just before a close may never be passed on.
 */
const finish = (line: Line, theirs: Promise<Heard> | undefined): void => {
	if (theirs === undefined) {
		line.close();
	} else {
		void theirs.then(() => {
			line.close();
		});
	}
};

/** The holder's side, on a line of its window. */
const hold = (
	self: Self,
	window: string,
	line: Line,
	targets: ReadonlyArray<Target>,
	agents: Agents,
): Holding => {
	const mine = newSide(self.device, "holder");
	const commit = commitOf(mine);
	const six = typing();
	const three = Promise.withResolvers<string | undefined>();
	const added: Array<Target> = [];
	const answers: Array<Answered> = [];
	const unsure: Array<Target> = [];
	const differs: Array<{ readonly target: Target; readonly agents: Agents }> = [];
	let early: Heard | undefined;
	let open = true;
	let theirs: Promise<Heard> | undefined;

	/** Nothing may come before this side has answered, and once the window has ended nothing is sent. */
	const stillOpen = (): void => {
		if (early !== undefined) {
			oneOf(early);
		}
	};

	const approveOn = async (target: Target, both: Both, proof: Signatures): Promise<void> => {
		const number = await target.number();

		if (number === undefined) {
			answers.push("unreachable");

			return;
		}

		const bytes = approveBytes(await transcriptOf(both), target.id, number, agents);
		const signature = await self.device.approval.sign(bytes);

		stillOpen();
		const answer = await target.approve({ both, proof, agents, number, signature });

		if (answer === undefined) {
			unsure.push(target);

			return;
		}

		answers.push(answer);

		if (answer === "added" || !Predicate.isString(answer)) {
			added.push(target);
		}

		if (!Predicate.isString(answer) && answer.already !== agents) {
			differs.push({ target, agents: answer.already });
		}
	};

	const run = async (): Promise<void> => {
		say(line, { type: "commit", commit: await commit });
		const committed = oneOf(await line.next(), "commit");
		say(line, { type: "reveal", ...mine });
		const revealed = oneOf(await line.next(), "reveal");

		const joiner = await takeReveal(self, "joiner", committed.commit, revealed, () => {
			say(line, { type: "refused", because: UNKNOWN_KEYS });
			theirs = line.next();
		});

		const both = { holder: mine, joiner };
		const transcript = await transcriptOf(both);
		const proved = oneOf(await line.next(), "proof", "refused");

		if (proved.type === "refused") {
			throw refusedBy(proved);
		}

		const { signatures: proof, scanned } = proved;

		if (!(await signedByEach(joiner.statement.keys, proof, proofBytes("joiner", transcript)))) {
			throw new Ended({ why: "its proof" });
		}

		const next = line.next();
		void next.then((heard) => {
			early = heard;
		});
		six.ask();

		if ((await typedBefore(six.typed, next)) !== (await sixDigits(both))) {
			throw new Ended({ why: "the six digits" });
		}

		for (const target of targets) {
			// oxlint-disable-next-line no-await-in-loop -- one Mac after another
			await approveOn(target, both, proof);
		}

		stillOpen();

		if (added.length === 0) {
			say(line, { type: "refused" });
			theirs = next;
			throw new Ended({ why: "no Mac added it" });
		}

		const macs = added.map(({ id, alg, name }) => ({ id, alg, name }));

		say(line, {
			type: "approved",
			signatures: await self.prove("holder", both),
			macs,
			signature: await self.device.approval.sign(macsBytes(transcript, macs)),
		});
		three.resolve(scanned ? undefined : await threeDigits(both));

		if (oneOf(await next, "kept", "refused").type === "refused") {
			throw new Ended({ why: "the new device kept nothing" });
		}
	};

	const held = async (): Promise<Held> => {
		const ended = await ending(run);
		open = false;
		six.end();
		three.resolve(undefined);
		finish(line, theirs);

		return { ...ended, added, answers, unsure, differs };
	};

	return {
		window,
		code: async () => {
			const text = squareCode({ window, commit: await commit });

			return open ? text : undefined;
		},
		asks: six.asks,
		type: six.type,
		shows: three.promise,
		done: held(),
	};
};

/** Checks the holder's answer whole, before anything in it is used. */
const checkApproved = async (
	{ device, known }: Self,
	both: Both,
	{ signatures, macs, signature }: SaidOf<"approved">,
): Promise<void> => {
	const { keys } = both.holder.statement;
	const transcript = await transcriptOf(both);

	if (!(await signedByEach(keys, signatures, proofBytes("holder", transcript)))) {
		throw new Ended({ why: "the holder's proof" });
	}

	if (!(await verified(keys.approval, signature, macsBytes(transcript, macs)))) {
		throw new Ended({ why: "the holder's word for the Macs" });
	}

	const mine = await idsOf(statementOf(device, "joiner").keys);

	if (
		macs.length === 0 ||
		macs.length > MOST_MACS ||
		new Set(macs.map(({ id }) => id)).size !== macs.length ||
		macs.some(
			({ id }) =>
				[mine.person, mine.approval, mine.machine].includes(id) ||
				known().some((one) => one.key === id && (one.id !== id || one.role !== "machine")),
		)
	) {
		throw new Ended({ why: "a Mac that can't be" });
	}
};

const sameBytes = (a: string, b: string) => {
	const [left, right] = [fromB64u(a), fromB64u(b)];

	return left.length === 32 && right.length === 32 && left.every((byte, n) => byte === right[n]);
};

/** The joiner's side, on a line of its window. With `scan`, what it read in the holder's square code. */
const join = (self: Self, store: string, line: Line, scan: Scan | undefined): Joining => {
	const mine = newSide(self.device, "joiner");
	const six = Promise.withResolvers<string | undefined>();
	const three = typing();
	let theirs: Promise<Heard> | undefined;

	/** Says this side's last word. */
	const sayLast = (word: "kept" | "refused", next: Promise<Heard>, because?: string): void => {
		say(line, word === "kept" ? { type: word } : { type: word, ...(because && { because }) });
		theirs = next;
	};

	/** Only whoever scanned is sure of the holder by now. What its proof said of it doesn't count. */
	const typeThree = async (both: Both, next: Promise<Heard>): Promise<void> => {
		three.ask();

		if ((await typedBefore(three.typed, next)) !== (await threeDigits(both))) {
			throw new Ended({ why: "the three digits" });
		}
	};

	const run = async (): Promise<void> => {
		say(line, { type: "commit", commit: await commitOf(mine) });
		const committed = oneOf(await line.next(), "commit");

		if (scan !== undefined && !sameBytes(committed.commit, scan.commit)) {
			throw new Ended({ why: "not the holder whose screen was scanned" });
		}

		say(line, { type: "reveal", ...mine });
		const revealed = oneOf(await line.next(), "reveal");

		const holder = await takeReveal(self, "holder", committed.commit, revealed, () => {
			sayLast("refused", line.next(), UNKNOWN_KEYS);
		});

		const both = { holder, joiner: mine };
		const signatures = await self.prove("joiner", both);
		say(line, { type: "proof", signatures, scanned: scan !== undefined });
		six.resolve(await sixDigits(both));
		const answer = oneOf(await line.next(), "approved", "refused");

		if (answer.type === "refused") {
			throw refusedBy(answer);
		}

		const next = line.next();

		try {
			await checkApproved(self, both, answer);
			await (scan === undefined ? typeThree(both, next) : undefined);
		} catch (error) {
			sayLast("refused", next);
			throw error;
		}

		self.keep([...answer.macs], store);
		sayLast("kept", next);
	};

	const joined = async (): Promise<Joined> => {
		const ended = await ending(run);
		six.resolve(undefined);
		three.end();
		finish(line, theirs);

		return ended;
	};

	return { shows: six.promise, asks: three.asks, type: three.type, done: joined() };
};

const HOUR = 3_600_000;

const WINDOWS_AN_HOUR = 5;

/** Opens a window and holds it. `opened` is when this device opened each of its windows. */
export const openWindow = async (
	self: Self,
	service: Service,
	time: Time,
	opened: Array<number>,
	targets: ReadonlyArray<Target>,
	agents: Agents,
): Promise<Holding> => {
	if (opened.filter((at) => time.always() - at < HOUR).length >= WINDOWS_AN_HOUR) {
		throw new Error("5 windows were opened in the last hour.");
	}

	if (targets.length > MOST_MACS) {
		throw new Error(`At most ${MOST_MACS} Macs at a time.`);
	}

	opened.push(time.always());
	const { id, seat } = await service.openWindow(self.device);
	const called = await service.joinWindow(id, seat);

	if (!("line" in called)) {
		throw new Error("The window can't be held.");
	}

	return hold(self, id, called.line, targets, agents);
};

/** Joins a window, and that one only. */
export const joinWindow = async (
	self: Self,
	service: Service,
	window: string,
	scan?: Scan,
): Promise<Joining> => {
	const called = await service.joinWindow(window);

	if (!("line" in called)) {
		throw new Error("The window can't be joined.");
	}

	return join(self, service.store, called.line, scan);
};

/**
 * A person with both screens in front of them, who types on each what the other shows, and nothing
 * where nothing is shown.
 */
export const typeBoth = async (holding: Holding, joining: Joining) => {
	const six = await joining.shows;

	if (six !== undefined && (await holding.asks)) {
		holding.type(six);
	}

	const three = await holding.shows;

	if (three !== undefined && (await joining.asks)) {
		joining.type(three);
	}

	return { held: await holding.done, joined: await joining.done };
};
