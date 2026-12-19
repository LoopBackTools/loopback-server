/**
 * Everything the contract has a device hash or sign, worked out from its sections 1 and 2 alone, with
 * the rules a statement has to pass. A field that is itself a list is written by a call of its own.
 */
import type {
	ApprovedMac,
	Keys,
	Kind,
	Side,
	Signatures,
	Statement,
} from "../../src/contract/index.ts";
import { b64u, fields, fromB64u, sha256 } from "./keys.ts";
import { exactly } from "./messages.ts";

export type Agents = "no" | "list" | "read";

/** A device on a Mac's list. `approvedBy` and `agentsBy` name an entry, or `this-mac`. */
export interface Entry {
	readonly entry: string;
	readonly id: string;
	readonly kind: Kind;
	readonly name: string;
	readonly keys: Readonly<Keys>;
	readonly approvedAt: string;
	readonly approvedBy: string;
	readonly agents: Agents;
	readonly agentsBy: string;
}

export const THIS_MAC = "this-mac";

type Told = Readonly<Omit<Statement, "keys">> & { readonly keys: Readonly<Keys> };

const keyField = (key: string | undefined) => (key === undefined ? undefined : fromB64u(key));

/** A key's id: the RFC 7638 thumbprint, whose members are in this order and no other. */
export const idOf = async (key: string): Promise<string> => {
	const bytes = fromB64u(key);
	const [x, y] = [b64u(bytes.slice(1, 33)), b64u(bytes.slice(33))];

	return b64u(
		await sha256(
			new Uint8Array(new TextEncoder().encode(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`)),
		),
	);
};

/** A Mac's node id, worked out from its id and never taken from what it says: a version 8 UUID. */
export const nodeIdOf = async (mac: string): Promise<string> => {
	const bytes = (await sha256(fields("loopback-connect/node/1", mac))).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

	return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
};

const pointOf = async (key: string): Promise<CryptoKey | undefined> => {
	const bytes = exactly(key, 65);

	if (bytes?.[0] !== 4) {
		return undefined;
	}

	try {
		return await crypto.subtle.importKey(
			"raw",
			bytes,
			{ name: "ECDSA", namedCurve: "P-256" },
			true,
			["verify"],
		);
	} catch {
		return undefined;
	}
};

/** Whether `signature` is `key`'s over `bytes`. */
export const verified = async (
	key: string,
	signature: string,
	bytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> => {
	const [point, raw] = [await pointOf(key), exactly(signature, 64)];

	return (
		point !== undefined &&
		raw !== undefined &&
		(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, point, raw, bytes))
	);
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
	keys: Readonly<Keys>,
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
		...macs.flatMap(({ id, name, machine }) => [id, name, fromB64u(machine)]),
	);

// --- the list -------------------------------------------------------------------------------------

export const entryField = (one: Entry) =>
	fields(
		"loopback-connect/entry/1",
		one.entry,
		one.id,
		one.kind,
		one.name,
		keyField(one.keys.machine),
		fromB64u(one.keys.person),
		fromB64u(one.keys.approval),
		one.approvedAt,
		one.approvedBy,
		one.agents,
		one.agentsBy,
	);

const inOrder = (entries: ReadonlyArray<Entry>) =>
	entries.toSorted((a, b) => (a.entry < b.entry ? -1 : 1)).map(entryField);

/** The print of a version, from the print of the version before it: empty for the first. */
export const printOf = async (
	last: string,
	number: number,
	listed: ReadonlyArray<Entry>,
	shutOut: ReadonlyArray<Entry>,
): Promise<string> =>
	b64u(
		await sha256(
			fields(
				"loopback-connect/list/1",
				fromB64u(last),
				String(number),
				fields("loopback-connect/listed/1", ...inOrder(listed)),
				fields("loopback-connect/shut-out/1", ...inOrder(shutOut)),
			),
		),
	);

export const seenBytes = (number: number, print: string) =>
	fields("loopback-connect/seen/1", String(number), fromB64u(print));

export const removedBytes = (
	order: string,
	out: ReadonlyArray<{ readonly id: string; readonly name: string }>,
	seen: { readonly number: number; readonly print: string; readonly sig: string },
) =>
	fields(
		"loopback-connect/removed/1",
		order,
		...out.flatMap(({ id, name }) => [id, name]),
		String(seen.number),
		fromB64u(seen.print),
		fromB64u(seen.sig),
	);

/** To raise `agents`, or let back in a device that was shut out: the entry as it will stand. */
export const grantBytes = (mac: string, number: string, entry: Entry, approver: string) =>
	fields("loopback-connect/grant/1", mac, fromB64u(number), entryField(entry), approver);

/** To turn Connect on at this Mac, with the service at one address and one store there. */
export const onBytes = (mac: string, number: string, address: string, store: string) =>
	fields("loopback-connect/on/1", mac, fromB64u(number), address, store);

// --- a statement's rules --------------------------------------------------------------------------

/** A key a reader knows already, whose it is, and what for. */
export interface Known {
	readonly id: string;
	readonly role: keyof Keys;
	readonly key: string;
}

export const knownOf = (
	devices: ReadonlyArray<{ readonly id: string; readonly keys: Readonly<Partial<Keys>> }>,
): ReadonlyArray<Known> =>
	devices.flatMap(({ id, keys }) =>
		(["person", "approval", "machine"] as const).flatMap((role) => {
			const key = keys[role];

			return key === undefined ? [] : [{ id, role, key }];
		}),
	);

export const sameKeys = (a: Readonly<Keys>, b: Readonly<Keys>) =>
	a.person === b.person && a.approval === b.approval && a.machine === b.machine;

/**
 * Whether a name may be taken. One with half a character in it has no one form in UTF-8, and a control
 * character or a line or paragraph separator is refused.
 */
const nameHolds = (name: string) => {
	const { length } = Array.from(name.normalize("NFC"));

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

/** What is wrong with a statement as one for `side`, if anything is. */
export const statementFault = async (
	statement: Told,
	side: Side,
	own: Readonly<Keys>,
	known: ReadonlyArray<Known>,
): Promise<string | undefined> => {
	const { id, kind, name, keys } = statement;
	const theirs = knownOf([{ id, keys }]);

	if (statement.side !== side) {
		return "its side";
	}

	if (
		theirs.length !== (kind === "mac" ? 3 : 2) ||
		(kind === "mac") !== (keys.machine !== undefined)
	) {
		return "how many keys it has";
	}

	if (new Set(theirs.map(({ key }) => key)).size !== theirs.length) {
		return "a key with two roles";
	}

	const points = await Promise.all(theirs.map(async ({ key }) => pointOf(key)));

	if (points.includes(undefined)) {
		return "a key that isn't one";
	}

	if (id !== (await idOf(keys.machine ?? keys.person))) {
		return "its id";
	}

	if (theirs.some(({ key }) => [own.person, own.approval, own.machine].includes(key))) {
		return "a key of ours";
	}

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
