/**
 * Writes a package's skills, each a folder of its `skills/` holding a SKILL.md, into its
 * `src/edge/generated/skills.gen.ts`, so its edge serves them from memory as it is deployed: a
 * Worker has no file system, and importing the markdown itself would have every deployment teach its
 * bundler to. Every file under `skills/` is written, by its path there, exactly as it is.
 *
 * The packages whose edge serves skills share it: the server, whose MCP server serves the inbox's,
 * and Messages, whose mount brings its own (`Mount.skills`). Each one's `pnpm generate` runs it from
 * the package's own folder, last, as `node ../../tools/generate/skills.ts`. It imports only Node's
 * own modules, since no package of the workspace resolves from here.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** The package's folder, where pnpm runs each of its scripts. */
const root = process.cwd();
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
	`// Generated from skills/ by \`pnpm generate\` (tools/generate/skills.ts). Do not edit.

/** Every file of the skills the MCP server serves, by its path under skills/, exactly as written. */
export const SKILL_FILES: Readonly<Record<string, string>> = {
${entries.join("\n")}
};
`,
);
