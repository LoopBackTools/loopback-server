import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { breaksIn } from "../../../../tools/revisions/only-adds.ts";
import type { Reading } from "../../../../tools/revisions/only-adds.ts";
import { GROWABLE } from "../../scripts/growable.ts";
import { openRevision } from "../../scripts/open-revision.ts";
import { SPEC_VOCABULARIES } from "../../src/contract/index.ts";

/**
 * Connect's contract can't change shape without a new revision, once a revision is released. Every
 * revision the spec declares but the one being built is frozen in `revisions/`, and the spec must
 * go on emitting each one unchanged: changing a message without declaring a revision changes the
 * latest one, and editing a released revision changes an older one. Wording is free to change:
 * descriptions, titles, summaries and examples are not shape.
 */

const root = join(import.meta.dirname, "../..");

/** Whether a JSON value is an object, not an array, a string, a number, a boolean or null. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/** Keywords that describe a message without changing what a reader must accept. */
const PROSE = new Set(["description", "title", "summary", "example", "examples", "externalDocs"]);

/**
 * Keywords whose value maps names to what they name: properties, paths, responses, media types,
 * schemas. Its keys are names, never keywords, so a property called `title` is shape like any other.
 */
const NAMED = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"$defs",
	"paths",
	"responses",
	"content",
	"headers",
	"encoding",
	"schemas",
	"mapping",
]);

/** Keywords whose value is data, as a default or a constant: kept as it is. */
const DATA = new Set(["default", "const", "enum"]);

/** A JSON value without the prose anywhere in it. */
const withoutProse = (value: Schema.Json): Schema.Json => {
	if (Array.isArray(value)) {
		return value.map(withoutProse);
	}

	if (!isJsonObject(value)) {
		return value;
	}

	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !PROSE.has(key))
			.map(([key, inner]) => {
				if (DATA.has(key)) {
					return [key, inner];
				}

				return [key, NAMED.has(key) ? namesWithoutProse(inner) : withoutProse(inner)];
			}),
	);
};

/** A map from names with every name kept, and the prose taken out of what each names. */
const namesWithoutProse = (value: Schema.Json): Schema.Json =>
	isJsonObject(value)
		? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, withoutProse(inner)]))
		: withoutProse(value);

/**
 * A document's outline: its paths and schemas, without prose. The list of revisions is left out:
 * declaring a revision adds to it in every document, older ones included.
 */
const outlineOf = (document: Schema.JsonObject) => {
	const { paths = {}, components = {} } = document;
	const schemas = isJsonObject(components) ? (components["schemas"] ?? {}) : {};
	const { Revisions: _, ...messages } = isJsonObject(schemas) ? schemas : {};

	return { paths: namesWithoutProse(paths), schemas: namesWithoutProse(messages) };
};

const read = (path: string): Schema.JsonObject => {
	const parsed: Schema.JsonObject = JSON.parse(readFileSync(join(root, path), "utf8"));

	return parsed;
};

/** A revision's place in the order: the number after its `r`. */
const numberOf = (revision: string) => Number(revision.slice(1));

const revisionsIn = (folder: string, pattern: RegExp) =>
	readdirSync(join(root, folder))
		.flatMap((name) => pattern.exec(name)?.[1] ?? [])
		.toSorted((a, b) => numberOf(a) - numberOf(b));

/** The revisions the spec declares, in the order it declares them, as the compile wrote them. */
const declared: ReadonlyArray<string> = SPEC_VOCABULARIES.Revisions;

const emitted = revisionsIn("openapi", /^openapi\.(r\d+)\.json$/);
const frozen = revisionsIn("revisions", /^(r\d+)\.json$/);

describe("the contract's revisions", () => {
	it("count up from the first, r1, in the order the spec declares them", () => {
		expect(declared).toEqual(declared.map((_, index) => `r${index + 1}`));
		expect(emitted).toEqual([...declared]);
	});

	it("are each frozen but the one being built, which is the latest", () => {
		expect(frozen).toEqual(emitted.filter((revision) => revision !== openRevision));
		expect(openRevision === undefined || openRevision === emitted.at(-1)).toBe(true);
	});

	it.each(frozen)("still emit revision %s exactly as it was frozen", (revision) => {
		expect(outlineOf(read(`openapi/openapi.${revision}.json`))).toEqual(
			outlineOf(read(`revisions/${revision}.json`)),
		);
	});
});

/** Who reads what no route of the document carries, and what no message is made of. */
const READING: Reading = {
	// What the service sends a Mac, and what one device sends another through the pairing window, where
	// either may be the older.
	answers: ["ToMac", "PairingMessage"],
	requests: ["FromMac", "PairingMessage"],
	growing: Object.keys(GROWABLE),
	// The codes a refusal may name, which a reader takes as text, and the spec's own list of revisions.
	unsent: ["ProblemCode", "Revisions"],
};

/** The latest revision, as the spec emits it. */
const latest = () => read(`openapi/openapi.${emitted.at(-1)}.json`);

/** A schema of a document, open to change. */
interface Changing {
	required: Array<string>;
	properties: Record<string, Schema.Json>;
	oneOf: Array<Schema.Json>;
	anyOf: Array<Schema.Json>;
}

/** The latest revision with `change` made to its schemas, as a later one could be written. */
const later = (change: (schemas: Record<string, Changing>) => void): Schema.JsonObject => {
	// SAFETY: a copy of its own to change, of an OpenAPI document, which keeps its schemas there.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- opened to change: the document is read-only JSON, whose schemas no type names
	const document = structuredClone(latest()) as Schema.JsonObject & {
		components: { schemas: Record<string, Changing> };
	};

	change(document.components.schemas);

	return document;
};

describe("a later revision", () => {
	// Every released one is served for good: an installed app names none, and none is refused.
	it.each(frozen)("only adds to revision %s, which is still served", (revision) => {
		expect(breaksIn(read(`revisions/${revision}.json`), latest(), READING)).toEqual([]);
	});

	it("may gain a kind of device, a message to a Mac, and a field that can be left out", () => {
		const grown = later((schemas) => {
			const { SeenMessage, StateMessage, ToMac, Kind } = schemas;

			if (SeenMessage === undefined) {
				throw new Error("The contract has no such message.");
			}

			schemas["RestMessage"] = SeenMessage;
			ToMac?.anyOf.push({ $ref: "#/components/schemas/RestMessage" });
			Kind?.oneOf.push({ const: "watch" });
			(StateMessage?.properties ?? {})["mood"] = { type: "string" };
		});

		expect(breaksIn(latest(), grown, READING)).toEqual([]);
	});

	it.each<[string, (schemas: Record<string, Changing>) => void, string]>([
		["a device without its id", ({ Device }) => delete Device?.properties["id"], ".id is gone"],
		[
			"a Mac's message that needs a new field",
			({ StateMessage }) => {
				(StateMessage?.properties ?? {})["mood"] = { type: "string" };
				StateMessage?.required.push("mood");
			},
			"(StateMessage).mood is a new field a request must have",
		],
		[
			"a message to a Mac that says less",
			({ RemovalMessage }) => {
				const [first = ""] = RemovalMessage?.required.filter((field) => field !== "type") ?? [];
				delete RemovalMessage?.properties[first];
			},
			"(RemovalMessage).",
		],
		[
			"a pairing message of a kind the other device doesn't know",
			(schemas) => {
				const { Kept, PairingMessage } = schemas;

				if (Kept !== undefined) {
					schemas["Waved"] = Kept;
				}

				PairingMessage?.anyOf.push({ $ref: "#/components/schemas/Waved" });
			},
			"PairingMessage may be Waved, which an older reader doesn't know",
		],
	])("is refused with %s", (_, change, what) => {
		expect(breaksIn(latest(), later(change), READING)).toEqual(
			expect.arrayContaining([expect.stringContaining(what)]),
		);
	});
});
