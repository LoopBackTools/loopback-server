import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Briefings are gone from revision 4: reviews with notes replace them, and a briefing a space stored
 * earlier reads as a closed review. Only history still names them: what older revisions froze (the
 * contract's `revisions/`, beside its source, the core's recorded `contract.r<N>.json`, and the
 * schemas generated for every revision) and the upgrades that read what those revisions wrote, with
 * their tests. Nothing else in a package's source or tests does, so no briefing path survives the
 * migration.
 */

const root = resolve(import.meta.dirname, "..");

const NAMES_THEM = /briefing/i;

/** The files that are history, by their path in the workspace. */
const isHistory = (path: string): boolean =>
	path.endsWith(".gen.ts") ||
	/^packages\/server\/test\/core\/contract\.r\d+\.json$/.test(path) ||
	basename(path).startsWith("upgrades");

/** Every file in each package's `src` and `test`, past what tools install or leave behind. */
const packageFiles = (): string[] =>
	readdirSync(join(root, "packages"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => ["src", "test"].map((part) => join(root, "packages", entry.name, part)))
		.flatMap((folder) => {
			try {
				return readdirSync(folder, { recursive: true, withFileTypes: true })
					.filter((file) => file.isFile())
					.map((file) => relative(root, join(file.parentPath, file.name)));
			} catch {
				return [];
			}
		})
		.filter(
			(path) => !path.split("/").some((part) => part === "node_modules" || part.startsWith(".")),
		);

/** Each line of `paths` that names briefings, as `<path>:<line>`. */
const naming = (paths: readonly string[]): string[] =>
	paths.flatMap((path) =>
		readFileSync(join(root, path), "utf8")
			.split("\n")
			.flatMap((line, index) => (NAMES_THEM.test(line) ? [`${path}:${index + 1}`] : [])),
	);

describe("briefings", () => {
	const files = packageFiles();

	it("are named by no package's source or tests, history aside", () => {
		expect(naming(files.filter((path) => !isHistory(path)))).toEqual([]);
	});

	it("are still named by the history the upgrades read, so the check above reads what it should", () => {
		expect(files.length).toBeGreaterThan(100);
		const history = files.filter(isHistory);
		for (const kept of [
			"packages/contract/src/upgrades.ts",
			"packages/contract/src/generated/schemas.r3.gen.ts",
			"packages/server/test/core/contract.r3.json",
		]) {
			expect(history).toContain(kept);
		}
		expect(naming(history).length).toBeGreaterThan(0);
	});
});
