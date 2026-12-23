import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate, Schema } from "effect";
import type { Reading } from "../../../tools/revisions/only-adds.ts";
import { GROWABLE } from "../scripts/growable.ts";

/**
 * The contract's revisions as its tests read them: each as the spec emits it (`openapi/`) and as it was
 * frozen (`revisions/`), who reads its messages, and a later one as it could be written.
 */

export const root = join(import.meta.dirname, "..");

/** Whether a JSON value is an object, not an array, a string, a number, a boolean or null. */
export const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	Predicate.isObject(value);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export const read = (path: string): Schema.JsonObject => {
	const parsed = decodeJson(readFileSync(join(root, path), "utf8"));

	if (!isJsonObject(parsed)) {
		throw new Error(`${path} holds no document.`);
	}

	return parsed;
};

export const revisionsIn = (folder: string, pattern: RegExp) =>
	readdirSync(join(root, folder))
		.flatMap((name) => pattern.exec(name)?.[1] ?? [])
		.toSorted((a, b) => Number(a) - Number(b));

export const emitted = revisionsIn("openapi", /^openapi\.(\d+)\.json$/);
export const frozen = revisionsIn("revisions", /^(\d+)\.json$/);

/** Who reads what no route of the document carries, and what no message is made of. */
export const READING: Reading = {
	// The live feed's frames, an ask's changes as a host is handed them, and what a tool's wait ends with.
	answers: ["ServerEvent", "AskChange", "ToolReply"],
	// What an agent asks for the inbox's address with.
	requests: ["InboxRequest"],
	growing: Object.keys(GROWABLE),
	// Bases the spec spreads into its messages, and lists it writes out where they are used.
	unsent: ["AskCommon", "ChangeCommon", "AskKind", "Feed", "Revisions"],
};

/** The latest revision, as the spec emits it. */
export const latest = () => read(`openapi/openapi.${emitted.at(-1)}.json`);

/** A schema of a document, open to change. */
export interface Changing {
	required: Array<string>;
	properties: Record<string, Schema.Json>;
	oneOf: Array<Schema.Json>;
	anyOf: Array<Schema.Json>;
}

/** The latest revision with `change` made to its schemas, as a later one could be written. */
export const later = (change: (schemas: Record<string, Changing>) => void): Schema.JsonObject => {
	// SAFETY: a copy of its own to change, of an OpenAPI document, which keeps its schemas there.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- opened to change: the document is read-only JSON, whose schemas no type names
	const document = structuredClone(latest()) as Schema.JsonObject & {
		components: { schemas: Record<string, Changing> };
	};

	change(document.components.schemas);

	return document;
};
