import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { declaredRevisions, generateSchemas } from "../scripts/schemas.ts";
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

/** The documents of the revisions the spec declares, oldest first. */
const declaredDocuments = OPENAPI_VERSIONS.map((revision) => `openapi.${revision}.json`);

/** A package's generated folders, holding every revision the spec declares and `stale`'s leftovers. */
const checkout = (stale: {
	readonly documents: ReadonlyArray<number | string>;
	readonly modules: ReadonlyArray<number | string>;
}) => {
	const folder = mkdtempSync(join(tmpdir(), "contract-generate-"));
	made.push(folder);
	mkdirSync(join(folder, "openapi"));
	mkdirSync(join(folder, "src", "generated"), { recursive: true });

	for (const declared of declaredDocuments) {
		writeFileSync(
			join(folder, "openapi", declared),
			readFileSync(join(root, "openapi", declared), "utf8"),
		);
	}

	const document = readFileSync(join(root, "openapi", declaredDocuments.at(-1) ?? ""), "utf8");
	// A revision from before the changes to an ask were declared: its document has none.
	const parsed: { components: { schemas: Schema.JsonObject } } = JSON.parse(document);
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
		generateSchemas(folder, declaredRevisions(OPENAPI_VERSIONS));
		expect(readdirSync(join(folder, "openapi")).toSorted()).toEqual(declaredDocuments.toSorted());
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

	it("keeps no file whose digits aren't a revision as if they were one: the declared revision's name written another way is stale, and taken away", () => {
		const latest = OPENAPI_VERSIONS.at(-1);

		const folder = checkout({
			documents: [`0${latest}`, `00${latest}`],
			modules: [`0${latest}`, `00${latest}`],
		});

		generateSchemas(folder, declaredRevisions(OPENAPI_VERSIONS));

		expect(readdirSync(join(folder, "openapi")).toSorted()).toEqual(declaredDocuments.toSorted());
		expect(readdirSync(join(folder, "src", "generated")).toSorted()).toEqual(
			[
				"schemas.gen.ts",
				...OPENAPI_VERSIONS.map((revision) => `schemas.r${revision}.gen.ts`),
			].toSorted(),
		);
	});

	it("takes a declared revision only as its exact decimal", () => {
		expect(declaredRevisions(["4", "10"])).toEqual([4, 10]);
		expect(() => declaredRevisions(["04"])).toThrow(/revision/);
		expect(() => declaredRevisions(["4.0"])).toThrow(/revision/);
	});
});
