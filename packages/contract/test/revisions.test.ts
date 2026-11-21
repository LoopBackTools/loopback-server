import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPEN_REVISION } from "../scripts/open-revision.ts";
import { OPENAPI_VERSIONS } from "../src/generated/document.gen.ts";
import { Predicate } from "effect";
import type { Schema } from "effect";

/**
 * The contract can't change shape without a new revision. Every revision the spec declares is frozen
 * in `revisions/`, and the spec must go on emitting each one unchanged: changing a message without
 * declaring a revision changes the latest one, and editing a shipped revision changes an older one.
 * Wording is free to change: descriptions, titles, summaries and examples are not shape.
 */

const root = join(import.meta.dirname, "..");

/** Whether a JSON value is an object, not an array, a string, a number, a boolean or null. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/** Keys that describe a message without changing what a reader must accept. */
const PROSE = new Set(["description", "title", "summary", "example", "examples", "externalDocs"]);

/**
 * A document's outline: its paths and schemas, without prose. The revision list itself is left out:
 * declaring a revision adds to it in every document, older ones included.
 */
const outlineOf = (document: {
	readonly paths?: Schema.Json;
	readonly components?: { readonly schemas?: Schema.JsonObject };
}) => {
	const strip = (value: Schema.Json): Schema.Json => {
		if (Array.isArray(value)) {
			return value.map(strip);
		}

		if (!isJsonObject(value)) {
			return value;
		}

		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => !PROSE.has(key))
				.map(([key, inner]) => [key, strip(inner)]),
		);
	};

	const { Revisions: _, ...schemas } = document.components?.schemas ?? {};

	return {
		paths: document.paths === undefined ? undefined : strip(document.paths),
		schemas: strip(schemas),
	};
};

const read = (path: string): object => {
	const parsed: object = JSON.parse(readFileSync(join(root, path), "utf8"));

	return parsed;
};

const revisionsIn = (folder: string, pattern: RegExp) =>
	readdirSync(join(root, folder))
		.flatMap((name) => pattern.exec(name)?.[1] ?? [])
		.toSorted((a, b) => Number(a) - Number(b));

const emitted = revisionsIn("openapi", /^openapi\.(\d+)\.json$/);
const frozen = revisionsIn("revisions", /^(\d+)\.json$/);

/** The contract's first revision: three from before launch went before it, and nothing reads them. */
const FIRST = 4;

describe("the contract's revisions", () => {
	it(`count up from the first, ${FIRST}, in the order the spec declares them`, () => {
		expect([...OPENAPI_VERSIONS]).toEqual(
			OPENAPI_VERSIONS.map((_, index) => String(FIRST + index)),
		);
		expect(emitted).toEqual([...OPENAPI_VERSIONS]);
	});

	it("are each frozen but the one being built, which is the latest", () => {
		expect(frozen).toEqual(emitted.filter((revision) => revision !== String(OPEN_REVISION)));
		expect(OPEN_REVISION === undefined || String(OPEN_REVISION) === emitted.at(-1)).toBe(true);
	});

	it.each(frozen)("still emit revision %s exactly as it was frozen", (revision) => {
		expect(outlineOf(read(`openapi/openapi.${revision}.json`))).toEqual(
			outlineOf(read(`revisions/${revision}.json`)),
		);
	});

	it("publish the latest as the package's OpenAPI document", () => {
		const manifest: {
			exports: Schema.JsonObject;
			publishConfig: { exports: Schema.JsonObject };
		} = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

		const latest = `./openapi/openapi.${emitted.at(-1)}.json`;
		expect(manifest.exports["./openapi.json"]).toBe(latest);
		expect(manifest.publishConfig.exports["./openapi.json"]).toBe(latest);
	});
});
