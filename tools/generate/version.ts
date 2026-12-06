/**
 * Writes a package's version, from its package.json, and the commit it is built from, into its
 * `src/log/generated/version.gen.ts`, so its code reads them as constants: its log lines name the
 * version as their service's, and the server's edge reports both. Importing package.json instead
 * would build a copy of it into `dist`, which would then ship.
 *
 * The packages of the server line that name their release, the server and Messages, share it: each
 * one's `pnpm generate` runs it from the package's own folder, after the compile, as
 * `node ../../tools/generate/version.ts`. It imports only Node's own modules, since no package of the
 * workspace resolves from here.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The package's folder, where pnpm runs each of its scripts. */
const root = process.cwd();
const manifest = join(root, "package.json");

/** A version as semver writes one: the release, then any prerelease and build. */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// SAFETY: package.json is a JSON object, and its version is read as unknown, taken just below only as
// semver writes one.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: checking it's an object would add a refusal, in words of its own, where one that isn't names no version below or throws as it's read
const { version: declared } = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };

const version = SEMVER.exec(String(declared))?.[0];

if (version === undefined) {
	throw new Error(`${manifest} names no version`);
}

// The commit the package is built from, where it is built in a git checkout, as a release is: the
// server's edge says it (`GET /api/v1/version`), so a deployment can be told from outside to run the
// release it should.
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
	`// Generated from package.json by \`pnpm generate\` (tools/generate/version.ts). Do not edit.

/** This release of the package: the version its lines name, and any answer that says which release it is. */
export const VERSION = ${JSON.stringify(version)};

/** The commit this release was built from, where it was built in a git checkout. */
export const COMMIT: string | undefined = ${commit === undefined ? "undefined" : JSON.stringify(commit)};
`,
);
