/**
 * Writes `connect-v1.json`: bytes, ids, digits, signatures, messages and a Mac's pass that every side of
 * Connect must agree on, whatever it is written in. Run it by hand, with `node vectors/make.ts`, only when
 * the contract changes. `vectorsText` makes the file's text and writes nothing; the run writes it.
 *
 * It is written from the contract with Node's `crypto`, and imports nothing of the package, so the
 * package's own code (WebCrypto) is checked against a second writing of the same rules.
 *
 * Every key is made from a phrase in the file: its private key is the SHA-256 of that phrase. They are
 * for tests and open nothing. An ML-DSA signature is made with fresh randomness each time, so the run
 * reads the file it replaces and keeps, for each signature it needs, the first one written there that
 * verifies over the same bytes with the same key, signing anew only where none does. Run again on the same
 * contract, it writes the same file, and test/domain/make.test.ts holds the file to that: a value or a
 * signature changed by hand makes it write another. A reader verifies the signatures here and never
 * expects to make the same.
 *
 * One signature here isn't ours: the test vector of the specification that names `ml-dsa-87` for a signed
 * call (httpsig-pq.json), so not every check is of our own making.
 */
import {
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
	sign,
	verify,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import theirs from "./httpsig-pq.json" with { type: "json" };

type Field = string | Buffer | undefined;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest();
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** A label and its fields: each a 4-byte big-endian length, then its bytes. Text is UTF-8, as it is. */
const fields = (...values: ReadonlyArray<Field>): Buffer =>
	Buffer.concat(
		values.map((value) => {
			const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value ?? "");

			const length = Buffer.alloc(4);
			length.writeUInt32BE(bytes.length);

			return Buffer.concat([length, bytes]);
		}),
	);

interface Key {
	readonly phrase: string;
	readonly public: string;
	readonly id: string;
	readonly bytes: Buffer;
	readonly private: KeyObject;
	/** The public half, as Node verifies with it. */
	readonly publicKey: KeyObject;
}

/** The one kind of key a device has, as RFC 9964 names it. */
const ALG = "ML-DSA-87";

/** What a private key of that kind is in PKCS #8 (RFC 9881), up to its 32-byte seed. */
const SEED_FOLLOWS = Buffer.from("3034020100300b060960864801650304031304228020", "hex");

const privateOf = (seed: Uint8Array) =>
	createPrivateKey({ key: Buffer.concat([SEED_FOLLOWS, seed]), format: "der", type: "pkcs8" });

const publicOf = (key: KeyObject) => String(createPublicKey(key).export({ format: "jwk" })["pub"]);

/** The key whose private half is the SHA-256 of `phrase`. */
const keyOf = (phrase: string): Key => {
	const secret = privateOf(sha256(phrase));
	const pub = publicOf(secret);

	return {
		phrase,
		bytes: Buffer.from(pub, "base64url"),
		public: pub,
		// RFC 7638: the required members alone, which RFC 9964 gives, in this order, with no spaces.
		id: b64u(sha256(`{"alg":"${ALG}","kty":"AKP","pub":"${pub}"}`)),
		private: secret,
		publicKey: createPublicKey(secret),
	};
};

/** How many bytes an ML-DSA-87 signature is (FIPS 204): 6,170 characters in base64url. */
const SIGNATURE_BYTES = 4627;

/**
 * The signatures written in `text`, in its order: each run of base64 or base64url characters, as in a
 * value or in a `Signature` header, that reads as a signature's number of bytes.
 */
const signaturesIn = (text: string) =>
	(text.match(/[\w+/-]+={0,2}/g) ?? [])
		.map((run) => Buffer.from(run, "base64"))
		.filter((bytes) => bytes.length === SIGNATURE_BYTES);

/** A signature by `key` over `bytes`, in base64url. */
type Signer = (key: Key, bytes: Uint8Array) => string;

/**
 * Signs with the first signature written in `previous` that verifies over `bytes` with the key's public
 * half, and anew only where none does. Verifying is the only test of one kept, never where it was written.
 */
const signerFrom = (previous: string | undefined): Signer => {
	const written = signaturesIn(previous ?? "");

	return (key, bytes) =>
		b64u(
			written.find((signature) => verify(null, bytes, key.publicKey, signature)) ??
				sign(null, bytes, key.private),
		);
};

interface Device {
	readonly kind: "mac" | "phone";
	readonly name: string;
	readonly person: Key;
	readonly approval: Key;
	readonly machine?: Key;
}

const idOf = (device: Device) => (device.machine ?? device.person).id;

const statementOf = (side: string, device: Device) =>
	fields(
		"loopback-connect/statement/1",
		side,
		idOf(device),
		device.kind,
		device.name,
		ALG,
		device.machine?.bytes,
		device.person.bytes,
		device.approval.bytes,
	);

/** Something of each key a device has, by its role. A phone has no machine key, and so no such member. */
const eachKey = <A>({ person, approval, machine }: Device, of: (key: Key) => A) =>
	machine === undefined
		? { person: of(person), approval: of(approval) }
		: { person: of(person), approval: of(approval), machine: of(machine) };

const statementJson = (side: string, device: Device) => ({
	side,
	id: idOf(device),
	kind: device.kind,
	name: device.name,
	keys: { alg: ALG, ...eachKey(device, (key) => key.public) },
});

const mac: Device = {
	kind: "mac",
	name: "Study Mac",
	person: keyOf("loopback-connect test: mac person"),
	approval: keyOf("loopback-connect test: mac approval"),
	machine: keyOf("loopback-connect test: mac machine"),
};

const phone: Device = {
	kind: "phone",
	name: "Zo\u00e9\u2019s iPhone",
	person: keyOf("loopback-connect test: phone person"),
	approval: keyOf("loopback-connect test: phone approval"),
};

const other: Device = {
	kind: "mac",
	name: "Work Mac",
	person: keyOf("loopback-connect test: other person"),
	approval: keyOf("loopback-connect test: other approval"),
	machine: keyOf("loopback-connect test: other machine"),
};

const machineOf = (device: Device) => {
	if (device.machine === undefined) {
		throw new Error("Not a Mac.");
	}

	return device.machine;
};

const store = hex(sha256("loopback-connect test: store"));
const randomOf = (what: string) => sha256(`loopback-connect test: ${what}`).subarray(0, 16);

// --- pairing ---

const holderRandom = randomOf("holder random");
const joinerRandom = randomOf("joiner random");
const holder = statementOf("holder", mac);
const joiner = statementOf("joiner", phone);
const both = [holder, joiner, holderRandom, joinerRandom];

const commitOf = (statement: Buffer, random: Buffer) =>
	b64u(sha256(fields("loopback-connect/commit/1", statement, random)));

const digitsOf = (label: string, modulo: bigint, width: number) =>
	(sha256(fields(label, ...both)).readBigUInt64BE(0) % modulo).toString().padStart(width, "0");

const transcript = sha256(fields("loopback-connect/transcript/1", ...both));
const proofOf = (side: string) => fields("loopback-connect/proof/1", side, transcript);
const number = sha256("loopback-connect test: a Mac's number");
const approve = fields("loopback-connect/approve/1", transcript, idOf(mac), number, "no");

const macs = fields(
	"loopback-connect/macs/1",
	transcript,
	...[mac, other].flatMap((each) => [idOf(each), ALG, each.name]),
);

const window = hex(randomOf("window"));

// --- a list ---

interface Entry {
	readonly entry: string;
	readonly device: Device;
	readonly approvedAt: string;
	readonly approvedBy: string;
	readonly agents: "no" | "list" | "read";
	readonly agentsBy: string;
}

const phoneEntry: Entry = {
	entry: "0f8fad5b-d9cb-469f-a165-70867728950e",
	device: phone,
	approvedAt: "2026-12-19T10:00:00.000Z",
	approvedBy: "this-mac",
	agents: "no",
	agentsBy: "this-mac",
};

const otherEntry: Entry = {
	entry: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
	device: other,
	approvedAt: "2026-12-19T10:05:00.000Z",
	approvedBy: phoneEntry.entry,
	agents: "list",
	agentsBy: phoneEntry.entry,
};

const entryOf = ({ entry, device, approvedAt, approvedBy, agents, agentsBy }: Entry) =>
	fields(
		"loopback-connect/entry/1",
		entry,
		idOf(device),
		device.kind,
		device.name,
		ALG,
		device.machine?.id,
		device.person.id,
		device.approval.id,
		approvedAt,
		approvedBy,
		agents,
		agentsBy,
	);

/** An entry names each key by its id. */
const entryJson = ({ device, ...entry }: Entry) => ({
	...entry,
	id: idOf(device),
	kind: device.kind,
	name: device.name,
	keys: { alg: ALG, ...eachKey(device, (key) => key.id) },
});

// Those listed and those shut out are each one field, itself a list, so an entry moved from the end of
// the first to the start of the second never leaves the print as it was.
const printOf = (
	last: Buffer | undefined,
	salt: Buffer,
	at: number,
	listed: ReadonlyArray<Entry>,
	shutOut: ReadonlyArray<Entry>,
) =>
	sha256(
		fields(
			"loopback-connect/list/1",
			last,
			salt,
			String(at),
			fields("loopback-connect/listed/1", ...listed.map(entryOf)),
			fields("loopback-connect/shut-out/1", ...shutOut.map(entryOf)),
		),
	);

const prints: Array<{
	number: number;
	salt: string;
	listed: Array<string>;
	shutOut: Array<string>;
	print: string;
}> = [];

let last: Buffer | undefined;

for (const [index, [listed, shutOut]] of [
	[[phoneEntry], []],
	[[phoneEntry, otherEntry], []],
	[[phoneEntry], [otherEntry]],
	[[], []],
].entries()) {
	const salt = sha256(`loopback-connect test: salt of list ${index + 1}`);
	last = printOf(last, salt, index + 1, listed ?? [], shutOut ?? []);
	prints.push({
		number: index + 1,
		salt: b64u(salt),
		listed: (listed ?? []).map(({ entry }) => entry),
		shutOut: (shutOut ?? []).map(({ entry }) => entry),
		print: b64u(last),
	});
}

const order = hex(randomOf("order"));
const orderNext = hex(randomOf("next order"));
const ask = hex(randomOf("ask"));
const askBefore = hex(randomOf("ask before"));
const out = [{ id: idOf(other), name: other.name }];

const granted: Entry = {
	...otherEntry,
	agents: "read",
	approvedBy: phoneEntry.entry,
	agentsBy: phoneEntry.entry,
};

// Its last field is the name of whoever had approved the device, as the Mac has it, so the person sees
// it signed beside what they let back in. Nobody did where the Mac itself had, and it is empty.
const grantOf = (entry: Entry, approverName: string) =>
	fields("loopback-connect/grant/1", idOf(mac), number, entryOf(entry), approverName);

const grantedByThisMac: Entry = { ...phoneEntry, agents: "list" };

// It names the service and the store too, so nobody turns it on at a service of their own.
const service = "https://app.loopback.tools";

// Its last field says what the Mac's list may be: `empty` where Connect may go on only while nobody is on it.
const onOf = (list: "empty" | "any") =>
	fields("loopback-connect/on/1", idOf(mac), number, service, store, list);

// --- kept ---

// A Mac that a phone adds. What its person signs after their last check says which Macs its agents may reach.
// It never leaves that Mac. The second Mac's key is named here, as nothing else is of it.
const added = statementOf("joiner", other);
const addedBy = statementOf("holder", phone);
const addedBoth = [addedBy, added, holderRandom, joinerRandom];
const addedTranscript = sha256(fields("loopback-connect/transcript/1", ...addedBoth));
const second = keyOf("loopback-connect test: second mac machine");
const third = keyOf("loopback-connect test: third mac machine");

const keptNumber = sha256("loopback-connect test: a number for what is kept");

const keptOf = (given: Buffer, at: string, of: string, ids: ReadonlyArray<string>) =>
	fields("loopback-connect/kept/1", addedTranscript, given, at, of, ...ids);

const keptMacs = [idOf(mac), second.id];
const kept = keptOf(keptNumber, service, store, keptMacs);
const addedProof = fields("loopback-connect/proof/1", "joiner", addedTranscript);

/** The node id that every other Mac gives this one, worked out from its key: a version 8 UUID. */
const nodeOf = (device: Device) => {
	const bytes = Buffer.from(
		sha256(fields("loopback-connect/node/1", idOf(device))).subarray(0, 16),
	);

	bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
	bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);

	return hex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
};

// --- a Mac's pass ---

const passKey = sha256("loopback-connect test: pass key");
const passed = fields("loopback-connect/pass/1", store, machineOf(mac).bytes);

const pass = {
	header: "Loopback-Connect-Pass-Token",
	key: b64u(passKey),
	store,
	machine: machineOf(mac).public,
	bytes: hex(passed),
	pass: b64u(createHmac("sha256", passKey).update(passed).digest()),
};

// --- a signed request ---

const url = `https://app.loopback.tools/connect/v1/stores/${store}/address`;
const body = '{"way":"your-address","address":"https://mac.example.com"}';
const digest = `sha-256=:${sha256(body).toString("base64")}:`;

const parameters =
	`("@method" "@target-uri" "content-digest");created=1797674400` +
	`;nonce="${b64u(randomOf("nonce"))}";keyid="${machineOf(mac).public}"` +
	`;alg="ml-dsa-87";tag="loopback-connect-1"`;

const base = [
	`"@method": PUT`,
	`"@target-uri": ${url}`,
	`"content-digest": ${digest}`,
	`"@signature-params": ${parameters}`,
].join("\n");

const register = fields("loopback-connect/register/1", store, statementOf("device", phone));

const keysOf = (device: Device) =>
	eachKey(device, (key) => ({ phrase: key.phrase, public: key.public, id: key.id }));

// --- the messages of a Mac's WebSocket ---

const byDevice = { device: idOf(other) };

const state = { type: "state", doing: "awake", version: "0.12.2" };

// --- theirs ---

const theirKey = privateOf(Buffer.from(theirs.seed, "hex"));

if (
	publicOf(theirKey) !== theirs.public ||
	!verify(
		null,
		Buffer.from(theirs.base),
		createPublicKey(theirKey),
		Buffer.from(theirs.signature, "base64url"),
	)
) {
	throw new Error("The specification's own test vector isn't good here.");
}

/**
 * The text of `connect-v1.json`, made from `previous`, the text it replaces if there is one, whose
 * signatures it keeps wherever they still verify.
 */
export const vectorsText = (previous: string | undefined): string => {
	const signed = signerFrom(previous);

	const signatures = (device: Device, bytes: Uint8Array) =>
		eachKey(device, (key) => signed(key, bytes));

	const seenOf = (at: number, print: string) => ({
		number: at,
		print,
		sig: signed(
			machineOf(mac),
			fields("loopback-connect/seen/1", String(at), Buffer.from(print, "base64url")),
		),
	});

	const seen = seenOf(2, prints[1]?.print ?? "");
	const after = seenOf(3, prints[2]?.print ?? "");

	/** What a Mac signs of a removal: the app's number and what was to go stand before those it shut out. */
	const removedOf = (by: string, id: string, gone: typeof out) =>
		fields(
			"loopback-connect/removed/1",
			order,
			by,
			id,
			...gone.flatMap((each) => [each.id, each.name]),
			String(after.number),
			Buffer.from(after.print, "base64url"),
			Buffer.from(after.sig, "base64url"),
		);

	/** The bytes signed, and the signature over them. */
	const made = (key: Key, bytes: Uint8Array) => ({
		bytes: hex(bytes),
		signature: signed(key, bytes),
	});

	const turnedOn = (list: "empty" | "any") => ({
		mac: idOf(mac),
		number: b64u(number),
		service,
		store,
		list,
		...made(mac.approval, onOf(list)),
	});

	const removedBy = (bytes: Buffer) => made(machineOf(mac), bytes);

	const removed = {
		device: {
			order,
			ask,
			...byDevice,
			out,
			seen: after,
			...removedBy(removedOf(ask, byDevice.device, out)),
		},
		another: {
			about:
				"The same Mac's true answer to the same order, where the service asked it for another device. An app that asked for the one in `device` must turn it down.",
			order,
			ask,
			device: idOf(phone),
			out: [],
			seen: after,
			...removedBy(removedOf(ask, idOf(phone), [])),
		},
		earlier: {
			about:
				"The same Mac's true answer about the same device under the same order, with another `ask`, as from when the device was removed before. An app that drew the one in `device` must turn it down.",
			order,
			ask: askBefore,
			...byDevice,
			out,
			seen: after,
			...removedBy(removedOf(askBefore, byDevice.device, out)),
		},
	};

	/**
	 * Each message, and for one to the Mac whether it is the first on its connection, which says how it has to
	 * be read. In the last list is what a Mac closes the connection at: passed over, a removal would be lost.
	 */
	const messages = {
		toMac: [
			{ about: "the first, with none held", first: true, message: { type: "seen", waiting: [] } },
			{
				about: "the first, with the one held, and two removals to come",
				first: true,
				message: { type: "seen", seen, waiting: [order, orderNext] },
			},
			{
				about: "the first, with a new pass",
				first: true,
				message: { type: "seen", seen, waiting: [], pass: pass.pass },
			},
			{ about: "an answer, with none held before", first: false, message: { type: "seen" } },
			{
				about: "an answer, with the one held before",
				first: false,
				message: { type: "seen", seen },
			},
			{
				about: "a removal",
				first: false,
				message: { type: "removal", order, ask, ...byDevice },
			},
			{ about: "the Mac's tunnel changed", first: false, message: { type: "tunnel" } },
		],
		fromMac: [
			{ about: "its state, where the service held none", message: { ...state, seen } },
			{
				about: "its state, naming the one held, with its address",
				message: {
					...state,
					address: "https://mac.example.com",
					seen: after,
					held: seen.print,
				},
			},
			{
				about: "a removal carried out",
				message: {
					type: "removed",
					order,
					ask,
					...byDevice,
					out,
					seen: after,
					held: seen.print,
					signature: removed.device.signature,
				},
			},
		],
		badlyFormed: [
			{
				about: "a removal without the number of whoever asked",
				first: false,
				message: { type: "removal", order, ...byDevice },
			},
			{
				about: "a removal that names no device, but an entry",
				first: false,
				message: { type: "removal", order, ask, entry: otherEntry.entry },
			},
			{
				about: "a first that doesn't say which removals wait",
				first: true,
				message: { type: "seen", seen },
			},
			{
				about: "a first that says how many wait, and not which",
				first: true,
				message: { type: "seen", seen, waiting: 2 },
			},
		],
	};

	const vectors = {
		about:
			"Loopback Connect's shared test values. A key's private half is the SHA-256 of its phrase. `bytes` is hex, and everything else in bytes is base64url without padding. Every key is ML-DSA-87, and its private half is that seed. Signatures are ML-DSA-87 over `bytes`, pure and with an empty context, so check them and never expect to make the same. `theirs` is the test vector of the specification that names `ml-dsa-87` for a signed call: its signature is over `base`, and isn't ours. A pass is an HMAC-SHA-256 over its `bytes`, always the same. A message in `badlyFormed` closes the connection.",
		keys: { mac: keysOf(mac), phone: keysOf(phone), other: keysOf(other) },
		fields: [
			{
				values: ["loopback-connect/example/1", "ab", "c"],
				bytes: hex(fields("loopback-connect/example/1", "ab", "c")),
			},
			{
				values: ["loopback-connect/example/1", "a", "bc"],
				bytes: hex(fields("loopback-connect/example/1", "a", "bc")),
			},
			{
				values: ["loopback-connect/example/1", null, "Zoe\u0301"],
				bytes: hex(fields("loopback-connect/example/1", undefined, "Zoe\u0301")),
			},
		],
		store,
		pairing: {
			window,
			holder: {
				statement: statementJson("holder", mac),
				bytes: hex(holder),
				random: b64u(holderRandom),
				commit: commitOf(holder, holderRandom),
				proof: { bytes: hex(proofOf("holder")), signatures: signatures(mac, proofOf("holder")) },
			},
			joiner: {
				statement: statementJson("joiner", phone),
				bytes: hex(joiner),
				random: b64u(joinerRandom),
				commit: commitOf(joiner, joinerRandom),
				proof: { bytes: hex(proofOf("joiner")), signatures: signatures(phone, proofOf("joiner")) },
			},
			scan: `loopback-connect/scan/1 ${window} ${commitOf(holder, holderRandom)}`,
			transcript: b64u(transcript),
			digits: digitsOf("loopback-connect/digits/1", 1_000_000n, 6),
			digitsBack: digitsOf("loopback-connect/digits-back/1", 1000n, 3),
			approve: {
				mac: idOf(mac),
				number: b64u(number),
				agents: "no",
				...made(mac.approval, approve),
			},
			macs: {
				macs: [mac, other].map((each) => ({
					id: idOf(each),
					alg: ALG,
					name: each.name,
				})),
				...made(mac.approval, macs),
			},
		},
		kept: {
			about:
				"`approved` named `macs`, in this order, and the joiner's person signs `bytes`. Each in `refused` is a true signature over its own `bytes` by the key it names, and none is good for this `number` and these Macs, in this `store` of this `service`.",
			holder: { statement: statementJson("holder", phone), random: b64u(holderRandom) },
			joiner: { statement: statementJson("joiner", other), random: b64u(joinerRandom) },
			transcript: b64u(addedTranscript),
			number: b64u(keptNumber),
			service,
			store,
			macs: keptMacs,
			...made(other.person, kept),
			refused: [
				{
					about: "one Mac more",
					by: "person",
					...made(other.person, keptOf(keptNumber, service, store, [...keptMacs, third.id])),
				},
				{
					about: "one Mac fewer",
					by: "person",
					...made(other.person, keptOf(keptNumber, service, store, [idOf(mac)])),
				},
				{
					about: "the same Macs in another order",
					by: "person",
					...made(other.person, keptOf(keptNumber, service, store, keptMacs.toReversed())),
				},
				{
					about: "another number of the Mac's",
					by: "person",
					...made(
						other.person,
						keptOf(sha256("loopback-connect test: another number"), service, store, keptMacs),
					),
				},
				{
					about: "another service's address",
					by: "person",
					...made(other.person, keptOf(keptNumber, "https://loopback.example", store, keptMacs)),
				},
				{
					about: "another store",
					by: "person",
					...made(
						other.person,
						keptOf(
							keptNumber,
							service,
							hex(sha256("loopback-connect test: another store")),
							keptMacs,
						),
					),
				},
				{
					about: "the approval key in place of the person's",
					by: "approval",
					...made(other.approval, kept),
				},
				{
					about: "the joiner's `proof`, which says that it holds its keys and not whom it accepts",
					by: "person",
					...made(other.person, addedProof),
				},
			],
		},
		list: {
			entries: [phoneEntry, otherEntry].map((entry) => ({
				entry: entryJson(entry),
				bytes: hex(entryOf(entry)),
			})),
			versions: prints,
			seen,
			grant: {
				mac: idOf(mac),
				number: b64u(number),
				entry: entryJson(granted),
				approverName: phone.name,
				...made(phone.approval, grantOf(granted, phone.name)),
			},
			grantByThisMac: {
				mac: idOf(mac),
				number: b64u(number),
				entry: entryJson(grantedByThisMac),
				approverName: "",
				...made(mac.approval, grantOf(grantedByThisMac, "")),
			},
		},
		on: { empty: turnedOn("empty"), any: turnedOn("any") },
		nodes: [mac, other].map((each) => ({ id: idOf(each), node: nodeOf(each) })),
		register: {
			statement: statementJson("device", phone),
			bytes: hex(register),
			signatures: signatures(phone, register),
		},
		removed,
		theirs: {
			from: theirs.from,
			public: theirs.public,
			base: theirs.base,
			signature: theirs.signature,
		},
		pass,
		messages,
		request: {
			method: "PUT",
			url,
			body,
			headers: {
				"Content-Digest": digest,
				"Signature-Input": `connect=${parameters}`,
				Signature: `connect=:${Buffer.from(signed(machineOf(mac), Buffer.from(base)), "base64url").toString("base64")}:`,
			},
			base,
		},
	};

	return `${JSON.stringify(vectors, undefined, "\t")}\n`;
};

if (import.meta.main) {
	const file = join(import.meta.dirname, "connect-v1.json");

	writeFileSync(file, vectorsText(existsSync(file) ? readFileSync(file, "utf8") : undefined));
}
