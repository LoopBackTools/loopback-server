/**
 * What a device takes from the service and from another device, read as strictly as the contract says:
 * bytes in base64url only in their one exact form, a field it doesn't know passed over, and everything
 * else refused. Written from the contract, apart from the schemas the package generates.
 */
import { Option, Schema } from "effect";
import type { PairingMessage, Seen } from "../../src/contract/index.ts";
import { ALG, b64u, fromB64u, PUBLIC_LENGTH, SIGNATURE_LENGTH } from "./keys.ts";
import type { Removing } from "./signed.ts";

/** Bytes in base64url, or nothing unless it is their one exact form. */
export const exactly = (text: string, length: number): Uint8Array<ArrayBuffer> | undefined => {
	if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
		return undefined;
	}

	const bytes = fromB64u(text);

	return bytes.length === length && b64u(bytes) === text ? bytes : undefined;
};

const bytesOf = (length: number) =>
	Schema.String.check(Schema.makeFilter((text) => exactly(text, length) !== undefined));

const written = (pattern: RegExp) =>
	Schema.String.check(Schema.makeFilter((text) => pattern.test(text)));

const Hash = bytesOf(32);

const Signature = bytesOf(SIGNATURE_LENGTH);

const PublicKey = bytesOf(PUBLIC_LENGTH);

const Made = written(/^[0-9a-f]{32}$/);

const EntryId = written(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

const Count = Schema.Number.check(
	Schema.makeFilter((number) => Number.isSafeInteger(number) && number >= 0),
);

const AnySeen = Schema.Struct({ number: Count, print: Hash, sig: Signature });

const Signatures = Schema.Struct({
	person: Signature,
	approval: Signature,
	machine: Schema.optionalKey(Signature),
});

const AnyStatement = Schema.Struct({
	side: Schema.Literals(["holder", "joiner", "device"]),
	id: Hash,
	kind: Schema.Literals(["mac", "phone"]),
	name: Schema.String,
	keys: Schema.Union([
		Schema.Struct({
			alg: Schema.Literal(ALG),
			person: PublicKey,
			approval: PublicKey,
			machine: Schema.optionalKey(PublicKey),
		}),
		// Of a kind this device doesn't know, which it has to tell from one that is badly formed.
		Schema.Struct({
			alg: Schema.String.check(Schema.makeFilter((alg) => alg !== ALG)),
			person: Schema.String,
			approval: Schema.String,
			machine: Schema.optionalKey(Schema.String),
		}),
	]),
});

const Typed = Schema.fromJsonString(Schema.Struct({ type: Schema.String }));

const typeOf = (text: string) =>
	Option.getOrUndefined(Schema.decodeUnknownOption(Typed)(text))?.type;

/**
 * The first `seen` on a connection: the last one the service holds, or none, how many removals wait, and a
 * newer pass where there is one to take.
 */
const FirstSeen = Schema.Struct({
	type: Schema.Literal("seen"),
	seen: Schema.optionalKey(AnySeen),
	waiting: Count,
	pass: Schema.optionalKey(Hash),
});

/** A later one. What only the first may say is passed over. */
const LaterSeen = Schema.Struct({
	type: Schema.Literal("seen"),
	seen: Schema.optionalKey(AnySeen),
});

/** Which removal it is, as both a `removal` and the answer to it say. */
const WHICH = {
	order: Made,
	ask: Made,
	entry: Schema.optionalKey(EntryId),
	device: Schema.optionalKey(Hash),
};

/** One of the two is named, and never both. */
const namesOne = Schema.makeFilter(
	({ entry, device }: Pick<Removing, "entry" | "device">) =>
		(entry === undefined) !== (device === undefined),
);

const RemovalMessage = Schema.Struct({ type: Schema.Literal("removal"), ...WHICH }).check(namesOne);

const TunnelMessage = Schema.Struct({ type: Schema.Literal("tunnel") });

const FirstToMac = Schema.Union([FirstSeen, RemovalMessage, TunnelMessage]);

const LaterToMac = Schema.Union([LaterSeen, RemovalMessage, TunnelMessage]);

/** What the service says, with all that only a first `seen` may say. */
export type FromService =
	| Removal
	| typeof TunnelMessage.Type
	| (typeof LaterSeen.Type & Partial<Pick<typeof FirstSeen.Type, "waiting" | "pass">>);

export type Removal = typeof RemovalMessage.Type;

const firstFromService = Schema.decodeUnknownOption(Schema.fromJsonString(FirstToMac));

const laterFromService = Schema.decodeUnknownOption(Schema.fromJsonString(LaterToMac));

/**
 * What the service said: a message, `unknown` for a type from a later revision, which is passed over,
 * or nothing for one that is badly formed, which closes the connection. Until the first `seen` has come on
 * it, a `seen` has to be one.
 */
export const readFromService = (
	text: string,
	hadFirst: boolean,
): FromService | "unknown" | undefined => {
	const type = typeOf(text);

	if (type !== undefined && !["seen", "removal", "tunnel"].includes(type)) {
		return "unknown";
	}

	return Option.getOrUndefined(hadFirst ? laterFromService(text) : firstFromService(text));
};

const Waiting = Schema.fromJsonString(Schema.Struct({ waiting: Schema.Unknown }));

/**
 * Whether the first message on a connection, which couldn't be read, still says that a removal waits. It
 * counts whatever is wrong with the rest of it, or with the number.
 */
export const saysOneWaits = (text: string): boolean =>
	Option.match(Schema.decodeUnknownOption(Waiting)(text), {
		onNone: () => false,
		onSome: ({ waiting }) => waiting !== 0,
	});

const Pairing = Schema.Union([
	Schema.Struct({ type: Schema.Literal("commit"), commit: Hash }),
	Schema.Struct({
		type: Schema.Literal("reveal"),
		statement: AnyStatement,
		random: bytesOf(16),
	}),
	Schema.Struct({ type: Schema.Literal("proof"), signatures: Signatures, scanned: Schema.Boolean }),
	Schema.Struct({
		type: Schema.Literal("approved"),
		signatures: Signatures,
		macs: Schema.Array(Schema.Struct({ id: Hash, alg: Schema.String, name: Schema.String })),
		signature: Signature,
	}),
	Schema.Struct({ type: Schema.Literal("kept") }),
	Schema.Struct({
		type: Schema.Literal("refused"),
		because: Schema.optionalKey(Schema.String),
	}),
]);

export type Said = typeof Pairing.Type;

export type SaidOf<Type extends PairingMessage["type"]> = Extract<Said, { readonly type: Type }>;

const pairing = Schema.decodeUnknownOption(Schema.fromJsonString(Pairing));

/** What the other side of a window said, or nothing for anything the contract doesn't have there. */
export const readPairing = (text: string): Said | undefined =>
	new TextEncoder().encode(text).length > 65_536 ? undefined : Option.getOrUndefined(pairing(text));

export const isPublicKey = Schema.is(PublicKey);

/** Whether a statement handed over on this Mac is in the contract's form. */
export const isStatement = Schema.is(AnyStatement);

export const isSignatures = Schema.is(Signatures);

export const isSeen = Schema.is(AnySeen);

/** A `seen` as the wire writes it. */
export type SeenSaid = Readonly<Seen>;

const FromMac = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("state"),
		doing: Schema.Literals(["awake", "asleep", "updating"]),
		version: Schema.String,
		seen: AnySeen,
		held: Schema.optionalKey(Hash),
	}),
	Schema.Struct({
		type: Schema.Literal("removed"),
		...WHICH,
		out: Schema.Array(Schema.Struct({ id: Hash, name: Schema.String })),
		seen: AnySeen,
		held: Schema.optionalKey(Hash),
		signature: Signature,
	}).check(namesOne),
]);

/** What a Mac said to the service, which the tester reads as the service would. */
export const readFromMac = Schema.decodeUnknownSync(Schema.fromJsonString(FromMac));
