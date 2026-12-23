import { isNumber, isObject, isText, listAt, objectAt } from "./json.ts";
import type { Json, JsonObject } from "./json.ts";

/**
 * Messages written from a revision's own document, as full as it lets them be: every field, each text
 * and list at its limit, and one of each member of every union. An older revision's readers are given
 * the latest's (`test/older-readers.test.ts` in the contract), and the latest's are given what an older
 * client may send. No one writes these by hand, so a field added to the spec is in them.
 */

const numberAt = (value: JsonObject, key: string): number | undefined => {
	const inner = value[key];

	return isNumber(inner) ? inner : undefined;
};

const SCHEMAS = "#/components/schemas/";

const INT32_MAX = 2 ** 31 - 1;

/** The most a number may be, where its schema says, and otherwise the least, or one. */
const whole = (schema: JsonObject): number =>
	numberAt(schema, "maximum") ??
	(schema["format"] === "int32" ? INT32_MAX : (numberAt(schema, "minimum") ?? 1));

/** What a text written by a pattern may be, by its pattern: no pattern says it of itself. */
export interface Written {
	readonly [pattern: string]: string;
}

/** The one at `at` of `of`, counting round: which of its variants a part gives the message's `at`th. */
const turn = <A>(of: ReadonlyArray<A>, at: number): A | undefined => of[at % of.length];

/**
 * Every message the schema `name` of `document` lets be written, each as full as it may be: as many as
 * its widest union has members, each part taking its own members in turn, so every one is in some
 * message. `written` holds a text for each pattern the document has.
 */
export const fullOf = (
	document: JsonObject,
	name: string,
	written: Written = {},
): ReadonlyArray<Json> => {
	const schemas = objectAt(objectAt(document, "components"), "schemas");

	const text = (schema: JsonObject): string => {
		const { format, pattern } = schema;

		if (format === "date-time") {
			return "2026-10-30T09:00:00.000Z";
		}

		if (isText(pattern)) {
			const sample = written[pattern];

			if (sample === undefined) {
				throw new Error(`Say what a text written by ${pattern} is.`);
			}

			return sample;
		}

		return "x".repeat(
			numberAt(schema, "maxLength") ?? Math.max(1, numberAt(schema, "minLength") ?? 1),
		);
	};

	/** Every variant of what `schema` takes. `inside` names the schemas it is within, as one may hold itself. */
	const variants = (schema: JsonObject, inside: ReadonlyArray<string>): ReadonlyArray<Json> => {
		const { $ref: ref } = schema;

		if (isText(ref)) {
			const to = ref.slice(SCHEMAS.length);

			return inside.includes(to) ? [] : variants(objectAt(schemas, to), [...inside, to]);
		}

		const union = [...listAt(schema, "anyOf"), ...listAt(schema, "oneOf")].filter(isObject);

		if (union.length > 0) {
			return union.flatMap((member) => variants(member, inside));
		}

		if (schema["const"] !== undefined) {
			return [schema["const"]];
		}

		if (schema["enum"] !== undefined) {
			return listAt(schema, "enum");
		}

		const { type } = schema;

		if (type === "string") {
			return [text(schema)];
		}

		if (type === "integer" || type === "number") {
			return [whole(schema)];
		}

		if (type === "boolean") {
			return [true, false];
		}

		if (type === "null") {
			return [null];
		}

		if (type === "array") {
			const items = variants(objectAt(schema, "items"), inside);
			const least = numberAt(schema, "minItems") ?? 0;

			if (items.length === 0) {
				return least === 0 ? [[]] : [];
			}

			const count = numberAt(schema, "maxItems") ?? Math.max(items.length, least);

			// Each list holds as many as it may, and the lists between them every item.
			return Array.from({ length: Math.ceil(items.length / Math.max(1, count)) }, (_, list) =>
				Array.from({ length: count }, (__, at) => turn(items, list * count + at) ?? null),
			);
		}

		if (type !== "object") {
			throw new Error(`Say how to write ${JSON.stringify(schema).slice(0, 200)}.`);
		}

		const required = new Set(listAt(schema, "required"));

		const parts = Object.entries(objectAt(schema, "properties")).map(
			([field, part]) => [field, isObject(part) ? variants(part, inside) : []] as const,
		);

		// One that must hold itself can't be written within itself.
		if (parts.some(([field, each]) => each.length === 0 && required.has(field))) {
			return [];
		}

		const held = parts.filter(([, each]) => each.length > 0);
		const count = Math.max(1, ...held.map(([, each]) => each.length));
		const rest = schema["additionalProperties"];
		const others = isObject(rest) ? variants(rest, inside) : [];

		return Array.from({ length: count }, (_, at) =>
			Object.fromEntries([
				...held.map(([field, each]) => [field, turn(each, at) ?? null] as const),
				...others.map((value, other) => [`other-${other}`, value] as const),
			]),
		);
	};

	return variants(objectAt(schemas, name), [name]);
};
