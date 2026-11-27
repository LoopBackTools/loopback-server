import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateLimits } from "../scripts/limits.ts";
import { LIMITS } from "../src/index.ts";
import { REVISION } from "../src/generated/schemas.gen.ts";
import type { Schema } from "effect";

/**
 * The limits a front end checks before it sends are the spec's, read from the document `tsp compile`
 * emits, so no part restates them: a search's words, a note's quote, the groups and people an ask is shared
 * with.
 */

const root = join(import.meta.dirname, "..");

const made: Array<string> = [];

afterEach(() => {
	for (const folder of made.splice(0)) {
		rmSync(folder, { recursive: true, force: true });
	}
});

/** A package's generated folders, holding the latest revision's document as `change` leaves it. */
const checkout = (change: (document: Schema.JsonObject) => Schema.JsonObject) => {
	const folder = mkdtempSync(join(tmpdir(), "contract-limits-"));
	made.push(folder);
	mkdirSync(join(folder, "openapi"));
	mkdirSync(join(folder, "src", "generated"), { recursive: true });
	const name = `openapi.${REVISION}.json`;
	const document: Schema.JsonObject = JSON.parse(readFileSync(join(root, "openapi", name), "utf8"));
	writeFileSync(join(folder, "openapi", name), JSON.stringify(change(document)));

	return folder;
};

describe("the contract's limits", () => {
	it("are the spec's", () => {
		expect(LIMITS).toEqual({
			queryLength: 500,
			quoteLength: 1000,
			audienceGroups: 100,
			audiencePeople: 100,
		});
	});

	it("are written from the document as it is", () => {
		const folder = checkout((document) => document);
		generateLimits(folder, REVISION);
		expect(readFileSync(join(folder, "src/generated/limits.gen.ts"), "utf8")).toBe(
			readFileSync(join(root, "src/generated/limits.gen.ts"), "utf8"),
		);
	});

	it("refuse a document that no longer sets one", () => {
		// The quote's own bound, which the description beside it names.
		const quote = '"description":"The words selected, exactly as shown."';

		const folder = checkout((document) => {
			const unbounded: Schema.JsonObject = JSON.parse(
				JSON.stringify(document).replace(`"maxLength":1000,${quote}`, quote),
			);

			return unbounded;
		});

		expect(() => generateLimits(folder, REVISION)).toThrow(/quoteLength/);
	});
});
