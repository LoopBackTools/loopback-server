import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateSchemas } from "../scripts/schemas.ts";
import { OPENAPI_VERSIONS } from "../src/generated/document.gen.ts";
import type { Schema } from "effect";

/**
 * `pnpm generate` writes the schemas of the revisions the spec declares, whatever an earlier
 * compile left beside them: `tsp compile` removes no document it emitted once, so a checkout that
 * generated an older spec still holds that spec's revisions.
 */

const root = join(import.meta.dirname, "..");

const made: Array<string> = [];

afterEach(() => {
	for (const folder of made.splice(0)) {
		rmSync(folder, { recursive: true, force: true });
	}
});

/** A package's generated folders, holding the latest revision and `stale`'s leftovers. */
const checkout = (stale: {
	readonly documents: ReadonlyArray<number>;
	readonly modules: ReadonlyArray<number>;
}) => {
	const folder = mkdtempSync(join(tmpdir(), "contract-generate-"));
	made.push(folder);
	mkdirSync(join(folder, "openapi"));
	mkdirSync(join(folder, "src", "generated"), { recursive: true });
	const latest = `openapi.${OPENAPI_VERSIONS.at(-1)}.json`;
	const document = readFileSync(join(root, "openapi", latest), "utf8");
	writeFileSync(join(folder, "openapi", latest), document);
	// A revision from before the changes to an ask were declared: its document has none.
	const parsed = JSON.parse(document) as { components: { schemas: Schema.JsonObject } };
	const { AskChange: _, ...older } = parsed.components.schemas;

	for (const revision of stale.documents) {
		writeFileSync(
			join(folder, "openapi", `openapi.${revision}.json`),
			JSON.stringify({ ...parsed, components: { ...parsed.components, schemas: older } }),
		);
	}

	for (const revision of stale.modules) {
		writeFileSync(join(folder, "src", "generated", `schemas.r${revision}.gen.ts`), "// stale\n");
	}

	return folder;
};

describe("generating the schemas", () => {
	it("writes the revisions the spec declares, and takes away an earlier compile's others", () => {
		const folder = checkout({ documents: [1, 3], modules: [1, 2, 3] });
		generateSchemas(folder, OPENAPI_VERSIONS.map(Number));
		expect(readdirSync(join(folder, "openapi"))).toEqual([
			`openapi.${OPENAPI_VERSIONS.at(-1)}.json`,
		]);
		expect(readdirSync(join(folder, "src", "generated")).toSorted()).toEqual(
			[
				"schemas.gen.ts",
				...OPENAPI_VERSIONS.map((revision) => `schemas.r${revision}.gen.ts`),
			].toSorted(),
		);
		expect(readFileSync(join(folder, "src", "generated", "schemas.gen.ts"), "utf8")).toContain(
			`export const REVISIONS = [${OPENAPI_VERSIONS.join(", ")}] as const;`,
		);
	});
});
