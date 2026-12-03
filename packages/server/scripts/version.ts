/**
 * Writes the server's version, from its package.json, and the commit it is built from, into
 * `src/log/generated/version.gen.ts`, so the code reads them as constants: the edge, which reports
 * them, and the core and the edge, whose log lines name the version. Importing package.json instead would build a copy of it into `dist`, which would
 * then ship. Run by `pnpm generate`, after the compile.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";

const root = join(import.meta.dirname, "..");
const manifest = join(root, "package.json");

// SAFETY: package.json is a JSON object, and its version is read as unknown, checked just below.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: checking it's an object would add a refusal, in words of its own, where one that isn't names no version below or throws as it's read
const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };

if (!Predicate.isString(version)) {
	throw new Error(`${manifest} names no version`);
}

// The commit the server is built from, where it is built in a git checkout, as a release is: the edge
// says it (`GET /api/v1/version`), so a deployment can be told from outside to run the release it should.
const commitOf = (): string | undefined => {
	try {
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

		return /^[0-9a-f]{40}$/.test(head) ? head : undefined;
	} catch {
		return undefined;
	}
};

const commit = commitOf();

const folder = join(root, "src", "log", "generated");

mkdirSync(folder, { recursive: true });

writeFileSync(
	join(folder, "version.gen.ts"),
	`// Generated from package.json by \`pnpm generate\` (scripts/version.ts). Do not edit.

/** This release of the server: what the OpenAPI document and the MCP server report, and its lines name. */
export const VERSION = ${JSON.stringify(version)};

/** The commit this release was built from, where it was built in a git checkout. */
export const COMMIT: string | undefined = ${commit === undefined ? "undefined" : JSON.stringify(commit)};
`,
);
