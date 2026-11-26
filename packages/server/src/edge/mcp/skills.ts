import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { SKILL_FILES } from "../generated/skills.gen.ts";

/** The skills the MCP server serves, as the SDK catalogs them: what `attach` serves on a server. */
export type Skills = Awaited<ReturnType<typeof SkillsExtension.load>>;

/**
 * The catalog of Loopback's skills (`skills/`, built into `SKILL_FILES`), made the first time a
 * request needs it and kept for the isolate's life: every server built after attaches the same one,
 * as the SDK serves one catalog from every server a handler creates.
 *
 * The skills are the same for every caller, every plan and every moment, and change only with a
 * release, so the answers that list them say they may be shared (`cacheScope: "public"`), with no
 * time to keep them (`ttlMs: 0`): a client checks each file against its digest as it reads it, and
 * asks again for a skill whose file has changed. A skill the SDK would refuse fails the load, which
 * the edge's tests make before any release.
 */
let catalog: Promise<Skills> | undefined;

export const skills = (): Promise<Skills> => {
	catalog ??= SkillsExtension.load(memorySkillFiles(SKILL_FILES), {
		strict: true,
		cacheHint: { cacheScope: "public", ttlMs: 0 },
	});

	return catalog;
};
