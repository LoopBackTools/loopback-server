import { Result, Schema } from "effect";

/** The most one client frame may hold, in bytes. */
export const MAX_FRAME_BYTES = 64 * 1024;

/**
 * The most text one edit may insert, in UTF-8 bytes, so a single frame cannot grow a source by
 * much.
 */
export const MAX_EDIT_INSERT_BYTES = 32 * 1024;

/**
 * One replacement in a document's source. Offsets are UTF-16 positions into the source before the
 * edit, as a CodeMirror ChangeSet's JSON gives them.
 */
export interface Change {
	readonly from: number;
	readonly to: number;
	readonly insert: string;
}

/** The colours of the canvas's presence palette: a peer's tone is a slot from 0 to 7. */
export const PALETTE_SIZE = 8;

/** The most a pointer's `saying` or an edit's `says` may hold, in characters. */
export const MAX_WORDS = 140;

/** The most targets one selection may name. */
const MAX_TARGETS = 200;

/**
 * The most documents one `hello` may name: far more than a thread shows, and few enough that the
 * room's answer to one frame stays small.
 */
const MAX_HELLO_DOCS = 200;

const Whole = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Words = Schema.String.check(Schema.isMaxLength(MAX_WORDS));

/** Which source an act is on: a diagram block of a version, at a revision of its working source. */
const SourceAtSchema = Schema.Struct({ block: Whole, version: Whole, rev: Whole });

export interface SourceAt {
	readonly block: number;
	readonly version: number;
	readonly rev: number;
}

/**
 * What a pointer or a selection is on, by what the statement map says a statement declares, never
 * by line alone: lines move under someone else's edit, ids don't.
 */
const TargetSchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("box"), id: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("group"), id: Schema.String }),
	Schema.Struct({
		kind: Schema.Literal("arrow"),
		from: Schema.String,
		to: Schema.String,
		nth: Whole,
	}),
	Schema.Struct({ kind: Schema.Literal("column"), id: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("row"), nth: Whole }),
	Schema.Struct({ kind: Schema.Literal("task"), id: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("cell"), row: Whole, column: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("lines"), start: Whole, end: Whole }),
]);

export type Target = typeof TargetSchema.Type;

/** One replacement: offsets are whole numbers, the only ones `applyChanges` can be trusted with. */
const ChangeSchema: Schema.Codec<Change> = Schema.Struct({
	from: Whole,
	to: Whole,
	insert: Schema.String,
});

const HelloSchema = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("hello"),
	docs: Schema.Array(Schema.Struct({ at: SourceAtSchema })).check(
		Schema.isMaxLength(MAX_HELLO_DOCS),
	),
});

/** A pointer that has left the canvas. */
const POINTER_GONE = {
	v: Schema.Literal(1),
	t: Schema.Literal("pointer"),
	at: SourceAtSchema,
	gone: Schema.Literal(true),
};

/** A pointer on the canvas: where it is, what it is over, and what its holder is saying. */
const POINTER_AT = {
	v: Schema.Literal(1),
	t: Schema.Literal("pointer"),
	at: SourceAtSchema,
	x: Schema.optionalKey(Schema.Finite),
	y: Schema.optionalKey(Schema.Finite),
	over: Schema.optionalKey(
		Schema.Struct({ target: TargetSchema, x: Schema.Finite, y: Schema.Finite }),
	),
	dragging: Schema.optionalKey(Schema.Boolean),
	saying: Schema.optionalKey(Words),
};

// The gone frame is tried first: a struct ignores keys it doesn't name, so the other would take it.
const PointerSchema = Schema.Union([Schema.Struct(POINTER_GONE), Schema.Struct(POINTER_AT)]);

const SELECT = {
	v: Schema.Literal(1),
	t: Schema.Literal("select"),
	at: SourceAtSchema,
	targets: Schema.Array(TargetSchema).check(Schema.isMaxLength(MAX_TARGETS)),
	caret: Schema.optionalKey(Whole),
};

const SelectSchema = Schema.Struct(SELECT);

const EditSchema = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("edit"),
	at: SourceAtSchema,
	changes: Schema.Array(ChangeSchema),
	says: Words,
});

/** What a page sends its room: each revision's frames are frozen with it (scripts/room-frames.ts). */
export const ClientFrameSchema = Schema.Union([
	HelloSchema,
	PointerSchema,
	SelectSchema,
	EditSchema,
]);

export type Hello = typeof HelloSchema.Type;

export type PointerIn = typeof PointerSchema.Type;

export type SelectIn = typeof SelectSchema.Type;

export type EditIn = typeof EditSchema.Type;

export type ClientFrame = typeof ClientFrameSchema.Type;

const decodeFrame = Schema.decodeUnknownResult(ClientFrameSchema);

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** What a client sent, or `invalid`: too large, not JSON, not a frame this room knows. */
export const decodeClientFrame = (text: string): ClientFrame | { readonly t: "invalid" } => {
	if (byteLength(text) > MAX_FRAME_BYTES) {
		return { t: "invalid" };
	}

	let json: unknown;

	try {
		json = JSON.parse(text);
	} catch {
		return { t: "invalid" };
	}

	const decoded = decodeFrame(json);

	return Result.isSuccess(decoded) ? decoded.success : { t: "invalid" };
};

/** Someone in the room, as the room admitted them. */
export interface Peer {
	readonly id: string;
	readonly name: string;
	readonly kind: "person" | "agent";
	readonly tone: number;
	readonly canEdit: boolean;
	readonly clients: ReadonlyArray<string>;
}

export interface Admitted {
	readonly v: 1;
	readonly t: "admitted";
	readonly client: string;
	readonly you: string;
	readonly peers: ReadonlyArray<Peer>;
	/**
	 * How many pointer frames, and as many selection frames, the room relays from this socket each
	 * second: the canvas throttles each to it. The room drops what comes faster, and closes with 1008
	 * a socket whose pointers, selections and hellos in one second come to more than four times it.
	 * Optional, so a client reads an admission that doesn't say it.
	 */
	readonly hz?: number;
}

export interface Peers {
	readonly v: 1;
	readonly t: "peers";
	readonly peers: ReadonlyArray<Peer>;
}

export type PointerOut = PointerIn & { readonly by: string; readonly client: string };

export type SelectOut = SelectIn & { readonly by: string; readonly client: string };

export interface Edited {
	readonly v: 1;
	readonly t: "edited";
	readonly at: SourceAt;
	readonly changes: ReadonlyArray<Change>;
	readonly says: string;
	readonly by: string;
	readonly client: string;
	/** Set on an update replayed to a client catching up on hello: it happened while that client was away, so it is history, not news. */
	readonly past?: true;
}

export interface SourceOut {
	readonly v: 1;
	readonly t: "source";
	readonly at: SourceAt;
	readonly source: string;
}

export interface Refused {
	readonly v: 1;
	readonly t: "refused";
	readonly at?: SourceAt;
	readonly reason: "cannot-edit" | "behind" | "stale" | "too-large" | "invalid";
	readonly rev?: number;
}

export type ServerFrame = Admitted | Peers | PointerOut | SelectOut | Edited | SourceOut | Refused;

/** Who sent a frame the room relays, and from which of their sockets. */
const SENT_BY = { by: Schema.String, client: Schema.String };

const PeerSchema: Schema.Codec<Peer> = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	kind: Schema.Literals(["person", "agent"]),
	tone: Whole,
	canEdit: Schema.Boolean,
	clients: Schema.Array(Schema.String),
});

const AdmittedSchema: Schema.Codec<Admitted> = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("admitted"),
	client: Schema.String,
	you: Schema.String,
	peers: Schema.Array(PeerSchema),
	hz: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
});

const PeersSchema: Schema.Codec<Peers> = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("peers"),
	peers: Schema.Array(PeerSchema),
});

// Gone first, as a pointer coming in is decoded.
const PointerOutSchema: Schema.Codec<PointerOut> = Schema.Union([
	Schema.Struct({ ...POINTER_GONE, ...SENT_BY }),
	Schema.Struct({ ...POINTER_AT, ...SENT_BY }),
]);

const SelectOutSchema: Schema.Codec<SelectOut> = Schema.Struct({ ...SELECT, ...SENT_BY });

const EditedSchema: Schema.Codec<Edited> = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("edited"),
	at: SourceAtSchema,
	changes: Schema.Array(ChangeSchema),
	says: Schema.String,
	...SENT_BY,
	past: Schema.optionalKey(Schema.Literal(true)),
});

const SourceOutSchema: Schema.Codec<SourceOut> = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("source"),
	at: SourceAtSchema,
	source: Schema.String,
});

const RefusedSchema: Schema.Codec<Refused> = Schema.Struct({
	v: Schema.Literal(1),
	t: Schema.Literal("refused"),
	at: Schema.optionalKey(SourceAtSchema),
	reason: Schema.Literals(["cannot-edit", "behind", "stale", "too-large", "invalid"]),
	rev: Schema.optionalKey(Whole),
});

/** What a room sends its pages: each revision's frames are frozen with it (scripts/room-frames.ts). */
export const ServerFrameSchema: Schema.Codec<ServerFrame> = Schema.Union([
	AdmittedSchema,
	PeersSchema,
	PointerOutSchema,
	SelectOutSchema,
	EditedSchema,
	SourceOutSchema,
	RefusedSchema,
]);

const decodeServer = Schema.decodeUnknownResult(ServerFrameSchema);

/**
 * What a room sent, as a client reads it, or none: not JSON, or not a frame this client knows, as
 * one from a later room may not be. A room's frame is never limited in size, as a source can be
 * large.
 */
export const decodeServerFrame = (text: string): ServerFrame | undefined => {
	let json: unknown;

	try {
		json = JSON.parse(text);
	} catch {
		return undefined;
	}

	const decoded = decodeServer(json);

	return Result.isSuccess(decoded) ? decoded.success : undefined;
};
