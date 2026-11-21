/**
 * A JSON value, as a request's body, a tool's arguments or a log line holds one. Effect's
 * `Schema.Json` is the same type, declared beside its schema of that name, which the spread rule
 * takes for a class's instance.
 */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | JsonObject;

/** A JSON object: a JSON value by each of its keys. */
export interface JsonObject {
	readonly [key: string]: Json;
}
