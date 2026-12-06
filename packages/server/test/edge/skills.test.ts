import type { Skill } from "@modelcontextprotocol/client/ext/skills";
import { Predicate } from "effect";
import { describe, expect, it } from "vitest";
import { createEdge, NotConfigured } from "../../src/edge/index.ts";
import type { Mount, Refusal } from "../../src/edge/index.ts";
import handoffSource from "../../skills/handoff/SKILL.md?raw";
import releaseSource from "../../skills/release/SKILL.md?raw";
import type { JsonObject } from "../json.ts";
import { PORTS } from "./deployment.ts";
import { fixture } from "./fixture-mount.ts";
import { deploy, fetchEdge, ORIGIN, rpc, TOKENS, withoutMeta } from "./helpers.ts";
import type { Answer, Edge } from "./helpers.ts";

/**
 * The skills Loopback's MCP server serves (the Skills extension, SEP-2640), through the test Worker's
 * real `/mcp`, checked as Claude Code checks them before it lists or loads one: a complete manifest,
 * every file's digest and size the bytes it is served as, a name it accepts, and frontmatter its own
 * parse of SKILL.md gives back exactly. See docs/agent-tools.md, "Skills".
 */

const SKILLS = "io.modelcontextprotocol/skills";

/** Each skill's SKILL.md as it is written in `skills/`, by name. */
const SOURCES: ReadonlyMap<string, string> = new Map([
	["handoff", handoffSource],
	["release", releaseSource],
]);

/** A name Claude Code accepts: lowercase words joined by single hyphens, 1 to 64 characters. */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The most a SKILL.md may weigh before Claude Code declines it: 1 MB. */
const SKILL_MD_MOST_BYTES = 1_000_000;

/**
 * The most characters a skill's description may hold. Every session lists each skill's name and
 * description, so they weigh on every conversation. Raising it is a reviewed change.
 */
const DESCRIPTION_MOST = 250;

/**
 * A YAML plain scalar every parser reads as the same string: no leading indicator, no `: ` or ` #`,
 * no surrounding space, on one line. Frontmatter made of these parses back exactly as it was written.
 */
const PLAIN = /^(?![-?:,[\]{}#&*!|>'"%@`\s])(?!.*(: | #))[^\n]*(?<!\s)$/;

/** The skills an answer to `skills/list` holds, as the SDK's client types them. */
const skillsIn = (result: Answer["result"]): ReadonlyArray<Skill> => {
	const skills = result?.["skills"];
	expect(Array.isArray(skills)).toBe(true);

	// SAFETY: checked an array just above; each skill's shape is what the tests below assert.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a skill is read as it came, so each test asserts on its fields as the client would
	return skills as ReadonlyArray<Skill>;
};

/** A skill's name, the last segment of its SKILL.md URI's skill path. */
const nameIn = (uri: string): string | undefined =>
	/^skill:\/\/(?:.+\/)?([^/]+)\/SKILL\.md$/.exec(uri)?.[1];

/** The sha256 digest of `bytes`, as a skill's manifest writes it. */
const digestOf = async (bytes: Uint8Array): Promise<string> => {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

	return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

/** One file of a skill, read as a client reads it: its one content item. */
const read = async (uri: string, edge?: Edge) => {
	const answer = await rpc("resources/read", { uri }, edge === undefined ? {} : { edge });
	expect(answer.error).toBeUndefined();
	const contents = answer.result?.["contents"];
	expect(Array.isArray(contents)).toBe(true);

	// SAFETY: checked an array just above; its items are what a resource read answers.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a read is taken as it came, so the test asserts on each field
	return contents as ReadonlyArray<{
		readonly uri: string;
		readonly mimeType?: string;
		readonly text?: string;
	}>;
};

const listed = async (edge?: Edge) => {
	const answer = await rpc("skills/list", {}, edge === undefined ? {} : { edge });
	expect(answer.error).toBeUndefined();

	return answer.result;
};

/** A caller the deployment refused everything, as one past a hard limit is. */
const REFUSED_ALL: Refusal = { status: 402, code: "plan.subscribe", message: "Subscribe." };

/** A caller the deployment refused new asks only, as one past a weekly limit is. */
const REFUSED_NEW_ASKS: Refusal = { ...REFUSED_ALL, kind: "new asks" };

const refusing = (refusal: Refusal) => deploy({ admit: () => async () => refusal });

describe("skills over MCP", () => {
	it("are declared in server/discover, beside resources that never change and the tools as they were", async () => {
		const answer = await rpc("server/discover", {});
		expect(answer.error).toBeUndefined();
		expect(answer.result?.["capabilities"]).toMatchObject({
			resources: { listChanged: false },
			tools: { listChanged: false },
		});

		// Exactly: the SDK's catalog reads a skill's folder too, so the extension says so.
		expect(answer.result?.["capabilities"]).toHaveProperty(["extensions", SKILLS], {
			directoryRead: true,
		});
	});

	it("reads each skill's folder as its one file, the SKILL.md its manifest lists", async () => {
		const skills = skillsIn(await listed());

		await Promise.all(
			skills.map(async (skill) => {
				const folder = skill.uri.slice(0, -"/SKILL.md".length);
				const answer = await rpc("resources/directory/read", { uri: folder });
				expect(answer.error).toBeUndefined();
				expect(answer.result).toMatchObject({ cacheScope: "public" });
				expect(answer.result?.["resources"]).toEqual([
					expect.objectContaining({ uri: skill.uri, mimeType: "text/markdown" }),
				]);
			}),
		);
	});

	it("lists handoff and release, each with every file, as a public answer every caller may share", async () => {
		const result = await listed();
		expect(result).toMatchObject({ resultType: "complete", cacheScope: "public" });
		const skills = skillsIn(result);
		expect(skills.map((skill) => skill.frontmatter["name"]).toSorted()).toEqual([
			"handoff",
			"release",
		]);

		for (const skill of skills) {
			expect(skill.resources).not.toBe("dynamic");
			expect(skill.resources).toEqual([
				{ uri: skill.uri, digest: expect.any(String), size: expect.any(Number) },
			]);
		}
	});

	it("serves each file as the bytes its digest and size name, as SKILL.md was written", async () => {
		const skills = skillsIn(await listed());

		await Promise.all(
			skills.map(async (skill) => {
				const [manifest] = skill.resources === "dynamic" ? [] : skill.resources;
				const contents = await read(skill.uri);
				expect(contents).toHaveLength(1);
				const [served] = contents;
				expect(served).toMatchObject({ uri: skill.uri, mimeType: "text/markdown" });
				const bytes = new TextEncoder().encode(served?.text);
				expect(manifest?.size).toBe(bytes.byteLength);
				expect(manifest?.digest).toBe(await digestOf(bytes));
				expect(served?.text).toBe(SOURCES.get(skill.frontmatter.name));
			}),
		);
	});

	it("lists frontmatter that SKILL.md's own block gives back exactly, in plain scalars only", async () => {
		const skills = skillsIn(await listed());

		await Promise.all(
			skills.map(async (skill) => {
				const { name, description, ...rest } = skill.frontmatter;
				expect(rest).toEqual({});
				expect(Predicate.isString(name) && PLAIN.test(name)).toBe(true);
				expect(Predicate.isString(description) && PLAIN.test(description)).toBe(true);
				const [served] = await read(skill.uri);
				expect(
					served?.text?.startsWith(`---\nname: ${name}\ndescription: ${description}\n---\n`),
				).toBe(true);
			}),
		);
	});

	it("passes Claude Code's checks: its name, its URI's last segment, its size, and a short description", async () => {
		for (const skill of skillsIn(await listed())) {
			const name = String(skill.frontmatter["name"]);
			expect(name).toMatch(NAME);
			expect(name.length).toBeLessThanOrEqual(64);
			expect(nameIn(skill.uri)).toBe(name);
			const [manifest] = skill.resources === "dynamic" ? [] : skill.resources;
			expect(manifest?.size).toBeLessThanOrEqual(SKILL_MD_MOST_BYTES);
			expect(String(skill.frontmatter["description"]).length).toBeLessThanOrEqual(DESCRIPTION_MOST);
		}
	});

	it("answers skills/get with each skill as listed, and refuses one it doesn't serve", async () => {
		const skills = skillsIn(await listed());

		await Promise.all(
			skills.map(async (skill) => {
				const answer = await rpc("skills/get", { uri: skill.uri });
				expect(answer.error).toBeUndefined();
				expect(answer.result?.["skill"]).toEqual(skill);
			}),
		);

		const unknown = await rpc("skills/get", { uri: "skill://unknown/SKILL.md" });
		expect(unknown.error?.code).toBe(-32_602);
	});

	it("is the same, byte for byte, for a caller let in, one refused all, and one refused new asks", async () => {
		const admitted = JSON.stringify(withoutMeta(await listed()));
		expect(JSON.stringify(withoutMeta(await listed(refusing(REFUSED_ALL))))).toBe(admitted);
		expect(JSON.stringify(withoutMeta(await listed(refusing(REFUSED_NEW_ASKS))))).toBe(admitted);
	});

	it("acknowledges a listen for resource changes and closes it, since a release is the only change", async () => {
		const response = await fetchEdge(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKENS.owner.agents}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "subscriptions/listen",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "subscriptions/listen",
				params: {
					notifications: { resourcesListChanged: true },
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientInfo": { name: "skills-test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		});

		// A stream left open never ends: read it for two seconds at most.
		const body = await Promise.race([
			response.text(),
			new Promise<string>((resolve) => {
				setTimeout(() => resolve("still open"), 2000);
			}),
		]);

		expect(body).not.toBe("still open");

		const frames = body
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => {
				const frame: JsonObject = JSON.parse(line.slice(5).trim());

				return frame;
			});

		expect(frames).toHaveLength(2);
		expect(frames[0]).toMatchObject({
			method: "notifications/subscriptions/acknowledged",
			params: { notifications: {} },
		});
		expect(frames[1]).toMatchObject({ id: 1, result: {} });
	});
});

/** The fixture mount's one skill, as a mount's skill files hold it. */
const FIXTURE_SKILL =
	"---\nname: fixture\ndescription: Wait on the fixture mount, for the edge's tests.\n---\n\n# Fixture\n\nWait on the fixture.\n";

/** The fixture mount, with its one skill, serving only the owner. */
const mountedSkills = () => {
	const { mount } = fixture(({ access }) => access.actor.id === "owner");

	return deploy({}, [{ ...mount, skills: { "fixture/SKILL.md": FIXTURE_SKILL } }]);
};

/** The skills a caller is listed, by name, in order, and the answer's cache scope. */
const namesFor = async (edge: Edge, token: string) => {
	const answer = await rpc("skills/list", {}, { edge, token });
	expect(answer.error).toBeUndefined();

	return {
		names: skillsIn(answer.result).map((skill) => String(skill.frontmatter["name"])),
		cacheScope: answer.result?.["cacheScope"],
	};
};

describe("a mount's skills over MCP", () => {
	it("serves the inbox's skills plus a served mount's", async () => {
		const edge = mountedSkills();
		const { names } = await namesFor(edge, TOKENS.owner.agents);
		expect(names.toSorted()).toEqual(["fixture", "handoff", "release"]);

		const [served] = await read("skill://fixture/SKILL.md", edge);
		expect(served).toMatchObject({ uri: "skill://fixture/SKILL.md", text: FIXTURE_SKILL });
	});

	it("keeps two callers' sets apart in one isolate", async () => {
		const edge = mountedSkills();

		expect((await namesFor(edge, TOKENS.ada.agents)).names.toSorted()).toEqual([
			"handoff",
			"release",
		]);
		expect((await namesFor(edge, TOKENS.owner.agents)).names.toSorted()).toEqual([
			"fixture",
			"handoff",
			"release",
		]);
		expect((await namesFor(edge, TOKENS.ada.agents)).names.toSorted()).toEqual([
			"handoff",
			"release",
		]);

		const unserved = await rpc(
			"resources/read",
			{ uri: "skill://fixture/SKILL.md" },
			{ edge, token: TOKENS.ada.agents },
		);

		expect(unserved.error).toBeDefined();
	});

	it("marks the listing private when the edge has a mount, public when it has none", async () => {
		const edge = mountedSkills();
		expect((await namesFor(edge, TOKENS.owner.agents)).cacheScope).toBe("private");
		// The mount serves Ada nothing, and her list is the inbox's alone, but whose it is still differs.
		expect((await namesFor(edge, TOKENS.ada.agents)).cacheScope).toBe("private");
		expect((await namesFor(deploy({}), TOKENS.ada.agents)).cacheScope).toBe("public");
	});

	it("refuses, as the edge is made, a mount's skill in a folder the inbox's or another mount's holds", () => {
		const { mount } = fixture();

		const holding = (name: string, skills: Readonly<Record<string, string>>): Mount<Env> => ({
			...mount,
			name,
			paths: [`/${name}/*`],
			skills,
		});

		expect(() => createEdge(PORTS, [holding("a", { "handoff/SKILL.md": FIXTURE_SKILL })])).toThrow(
			NotConfigured,
		);
		expect(() => createEdge(PORTS, [holding("a", { "release/extra.md": "More." })])).toThrow(
			NotConfigured,
		);
		expect(() =>
			createEdge(PORTS, [
				holding("a", { "fixture/SKILL.md": FIXTURE_SKILL }),
				holding("b", { "fixture/more.md": "More." }),
			]),
		).toThrow(NotConfigured);
		expect(() =>
			createEdge(PORTS, [
				holding("a", { "fixture/SKILL.md": FIXTURE_SKILL, "fixture/more.md": "More." }),
				holding("b", { "other/SKILL.md": FIXTURE_SKILL }),
			]),
		).not.toThrow();
	});
});

/** A skill's description, as its SKILL.md's frontmatter writes it. */
const descriptionOf = (source: string) => /^description: (.*)$/m.exec(source)?.[1] ?? "";

describe("the skills say only what Loopback adds", () => {
	it("hand off when the person asks for one, and leave commits to the agent", () => {
		expect(descriptionOf(handoffSource)).toMatch(/when the person asks for a hand-off/);
		expect(descriptionOf(handoffSource)).not.toMatch(/context is long/);
		expect(handoffSource).not.toMatch(/^A long context costs more/m);
		expect(handoffSource).not.toMatch(/^Finish or stop what you started\. Commit,/m);
	});

	it("leave the release method to the project, and add the go and the report", () => {
		expect(releaseSource).toMatch(/Follow the project's own release process/);
		expect(releaseSource).not.toMatch(
			/Never deploy just to see|write down what it should show|before rolling back/,
		);
	});
});
