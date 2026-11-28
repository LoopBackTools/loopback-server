import { Predicate } from "effect";

/**
 * A diagram's `syntax` in the model is `"mermaid" | "dot"`, so every validator and reader still
 * takes dot, which an r4 session may send. What the tools list is Mermaid alone, so a new session
 * offers one language and the inbox draws and edits one.
 */

/** The `syntax` the model's schema lists: both languages. */
const BOTH = JSON.stringify({ type: "string", enum: ["mermaid", "dot"] });

/** The `syntax` the tools list. */
const MERMAID = { type: "string", const: "mermaid" };

/** A JSON object, as a schema's `properties` and every schema are. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type -- a JSON Schema is any JSON object: its keys are whatever its writer named, which the walk reads and never assumes
type JsonObject = Record<string, unknown>;

/** Whether a value is a JSON object, as opposed to an array, a scalar or null. */
const isObject = (value: unknown): value is JsonObject =>
	Predicate.isObject(value) && !Array.isArray(value);

/** Whether an object schema is a diagram block's: its `type` property is the const `"diagram"`. */
const isDiagramBlock = (properties: JsonObject): boolean =>
	JSON.stringify(properties["type"]) === JSON.stringify({ type: "string", const: "diagram" });

/**
 * A tool's input schema as it is listed: each diagram block's `syntax` narrowed to
 * `{"type":"string","const":"mermaid"}`, and every other schema as it was, key for key. What it is
 * given is not changed.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: the walk takes any JSON a tool's schema holds, from the converter that made it, and hands back the same kind
export const narrowListing = (schema: unknown): unknown => {
	if (Array.isArray(schema)) {
		return schema.map(narrowListing);
	}

	if (!isObject(schema)) {
		return schema;
	}

	const narrowed = Object.fromEntries(
		Object.entries(schema).map(([key, value]) => [key, narrowListing(value)]),
	);

	const { properties } = narrowed;

	if (
		isObject(properties) &&
		isDiagramBlock(properties) &&
		JSON.stringify(properties["syntax"]) === BOTH
	) {
		// oxlint-disable-next-line anti-slop/no-known-value-widening, quality/no-known-value-widening -- conflict: what is returned is a schema, whatever its shape, as the walk's result is
		return { ...narrowed, properties: { ...properties, syntax: MERMAID } };
	}

	return narrowed;
};
