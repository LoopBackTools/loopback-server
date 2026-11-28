import { Predicate } from "effect";

/**
 * A diagram's `syntax` in the model is `"mermaid" | "dot"`, so every validator and reader still
 * takes dot, which an r4 session may send. What the tools list is Mermaid alone, so a new session
 * offers one language and the inbox draws and edits one.
 */

/** The `syntax` the tools list. */
const MERMAID = { type: "string", const: "mermaid" };

/** A JSON object, as a schema's `properties` and every schema are. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type -- a JSON Schema is any JSON object: its keys are whatever its writer named, which the walk reads and never assumes
type JsonObject = Record<string, unknown>;

/** Whether a value is a JSON object, as opposed to an array, a scalar or null. */
const isObject = (value: unknown): value is JsonObject =>
	Predicate.isObject(value) && !Array.isArray(value);

/** Keys that say nothing of which values a schema allows. */
const NOTES = new Set(["title", "description", "$comment"]);

/**
 * The values a string's schema allows, where it names every one: a `const`, an `enum`, or an
 * `anyOf` or `oneOf` of those, read as a set in any order and key order. Undefined for any other
 * shape, which may allow any value: a reader of it fails closed.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: this is the reading of whatever JSON a converter wrote under a property, which has no type until it is read
const valuesOf = (schema: unknown): ReadonlySet<unknown> | undefined => {
	if (!isObject(schema) || ("type" in schema && schema["type"] !== "string")) {
		return undefined;
	}

	const [key, ...others] = Object.keys(schema).filter((one) => one !== "type" && !NOTES.has(one));

	if (key === undefined || others.length > 0) {
		return undefined;
	}

	const value = schema[key];

	if (key === "const") {
		return new Set([value]);
	}

	if (!Array.isArray(value)) {
		return undefined;
	}

	if (key === "enum") {
		return new Set(value);
	}

	if (key !== "anyOf" && key !== "oneOf") {
		return undefined;
	}

	const union = new Set<unknown>();

	for (const member of value) {
		const values = valuesOf(member);

		if (values === undefined) {
			return undefined;
		}

		for (const one of values) {
			union.add(one);
		}
	}

	return union;
};

/**
 * Whether a schema allows exactly these values, in any order and spelling (`valuesOf`). For a shape
 * it can't read the answer is no, so a syntax written in one is narrowed.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: a property's schema is whatever JSON a converter wrote, read here through valuesOf
const allowsExactly = (schema: unknown, wanted: ReadonlyArray<string>): boolean => {
	const values = valuesOf(schema);

	return (
		values !== undefined &&
		values.size === wanted.length &&
		wanted.every((value) => values.has(value))
	);
};

/**
 * Whether an object schema may be a diagram block's: its `type` property allows `"diagram"`, or is a
 * shape `valuesOf` can't read, so a block in one is taken as a diagram's. With no `type` property
 * beside the `syntax` it may be one too (`type` in another `allOf` member, under `patternProperties`,
 * or in an `if`), as only a diagram block has a `syntax`.
 */
const mayBeDiagram = (properties: JsonObject): boolean => {
	if (!("type" in properties)) {
		return true;
	}

	const values = valuesOf(properties["type"]);

	return values === undefined || values.has("diagram");
};

/**
 * A tool's input schema as it is listed: each diagram block's `syntax` that allows anything but
 * Mermaid, in whatever shape it is written, narrowed to `{"type":"string","const":"mermaid"}`, and
 * every other schema as it was, key for key. What it is given is not changed.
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
		"syntax" in properties &&
		mayBeDiagram(properties) &&
		!allowsExactly(properties["syntax"], ["mermaid"])
	) {
		// oxlint-disable-next-line anti-slop/no-known-value-widening, quality/no-known-value-widening -- conflict: what is returned is a schema, whatever its shape, as the walk's result is
		return { ...narrowed, properties: { ...properties, syntax: MERMAID } };
	}

	return narrowed;
};
