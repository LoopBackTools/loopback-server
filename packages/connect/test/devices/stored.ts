/**
 * What a Mac keeps in protected storage: one item, which holds all of it, and which a write replaces
 * only while the stamp it read is still there. It outlives the daemon, so a test can start a Mac again
 * on it, or put an old copy of it back.
 */
import type { Seen } from "../../src/contract/index.ts";
import { b64u, randomBytes } from "./keys.ts";
import { THIS_MAC } from "./signed.ts";
import type { Removing, Entry } from "./signed.ts";

/** A device shut out with a removed one, and the name of whoever had approved it: empty for this Mac. */
export interface ShutOutEntry {
	readonly entry: Entry;
	readonly approver: string;
}

/**
 * What a removal shut out, kept until its order is finished, so that it can be answered again. It is kept
 * under its `ask` and what was to go as well: a service that lies can send two removals under one order, and
 * neither may be answered with the other's names.
 */
export interface Answer extends Removing {
	readonly out: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** What this Mac shows one service with every call, as that service gave it. */
export interface Passes {
	/** The one a connection was last accepted with. */
	readonly pass: string;

	/** One that came with a first `seen` since, of a newer key. It is tried first, and that says which goes. */
	readonly newer?: string;

	/** Whether `pass` was last refused. It is tried on, until the app gives another. */
	readonly refused: boolean;
}

/** The pass for the next call for a connection. */
export const nextPass = (passes: Passes | undefined) => passes?.newer ?? passes?.pass;

/** What is kept once a connection with the pass `used` was accepted, and brought a newer one if it did. */
export const passAccepted = (used: string, newer: string | undefined): Passes => ({
	pass: used,
	...(newer !== undefined && newer !== used && { newer }),
	refused: false,
});

/** What is kept once the pass `used` was refused. */
export const passRefused = (passes: Passes | undefined, used: string): Passes | undefined => {
	if (passes?.newer === used) {
		return { pass: passes.pass, refused: passes.refused };
	}

	return passes?.pass === used ? { ...passes, refused: true } : passes;
};

/** Where a service is, and the store of the person's there. */
export interface Where {
	readonly address: string;
	readonly store: string;
}

/**
 * A service this Mac moved from before it had heard that Connect is off there. Until it has, it would go
 * on vouching for the list as it was.
 */
export interface Owed extends Where {
	/** The last `seen` it gave this Mac, if this daemon heard one. */
	readonly gave?: Seen;

	/** The one that turned Connect off there. */
	readonly seen: Seen;

	/** When the Mac left, by its own clock, and only to be shown. */
	readonly leftAt: string;

	/** What this Mac shows that service. */
	readonly passes?: Passes | undefined;
}

/** The service this Mac asks is part of it, and is read from nowhere else. */
export interface Stored extends Where {
	readonly number: number;
	readonly print: string;

	/** The print of every version before this one, and of every `seen` it was cleared for. */
	readonly past: ReadonlyArray<string>;
	readonly listed: ReadonlyArray<Entry>;

	/** Oldest first. */
	readonly shutOut: ReadonlyArray<ShutOutEntry>;
	readonly answers: ReadonlyArray<Answer>;

	/** The version it registered with, until the service has given back a `seen` since. */
	readonly expecting?: number | undefined;

	/** Whether Connect is on. */
	readonly on: boolean;

	/** Whether the service last said it doesn't know this Mac. */
	readonly refused: boolean;

	/** What this Mac shows the service it asks: none from a registration until a call was accepted. */
	readonly passes?: Passes | undefined;

	/** The services this Mac has left that haven't heard so, the one it left first before the others. */
	readonly owed: ReadonlyArray<Owed>;

	/** Whether the service this Mac asks hasn't given back the `seen` that turned Connect off here. */
	readonly owes: boolean;

	/** The id the service last accepted a registration under: none until it has. */
	readonly registeredAs?: string | undefined;

	/** The number of the last signed list this Mac took, which nothing lowers. */
	readonly listNumber: number;
}

export interface Item extends Stored {
	readonly stamp: string;
}

export class ProtectedStorage {
	/** Every item ever written, oldest first, as it was written. */
	readonly written: Array<string> = [];

	/** Whether it can be read. When it can't, it looks the same as if nothing were there. */
	readable = true;

	/** Whether it can be written. When it can't, it is still read as it was. */
	writable = true;
	#item: string | undefined;

	/** The id of the machine key that is in storage beside the item: none before the app has put one there. */
	keys: string | undefined;

	constructor(item?: string, keys?: string) {
		this.#item = item;
		this.keys = keys;
	}

	read(): Item | undefined {
		// oxlint-disable-next-line typescript/no-unsafe-return -- this class wrote it, from an `Item`
		return this.#item === undefined || !this.readable ? undefined : JSON.parse(this.#item);
	}

	/**
	 * Replaces the item whose stamp is `stamp`, or makes the first one. It fails if that isn't the stamp
	 * there now. The check and the write are one step.
	 */
	write(stamp: string | undefined, next: Stored): boolean {
		if (!this.readable || !this.writable || this.read()?.stamp !== stamp) {
			return false;
		}

		const item: Item = { ...next, stamp: b64u(randomBytes(16)) };
		this.#item = JSON.stringify(item);
		this.written.push(this.#item);

		return true;
	}

	/** The item exactly as it is stored. */
	copy(): string {
		return this.#item ?? "";
	}

	/** The item is gone, as when somebody deletes it. */
	lose(): void {
		this.#item = undefined;
	}

	/** Puts an earlier copy back, as restoring the Mac's storage from a backup would. */
	putBack(copy: string): void {
		this.#item = copy;
	}
}

/** Whether both are the same service, and the same store there. */
export const isSame = (one: Where, other: Where) =>
	one.address === other.address && one.store === other.store;

/** Whether this list, or any version before it, has `print`. */
export const has = (stored: Stored, print: string) =>
	stored.print === print || stored.past.includes(print);

const MOST_SHUT_OUT = 64;

/**
 * Takes an entry out with everything it approved, and everything those approved, which are then among
 * those shut out. The one removed isn't kept. Wherever one that goes had set `agents`, it is `no` again.
 */
export const withoutBranch = (
	{ listed, shutOut }: Pick<Stored, "listed" | "shutOut">,
	first: Entry,
) => {
	const going = new Set([first.entry]);

	for (let before = 0; before !== going.size;) {
		before = going.size;

		for (const { entry, approvedBy } of listed) {
			if (going.has(approvedBy)) {
				going.add(entry);
			}
		}
	}

	const reset = (entry: Entry): Entry =>
		going.has(entry.agentsBy) ? { ...entry, agents: "no", agentsBy: THIS_MAC } : entry;

	const out = listed.filter(({ entry }) => going.has(entry));

	return {
		out,
		listed: listed.filter(({ entry }) => !going.has(entry)).map(reset),
		shutOut: [
			...shutOut.map(({ entry, approver }) => ({ entry: reset(entry), approver })),
			...out
				.filter((entry) => entry !== first)
				.map((entry) => ({ entry: reset(entry), approver: approverOf(listed, entry) })),
		].slice(-MOST_SHUT_OUT),
	};
};

/** The name of whoever approved a listed entry, as the Mac has it: empty for this Mac's own app. */
export const approverOf = (listed: ReadonlyArray<Entry>, { approvedBy }: Entry): string =>
	listed.find(({ entry }) => entry === approvedBy)?.name ?? "";
