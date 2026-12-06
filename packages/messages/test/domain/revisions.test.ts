import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { openRevision } from "../../scripts/open-revision.ts";
import { SPEC_VOCABULARIES } from "../../src/contract/index.ts";

/**
 * Messages' contract can't change shape without a new revision, once a revision is released. Every
 * revision the spec declares but the one being built is frozen in `revisions/`, and the spec must
 * go on emitting each one unchanged: changing a message without declaring a revision changes the
 * latest one, and editing a released revision changes an older one. Wording is free to change:
 * descriptions, titles, summaries and examples are not shape. Loopback's contract holds its own
 * revisions the same way (packages/contract/test/revisions.test.ts).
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
