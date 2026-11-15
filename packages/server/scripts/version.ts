/**
 * Writes the server's version, from its package.json, into `src/edge/generated/version.gen.ts`, so
 * the code reads it as a constant. Importing package.json instead would build a copy of it into
 * `dist`, which would then ship. Run by `pnpm generate`, after the compile.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const manifest = join(root, "package.json");
const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };
if (typeof version !== "string") throw new Error(`${manifest} names no version`);

const folder = join(root, "src", "edge", "generated");
mkdirSync(folder, { recursive: true });
writeFileSync(
	join(folder, "version.gen.ts"),
	`// Generated from package.json by \`pnpm generate\` (scripts/version.ts). Do not edit.

/** This release of the server: what the OpenAPI document and the MCP server report. */
export const VERSION = ${JSON.stringify(version)};
`,
);
