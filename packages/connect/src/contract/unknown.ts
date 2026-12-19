import { Schema, SchemaGetter } from "effect";

/** A socket message of a type this reader doesn't know, as from a newer revision. Readers pass over it. */
export interface UnknownMessage {
	readonly type: "unknown";
	/** The type it said it was. */
	readonly was: string;
}

/** The types this revision knows: one of these that didn't decode is badly formed, not newer. */
const KNOWN = new Set(["seen", "removal", "tunnel", "state", "removed"]);

export const unknownMessage = Schema.Struct({
	type: Schema.String.check(Schema.makeFilter((type) => !KNOWN.has(type))),
}).pipe(
	Schema.decodeTo(Schema.Struct({ type: Schema.Literal("unknown"), was: Schema.String }), {
		decode: SchemaGetter.transform(({ type }) => ({ type: "unknown" as const, was: type })),
		encode: SchemaGetter.transform(({ was }) => ({ type: was })),
	}),
);

/**
 * Any value of an enum this reader doesn't know, as from a newer revision, taken as `value`. It is the last
 * member of its union, so a value that is known never comes this far.
 */
export const unknownAs = <const Value extends string>(value: Value): Schema.Codec<Value> => {
	const anyText: Schema.Codec<Value, string> = Schema.String.pipe(
		Schema.decodeTo(Schema.Literal(value), {
			decode: SchemaGetter.transform(() => value),
			encode: SchemaGetter.transform(() => value),
		}),
	);

	// SAFETY: what it reads is any text, and what it gives and writes is always `value`. The codec is named by
	// those two, as every schema the generator writes is, so one that refers to the enum still fits its type.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	return anyText as Schema.Codec<Value>;
};
