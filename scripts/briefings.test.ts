import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Revision 4, the contract's first, has no briefings: reviews with notes are how an agent puts
 * points to the person. Nothing in a package's source or tests names them, generated code included,
 * so no briefing path is left from before it.
 */

const root = resolve(import.meta.dirname, "..");

const NAMES_THEM = /briefing/i;

/** Every file in each package's `src` and `test`, past what tools install or leave behind. */
const packageFiles = (): Array<string> =>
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
const naming = (paths: ReadonlyArray<string>): Array<string> =>
	paths.flatMap((path) =>
		readFileSync(join(root, path), "utf8")
			.split("\n")
			.flatMap((line, index) => (NAMES_THEM.test(line) ? [`${path}:${index + 1}`] : [])),
	);

describe("briefings", () => {
	it("are named by no package's source or tests", () => {
		const files = packageFiles();
		// Every package's source, its generated code included, so the check reads what it should.
		expect(files.length).toBeGreaterThan(100);
		expect(files).toContain("packages/contract/src/generated/schemas.r4.gen.ts");
		expect(naming(files)).toEqual([]);
	});
});
