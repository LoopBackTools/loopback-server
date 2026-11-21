/**
 * Writes the server's version, from its package.json, into `src/log/generated/version.gen.ts`, so
 * the code reads it as a constant: the edge, which reports it, and the core and the edge, whose log
 * lines name it. Importing package.json instead would build a copy of it into `dist`, which would
 * then ship. Run by `pnpm generate`, after the compile.
 */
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

const folder = join(root, "src", "log", "generated");

mkdirSync(folder, { recursive: true });

writeFileSync(
	join(folder, "version.gen.ts"),
	`// Generated from package.json by \`pnpm generate\` (scripts/version.ts). Do not edit.

/** This release of the server: what the OpenAPI document and the MCP server report, and its lines name. */
export const VERSION = ${JSON.stringify(version)};
`,
);
