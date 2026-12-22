/**
 * Everything the contract has a device hash or sign, worked out from its sections 1 and 2 alone, with
 * the rules a statement has to pass. A field that is itself a list is written by a call of its own.
 */
import type { ApprovedMac, Kind, Side, Signatures, Statement } from "../../src/contract/index.ts";
import {
	ALG,
	b64u,
	fields,
	fromB64u,
	idOfBytes,
	PUBLIC_LENGTH,
	sha256,
	SIGNATURE_LENGTH,
} from "./keys.ts";
import { exactly } from "./messages.ts";

export type Agents = "no" | "list" | "read";

/**
 * A device's keys and what kind they are: each whole in a statement, and each by its id everywhere else.
 * The kind may be one this device doesn't know.
 */
export interface KeySet {
	readonly alg: string;
	readonly person: string;
	readonly approval: string;
	readonly machine?: string;
}

/** A device on a Mac's list. `approvedBy` and `agentsBy` name an entry, or `this-mac`. */
export interface Entry {
	readonly entry: string;
	readonly id: string;
	readonly kind: Kind;
	readonly name: string;

	/** Each key by its id. */
	readonly keys: KeySet;
	readonly approvedAt: string;
	readonly approvedBy: string;
	readonly agents: Agents;
	readonly agentsBy: string;
}

export const THIS_MAC = "this-mac";

export type Told = Readonly<Omit<Statement, "keys">> & { readonly keys: KeySet };

const keyField = (key: string | undefined) => (key === undefined ? undefined : fromB64u(key));

/** A key's id, from the bytes of the key that was just shown. */
export const idOf = async (key: string): Promise<string> => idOfBytes(fromB64u(key));

/** The same keys, each by its id. */
export const idsOf = async ({ alg, person, approval, machine }: KeySet): Promise<KeySet> => ({
	alg,
	person: await idOf(person),
	approval: await idOf(approval),
	...(machine !== undefined && { machine: await idOf(machine) }),
});

/** A Mac's node id, worked out from its id and never taken from what it says: a version 8 UUID. */
export const nodeIdOf = async (mac: string): Promise<string> => {
	const bytes = (await sha256(fields("loopback-connect/node/1", mac))).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

	return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
};

/** A public key's bytes. Any of that length are one. */
const keyBytes = (key: string) => exactly(key, PUBLIC_LENGTH);

/** Whether `signature` is `key`'s over `bytes`. */
export const verified = async (
	key: string,
	signature: string,
	bytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> => {
	const [raw, made] = [keyBytes(key), exactly(signature, SIGNATURE_LENGTH)];

	if (raw === undefined || made === undefined) {
		return false;
	}

	const imported = await crypto.subtle.importKey("raw-public", raw, { name: ALG }, true, [
		"verify",
	]);

	return crypto.subtle.verify({ name: ALG }, imported, made, bytes);
};

// --- pairing --------------------------------------------------------------------------------------

/** A statement and the random bytes its side committed to. */
export interface Revealed {
	readonly statement: Told;
	readonly random: string;
}

/** What both sides of a window know once each has revealed. */
export interface Both {
	readonly holder: Revealed;
	readonly joiner: Revealed;
}

export const statementField = ({ side, id, kind, name, keys }: Told) =>
	fields(
		"loopback-connect/statement/1",
		side,
		id,
		kind,
		name,
		keys.alg,
		keyField(keys.machine),
		fromB64u(keys.person),
		fromB64u(keys.approval),
	);

export const commitOf = async ({ statement, random }: Revealed): Promise<string> =>
	b64u(
		await sha256(fields("loopback-connect/commit/1", statementField(statement), fromB64u(random))),
	);

const overBoth = async (label: string, { holder, joiner }: Both) =>
	sha256(
		fields(
			label,
			statementField(holder.statement),
			statementField(joiner.statement),
			fromB64u(holder.random),
			fromB64u(joiner.random),
		),
	);

const digitsOf = (hash: Uint8Array<ArrayBuffer>, count: number) =>
	String(new DataView(hash.buffer).getBigUint64(0, false) % 10n ** BigInt(count)).padStart(
		count,
		"0",
	);

export const sixDigits = async (both: Both) =>
	digitsOf(await overBoth("loopback-connect/digits/1", both), 6);

export const threeDigits = async (both: Both) =>
	digitsOf(await overBoth("loopback-connect/digits-back/1", both), 3);

export const transcriptOf = async (both: Both) => overBoth("loopback-connect/transcript/1", both);

export const proofBytes = (side: Side, transcript: Uint8Array) =>
	fields("loopback-connect/proof/1", side, transcript);

/** One good signature from each key a statement names, and no other. */
export const signedByEach = async (
	keys: KeySet,
	signatures: Readonly<Signatures>,
	bytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> => {
	if ((keys.machine === undefined) !== (signatures.machine === undefined)) {
		return false;
	}

	const each = await Promise.all([
		verified(keys.person, signatures.person, bytes),
		verified(keys.approval, signatures.approval, bytes),
		keys.machine === undefined || signatures.machine === undefined
			? true
			: verified(keys.machine, signatures.machine, bytes),
	]);

	return each.every(Boolean);
};

export const approveBytes = (transcript: Uint8Array, mac: string, number: string, agents: string) =>
	fields("loopback-connect/approve/1", transcript, mac, fromB64u(number), agents);

export const macsBytes = (transcript: Uint8Array, macs: ReadonlyArray<Readonly<ApprovedMac>>) =>
	fields(
		"loopback-connect/macs/1",
		transcript,
		...macs.flatMap(({ id, alg, name }) => [id, alg, name]),
	);

/**
 * What a Mac's person signs, after their last check, of the Macs its agents may reach from then on. The
 * number is one of that Mac's own, used once, so that nobody can give the same again later.
 */
export const keptBytes = (
	transcript: Uint8Array,
	number: string,
	service: string,
	store: string,
	macs: ReadonlyArray<string>,
) => fields("loopback-connect/kept/1", transcript, fromB64u(number), service, store, ...macs);

// --- the list -------------------------------------------------------------------------------------

export const entryField = (one: Entry) =>
	fields(
		"loopback-connect/entry/1",
		one.entry,
		one.id,
		one.kind,
		one.name,
		one.keys.alg,
		one.keys.machine,
		one.keys.person,
		one.keys.approval,
		one.approvedAt,
		one.approvedBy,
		one.agents,
		one.agentsBy,
	);

const inOrder = (entries: ReadonlyArray<Entry>) =>
	entries.toSorted((a, b) => (a.entry < b.entry ? -1 : 1)).map(entryField);

/**
 * The print of a version, from the print of the version before it: empty for the first. `salt` is 32
 * random bytes of that version's own, so no two are alike: neither a Mac's first list and the one it
 * began with before, nor two made from one version at the same time.
 */
export const printOf = async (
	last: string,
	salt: string,
	number: number,
	listed: ReadonlyArray<Entry>,
	shutOut: ReadonlyArray<Entry>,
): Promise<string> =>
	b64u(
		await sha256(
			fields(
				"loopback-connect/list/1",
				fromB64u(last),
				fromB64u(salt),
				String(number),
				fields("loopback-connect/listed/1", ...inOrder(listed)),
				fields("loopback-connect/shut-out/1", ...inOrder(shutOut)),
			),
		),
	);

export const seenBytes = (number: number, print: string) =>
	fields("loopback-connect/seen/1", String(number), fromB64u(print));

/**
 * A removal as a Mac was asked for it: its order, the number drawn by whoever asked for it, and the
 * device that is to go.
 */
export interface Removing {
	readonly order: string;
	readonly ask: string;
	readonly device: string;
}

/** Those of a removal, or of an answer to one, without whatever else is beside them. */
export const askedIn = ({ order, ask, device }: Removing): Removing => ({ order, ask, device });

/** Whether both are the same removal: another number or another device under its order is another one. */
export const isSameAsked = (one: Removing, other: Removing) =>
	one.order === other.order && one.ask === other.ask && one.device === other.device;

/** What a Mac signs of a removal: which it was and which device was to go, whom it shut out, and its `seen`. */
export const removedBytes = (
	{ order, ask, device }: Removing,
	out: ReadonlyArray<{ readonly id: string; readonly name: string }>,
	seen: { readonly number: number; readonly print: string; readonly sig: string },
) =>
	fields(
		"loopback-connect/removed/1",
		order,
		ask,
		device,
		...out.flatMap(({ id, name }) => [id, name]),
		String(seen.number),
		fromB64u(seen.print),
		fromB64u(seen.sig),
	);

/** To raise `agents`, or let back in a device that was shut out: the entry as it will stand. */
export const grantBytes = (mac: string, number: string, entry: Entry, approver: string) =>
	fields("loopback-connect/grant/1", mac, fromB64u(number), entryField(entry), approver);

/** A signed grant: whoever signed it sends their whole approval key along, as the Mac has only its id. */
export interface Grant {
	readonly alg: string;
	readonly approval: string;
	readonly signature: string;
}

/**
 * What turning Connect on says of the Mac's list: `empty` where it may be done only while nobody is on it,
 * and `any` where it may be done whoever is.
 */
export type OnList = "empty" | "any";

/** To turn Connect on at this Mac, with the service at one address, one store there, and what its list may be. */
export const onBytes = (
	mac: string,
	number: string,
	address: string,
	store: string,
	list: OnList,
) => fields("loopback-connect/on/1", mac, fromB64u(number), address, store, list);

// --- a statement's rules --------------------------------------------------------------------------

/** A key a reader knows already by its id, whose it is, and what for. */
export interface Known {
	readonly id: string;
	readonly role: "person" | "approval" | "machine";
	readonly key: string;
}

export const knownOf = (
	devices: ReadonlyArray<{ readonly id: string; readonly keys: Partial<KeySet> }>,
): ReadonlyArray<Known> =>
	devices.flatMap(({ id, keys }) =>
		(["person", "approval", "machine"] as const).flatMap((role) => {
			const key = keys[role];

			return key === undefined ? [] : [{ id, role, key }];
		}),
	);

/** Whether both name exactly the same keys, each in its role. */
export const sameKeys = (a: KeySet, b: KeySet) =>
	a.alg === b.alg && a.person === b.person && a.approval === b.approval && a.machine === b.machine;

/** What is wrong with keys of a kind this device doesn't know. It says so to the other side. */
export const UNKNOWN_KEYS = "keys.unknown";

/**
 * Whether a name may be taken. One with half a character in it has no one form in UTF-8, and a control
 * character or a line or paragraph separator is refused.
 */
const nameHolds = (name: string) => {
	const { length } = Array.from(name);

	return name.isWellFormed() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) && length >= 1 && length <= 64;
};

/** A name as a screen shows it: what draws nothing, or turns text round, is a mark. */
export const shownName = (name: string) =>
	name
		.normalize("NFC")
		.replaceAll(
			/[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
			"\u{FFFD}",
		);

/**
 * What is wrong with a statement as one for `side`, if anything is. `own` are the reader's own keys, whole,
 * and `known` are by their ids.
 */
export const statementFault = async (
	statement: Told,
	side: Side,
	own: KeySet,
	known: ReadonlyArray<Known>,
): Promise<string | undefined> => {
	const { id, kind, name, keys } = statement;
	const whole = knownOf([{ id, keys }]).map(({ key }) => key);

	if (statement.side !== side) {
		return "its side";
	}

	// Nothing else can be told of one: its keys have another length.
	if (keys.alg !== ALG) {
		return UNKNOWN_KEYS;
	}

	if (
		whole.length !== (kind === "mac" ? 3 : 2) ||
		(kind === "mac") !== (keys.machine !== undefined)
	) {
		return "how many keys it has";
	}

	if (new Set(whole).size !== whole.length) {
		return "a key with two roles";
	}

	if (whole.some((key) => keyBytes(key) === undefined)) {
		return "a key that isn't one";
	}

	const ids = await idsOf(keys);

	if (id !== (ids.machine ?? ids.person)) {
		return "its id";
	}

	if (whole.some((key) => [own.person, own.approval, own.machine].includes(key))) {
		return "a key of ours";
	}

	const theirs = knownOf([{ id, keys: ids }]);

	if (
		theirs.some(({ key, role }) =>
			known.some((one) => one.key === key && (one.id !== id || one.role !== role)),
		)
	) {
		return "a key another has";
	}

	return nameHolds(name) ? undefined : "its name";
};

// --- the square code ------------------------------------------------------------------------------

export interface Scan {
	readonly window: string;
	readonly commit: string;
}

export const squareCode = ({ window, commit }: Scan) =>
	`loopback-connect/scan/1 ${window} ${commit}`;

/** The window and commitment in a square code, or nothing unless it is exactly the written form. */
export const readSquareCode = (text: string): Scan | undefined => {
	const [, window, commit] =
		/^loopback-connect\/scan\/1 ([0-9a-f]{32}) ([A-Za-z0-9_-]{43})$/.exec(text) ?? [];

	return window === undefined || commit === undefined || exactly(commit, 32) === undefined
		? undefined
		: { window, commit };
};
