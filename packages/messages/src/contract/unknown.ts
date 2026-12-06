import { Schema, SchemaGetter } from "effect";

/**
 * What a reader makes of a message it can't read: one of a kind it doesn't know, as it meets one
 * from a newer revision of Messages' contract. It keeps what it can still use and what the message
 * said it was, so that one entry is passed over instead of failing the page or the frame around it.
 * The generated schemas end each union a release can grow with one of these (scripts/schemas.ts),
 * as Loopback's contract does (packages/contract/src/unknown.ts). See docs/versioned-messages.md.
 */

/**
 * An entry of a kind this reader doesn't know: the kind `unknown`, what it was, and what every entry
 * carries (`EntryCommon`), so a reader's cursor still moves past it.
 */
export interface UnknownEntry {
	readonly kind: "unknown";
	/** The kind it said it was. */
	readonly was: string;
	readonly seq: number;
	readonly at: string;
}

/** What every entry has carried in every revision. */
const EntryFields = { seq: Schema.Number, at: Schema.String };

export const unknownEntry = Schema.Struct({ kind: Schema.String, ...EntryFields }).pipe(
	Schema.decodeTo(
		Schema.Struct({ kind: Schema.Literal("unknown"), was: Schema.String, ...EntryFields }),
		{
			decode: SchemaGetter.transform(({ kind, ...rest }) => ({
				...rest,
				kind: "unknown" as const,
				was: kind,
			})),
			encode: SchemaGetter.transform(({ was, ...rest }) => ({ ...rest, kind: was })),
		},
	),
);

/** A frame on the live socket of a type this reader doesn't know: the type `unknown`, and what it was. */
export interface UnknownFrame {
	readonly type: "unknown";
	/** The type it said it was. */
	readonly was: string;
}

/** Reads a live socket's frame of a type this reader doesn't know (`UnknownFrame`). Readers skip it. */
export const unknownFrame = Schema.Struct({ type: Schema.String }).pipe(
	Schema.decodeTo(Schema.Struct({ type: Schema.Literal("unknown"), was: Schema.String }), {
		decode: SchemaGetter.transform(({ type }) => ({ type: "unknown" as const, was: type })),
		encode: SchemaGetter.transform(({ was }) => ({ type: was })),
	}),
);
