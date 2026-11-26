/**
 * Writes the skills in `skills/`, each a folder holding a SKILL.md, into
 * `src/edge/generated/skills.gen.ts`, so the edge serves them from memory as it is deployed: a
 * Worker has no file system, and importing the markdown itself would have every deployment teach its
 * bundler to. Every file under `skills/` is written, by its path there, exactly as it is. Run by
 * `pnpm generate`, after the compile.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = join(import.meta.dirname, "..");
const skills = join(root, "skills");

/** Every file under `folder`, by its path from `skills/`, with "/" between its segments. */
const filesUnder = (folder: string): ReadonlyArray<string> =>
	readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);

		if (entry.isDirectory()) {
			return filesUnder(path);
		}

		if (!entry.isFile()) {
			throw new Error(`${path} is neither a file nor a folder: a skill holds only files`);
		}

		return [relative(skills, path).split(sep).join("/")];
	});

const files = filesUnder(skills).toSorted();
const decoder = new TextDecoder("utf-8", { fatal: true });

const entries = files.map(
	(path) =>
		`\t${JSON.stringify(path)}: ${JSON.stringify(decoder.decode(readFileSync(join(skills, path))))},`,
);

const folder = join(root, "src", "edge", "generated");

mkdirSync(folder, { recursive: true });

writeFileSync(
	join(folder, "skills.gen.ts"),
	`// Generated from skills/ by \`pnpm generate\` (scripts/skills.ts). Do not edit.

/** Every file of the skills the MCP server serves, by its path under skills/, exactly as written. */
export const SKILL_FILES: Readonly<Record<string, string>> = {
${entries.join("\n")}
};
`,
);
