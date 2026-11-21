/**
 * A JSON value, as `JSON.parse` gives one back. The release check reads every file it reads as JSON
 * through this, and imports nothing it hasn't verified, so it declares its own.
 */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | JsonObject;

/** A JSON object: a JSON value by each of its keys. */
export interface JsonObject {
	readonly [key: string]: Json;
}
