import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { SKILL_FILES } from "../generated/skills.gen.ts";
import type { Mount } from "../mount.ts";
import type { EdgeEnv } from "../ports.ts";
import { NotConfigured } from "../problems.ts";

/** The skills the MCP server serves, as the SDK catalogs them: what `attach` serves on a server. */
export type Skills = Awaited<ReturnType<typeof SkillsExtension.load>>;

/** The catalog of skills a request serves, by the names of the mounts whose part it is served. */
export type SkillsFor = (served: ReadonlyArray<string>) => Promise<Skills>;

/** The folder a skill file is in, under the skills: its skill's own, the first of its path. */
const folderOf = (path: string): string => path.split("/", 1)[0] ?? path;

/**
 * The skills an edge's MCP server serves: Loopback's own (`skills/`, built into `SKILL_FILES`), for
 * every caller, and each mount's beside them, for a caller the mount serves. Each mount's skills are
 * checked as the edge is made, as its paths are: a skill in a folder the inbox's skills, or another
 * mount's, hold is refused, `NotConfigured`, naming the mount and the folder, so no mount's file
 * takes the place of another's.
 *
 * Each set of mounts a caller is served has one catalog, made the first time a request needs it and
 * kept for the isolate's life: every server built after for a caller served that set attaches the
 * same one, as the SDK serves one catalog from every server a handler creates. So two callers served
 * different sets are each listed their own, in one isolate.
 *
 * The inbox's skills are the same for every caller, every plan and every moment, and change only with
 * a release, so with no mount, the answers that list them say they may be shared
 * (`cacheScope: "public"`). An edge with a mount lists each caller what the mounts serve them, which
 * differs from one caller to the next, so every answer says it is the caller's own
 * (`cacheScope: "private"`), even one that lists the inbox's alone. Neither has time to be kept
 * (`ttlMs: 0`): a client checks each file against its digest as it reads it, and asks again for a
 * skill whose file has changed. A skill the SDK would refuse fails the load, which the edge's tests
 * make before any release, and the mount's own before its.
 */
export const skillsOf = <E extends EdgeEnv>(
	mounts: ReadonlyArray<Pick<Mount<E>, "name" | "skills">>,
): SkillsFor => {
	const held = new Map<string, string | undefined>(
		Object.keys(SKILL_FILES).map((path) => [folderOf(path), undefined]),
	);

	for (const { name, skills } of mounts) {
		const own = new Set(Object.keys(skills).map(folderOf));

		for (const folder of own) {
			if (held.has(folder)) {
				const holder = held.get(folder);

				throw new NotConfigured(
					`The mount "${name}" has a skill in ${folder}/, which ${holder === undefined ? "the inbox's skills" : `the mount "${holder}"'s skills`} hold: each skill's folder is its own.`,
				);
			}
		}

		for (const folder of own) {
			held.set(folder, name);
		}
	}

	const skillsBy = new Map(mounts.map(({ name, skills }) => [name, skills]));
	const cacheScope = mounts.length === 0 ? "public" : "private";
	const catalogs = new Map<string, Promise<Skills>>();

	return (served) => {
		const key = JSON.stringify(served);
		let catalog = catalogs.get(key);

		if (catalog === undefined) {
			const files = Object.fromEntries([
				...Object.entries(SKILL_FILES),
				...served.flatMap((name) => Object.entries(skillsBy.get(name) ?? {})),
			]);

			catalog = SkillsExtension.load(memorySkillFiles(files), {
				strict: true,
				cacheHint: { cacheScope, ttlMs: 0 },
			});

			catalogs.set(key, catalog);
		}

		return catalog;
	};
};
