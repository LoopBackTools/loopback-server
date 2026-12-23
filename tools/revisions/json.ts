/**
 * JSON as a revision's document holds it, and what it is read by. Nothing of Effect's, whose `Predicate`
 * the packages read by, resolves from here.
 */

/** A JSON value, as a document holds it. */
export type Json = string | number | boolean | null | ReadonlyArray<Json> | JsonObject;

export interface JsonObject {
	readonly [key: string]: Json;
}

/** Whether a value is an object, not a list and not null. */
export const isObject = (value: Json | undefined): value is JsonObject =>
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- the guard itself, which every reader here branches on
	typeof value === "object" && value !== null && !Array.isArray(value);

export const isList = (value: Json | undefined): value is ReadonlyArray<Json> =>
	Array.isArray(value);

export const isText = (value: Json | undefined): value is string =>
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- the guard itself, as above
	typeof value === "string";

export const isNumber = (value: Json | undefined): value is number =>
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- the guard itself, as above
	typeof value === "number";

/** What `value` holds at `key` where that is an object, and an empty one otherwise. */
export const objectAt = (value: JsonObject, key: string): JsonObject => {
	const inner = value[key];

	return isObject(inner) ? inner : {};
};

/** What `value` holds at `key` where that is a list, and an empty one otherwise. */
export const listAt = (value: JsonObject, key: string): ReadonlyArray<Json> => {
	const inner = value[key];

	return isList(inner) ? inner : [];
};
