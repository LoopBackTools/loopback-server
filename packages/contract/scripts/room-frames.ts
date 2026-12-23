import { Schema } from "effect";
import { ClientFrameSchema, ServerFrameSchema } from "../src/room.ts";

/**
 * The frames of the room a thread is edited in, as JSON Schema, in the shape of an OpenAPI document's
 * schemas: what a page sends (`ClientFrame`) and what the room sends (`ServerFrame`). They travel
 * outside the contract's document, and a page on any revision still served speaks them, so each
 * revision's are frozen beside it (`revisions/<n>.room.json`, `freeze.ts`), and hold to its rule that
 * a later revision only adds (`test/revisions.test.ts`).
 */
export const roomFrames = () => ({
	components: {
		schemas: {
			ClientFrame: Schema.toJsonSchemaDocument(ClientFrameSchema).schema,
			ServerFrame: Schema.toJsonSchemaDocument(ServerFrameSchema).schema,
		},
	},
});
