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
