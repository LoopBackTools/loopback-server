import { agentRefusal } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import {
	HIDDEN_OPERATIONS,
	HOOK_OPERATIONS,
	PLUGIN_VERSIONS,
	QUIET_OPERATIONS,
	rpcOf,
} from "../../src/edge/index.ts";
import type { Refusal } from "../../src/edge/index.ts";
import { TOOL_NAMES } from "../../src/edge/generated/mcp.gen.ts";
import {
	api,
	callTool,
	connect,
	core,
	counted,
	deploy,
	json,
	NO_DECISION,
	NOTHING,
	quietFor,
	ORIGIN,
	OWNER,
	refusedIn,
	textOf,
	withoutMeta,
} from "./helpers.ts";
import type { JsonObject } from "../json.ts";

const cwd = "/work/plugin-test";

/** A valid call of each hook tool, in a session of its own. */
const calls = (): ReadonlyArray<readonly [string, JsonObject]> => {
	const session = crypto.randomUUID();

	return [
		["review_plan", { plan: `# ${session}`, planFile: "/p.md", session, cwd }],
		["ask_permission", { tool: "Bash", input: '{"command":"ls"}', session, cwd }],
		["permission_denied", { tool: "Bash", input: "{}", reason: "[No]", session, cwd }],
		["terminal_answered", { event: "turn", session }],
		["session_project", { session, project: "plugin-test" }],
	];
};

const WALL: Refusal = {
	status: 402,
	code: "plan.subscribe",
	kind: "new asks",
	message: "Out of asks until Monday.",
	retryAfterSeconds: 60,
};

const WALLED = {
	code: "plan.subscribe",
	message: "Out of asks until Monday.",
	retryAfter: 60,
	next: "Ask the person in the conversation instead.",
};

/** A deployment that refuses with `refusal`, and every call made on its cores. */
const refusing = (refusal: Refusal) => {
	const made: Array<string> = [];

	const edge = deploy({
		cores: (bound) => ({ of: () => counted(rpcOf(bound.CORE), made) }),
		admit: () => async () => refusal,
	});

	return { edge, made };
};

describe("the plugin's own tools", () => {
	it("are the tools their hooks call, and all but the ones its mod calls are hidden from Claude", () => {
		expect([...HOOK_OPERATIONS].toSorted()).toEqual([
			"ask_permission",
			"permission_denied",
			"review_plan",
			"session_project",
			"terminal_answered",
		]);

		expect(HIDDEN_OPERATIONS).toEqual(["permission_denied"]);
		expect([...QUIET_OPERATIONS].toSorted()).toEqual([
			"ask_permission",
			"permission_denied",
			"review_plan",
		]);
	});

	it("are listed with the visibility that hides them, which no other tool carries", async () => {
		for (const mode of ["auto", "legacy"] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one client after another
			const client = await connect({ mode });
			// oxlint-disable-next-line no-await-in-loop -- one client after another
			const { tools } = await client.listTools();
			// oxlint-disable-next-line no-await-in-loop -- one client after another
			await client.close();
			expect(tools.map((tool) => tool.name).toSorted()).toEqual([...TOOL_NAMES].toSorted());

			for (const tool of tools) {
				expect(tool._meta, `${mode} ${tool.name}`).toEqual(
					HIDDEN_OPERATIONS.some((name) => name === tool.name)
						? { ui: { visibility: ["app"] } }
						: undefined,
				);
			}
		}
	});
});

describe("a hook's call that is refused", () => {
	it("is answered nothing, never an error, when its arguments aren't taken", async () => {
		for (const [tool] of calls()) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const answer = await callTool(tool, { nothing: "of it" }, { declare: false });
			expect(withoutMeta(answer.result), tool).toEqual(quietFor(tool));
		}
	});

	it("is answered nothing, never an error, when its core fails or is being updated", async () => {
		const edge = deploy({ cores: (bound) => ({ of: () => rpcOf(bound.OLD_CORE) }) });

		for (const [tool, input] of calls()) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const answer = await callTool(tool, input, { edge, declare: false });
			expect(withoutMeta(answer.result), tool).toEqual(quietFor(tool));
		}
	}, 30_000);
});

describe("a versioned call of the plugin's", () => {
	it("is served as the call without its version is, from the hooks whose decision Claude Code reads", async () => {
		const { edge } = refusing(WALL);

		for (const [tool, input] of calls().filter(([name]) => QUIET_OPERATIONS.includes(name))) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const answer = await callTool(tool, { v: 1, ...input }, { edge, declare: false });
			expect(withoutMeta(answer.result), tool).toEqual(quietFor(tool));
		}
	});

	it("of a version the server doesn't serve decides nothing, and tells the mod the code and the versions served", async () => {
		expect(PLUGIN_VERSIONS).toEqual([1]);

		for (const [tool, input] of calls()) {
			for (const v of [0, 2, 99, "1", null]) {
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const answer = await callTool(
					tool,
					{ ...input, v, aFieldOfItsOwn: true },
					{ declare: false },
				);

				const refused = {
					resultType: "complete",
					isError: true,
					content: [
						{
							type: "text",
							text: agentRefusal({
								code: "plugin.version_unsupported",
								message: `This server doesn't serve version ${JSON.stringify(v)} of the Loopback plugin's calls.`,
								supported: [1],
							}),
						},
					],
				};

				// The mod's other calls read the refusal; one a hook makes too is answered nothing.
				expect(withoutMeta(answer.result), `${tool} ${v}`).toEqual(
					QUIET_OPERATIONS.includes(tool) ? quietFor(tool) : refused,
				);
			}
		}
	});

	it("of terminal_answered says whether new asks are taken, and one without a version nothing, as before", async () => {
		const input = { event: "turn", session: crypto.randomUUID() };
		const open = await callTool("terminal_answered", { v: 1, ...input }, { declare: false });
		expect(open.result?.["isError"]).toBeUndefined();
		expect(JSON.parse(textOf(open.result ?? {}))).toEqual({ v: 1, refused: null });

		for (const kind of ["new asks", "all"] as const) {
			const { edge, made } = refusing({ ...WALL, kind });

			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const said = await callTool(
				"terminal_answered",
				{ v: 1, ...input },
				{ edge, declare: false },
			);

			expect(said.result?.["isError"], kind).toBeUndefined();
			expect(JSON.parse(textOf(said.result ?? {})), kind).toEqual({ v: 1, refused: WALLED });

			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const before = await callTool("terminal_answered", input, { edge, declare: false });
			expect(withoutMeta(before.result), kind).toEqual(NOTHING);
			expect(made.length > 0, kind).toBe(kind === "new asks");
		}
	});
});

describe("a route of the plugin's", () => {
	it("refuses a version the server doesn't serve with its code", async () => {
		const session = crypto.randomUUID();

		const routes = [
			["/agent/plans", { plan: "# P", planFile: "/p.md", session, cwd, v: 2 }],
			["/agent/permissions", { tool: "Bash", input: "{}", session, cwd, v: 2 }],
			["/agent/denials", { tool: "Bash", input: "{}", reason: "", session, cwd, v: 2 }],
			["/agent/terminal", { event: "turn", session, v: 2 }],
			["/agent/projects", { session, project: "plugin-test", v: 2 }],
		] as const;

		for (const [path, body] of routes) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const refused = await api(path, json(body, "PUT"));
			expect(refused.status, path).toBe(422);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await refused.json(), path).toMatchObject({ code: "plugin.version_unsupported" });
		}
	});
});

/** The id of the update a call auto mode blocked sent, from its answer: `Sent: update "…" (<id>).`. */
const sentId = (text: string): string => /\(([^()]+)\)\.$/.exec(text)?.[1] ?? "";

/**
 * The project of the update an auto-mode block in `session` sends, from `blockedIn`, a folder the
 * agent's shell went to after the session started.
 */
const blockedUnder = async (session: string, blockedIn: string) => {
	const told = await callTool(
		"permission_denied",
		{
			tool: "Bash",
			input: JSON.stringify({ command: session }),
			reason: "[No]",
			session,
			cwd: blockedIn,
		},
		{ declare: false },
	);

	const read = await core().Asks_read(OWNER, {
		id: sentId(textOf(told.result ?? {})),
		owner: "owner",
	});

	return read.status === 200 ? read.body.project : `${read.status}`;
};

describe("session_project, as the plugin's mod names a session's project", () => {
	it("is answered nothing, at once, over MCP and HTTP alike, and names the session's hook asks from then on", async () => {
		const [session, routed] = [crypto.randomUUID(), crypto.randomUUID()];
		const [project, other] = [crypto.randomUUID(), crypto.randomUUID()];
		const named = await callTool("session_project", { v: 1, session, project }, { declare: false });
		expect(named.error).toBeUndefined();
		expect(withoutMeta(named.result)).toEqual(NOTHING);
		expect(await blockedUnder(session, `${cwd}/.superpowers/sdd`)).toBe(project);

		const answered = await api(
			"/agent/projects",
			json({ v: 1, session: routed, project: other }, "PUT"),
		);

		expect(answered.status).toBe(200);
		expect(answered.headers.get("Content-Type")).toMatch(/^text\/plain/);
		expect(await answered.text()).toBe("");
		expect(await blockedUnder(routed, `${cwd}/packages/a`)).toBe(other);

		// A session never named is filed under its working directory's last folder, as before.
		expect(await blockedUnder(crypto.randomUUID(), `${cwd}/packages/a`)).toBe("a");
	});

	it("refuses an empty project as any call that doesn't fit the contract: its route with 400, its tool with the code to a call that names its version, and nothing to one that names none", async () => {
		const session = crypto.randomUUID();

		const versioned = await callTool(
			"session_project",
			{ v: 1, session, project: "" },
			{ declare: false },
		);

		expect(versioned.result?.["isError"]).toBe(true);
		expect(refusedIn(versioned.result)).toMatchObject({ code: "request.invalid" });

		const unversioned = await callTool(
			"session_project",
			{ session, project: "" },
			{ declare: false },
		);

		expect(withoutMeta(unversioned.result)).toEqual(NOTHING);

		const routed = await api("/agent/projects", json({ v: 1, session, project: "" }, "PUT"));
		expect(routed.status).toBe(400);
		expect(await routed.json()).toMatchObject({ code: "request.invalid" });
		expect(await blockedUnder(session, `${cwd}/packages/a`)).toBe("a");
	});

	it("is served to a caller refused new asks, as it opens nothing, and answered nothing, reaching no core, for one refused all", async () => {
		for (const kind of ["new asks", "all"] as const) {
			const { edge, made } = refusing({ ...WALL, kind });
			const session = crypto.randomUUID();
			const project = crypto.randomUUID();

			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const named = await callTool(
				"session_project",
				{ v: 1, session, project },
				{ edge, declare: false },
			);

			expect(withoutMeta(named.result), kind).toEqual(NOTHING);
			expect(made.includes("sessionProject"), kind).toBe(kind === "new asks");
			expect(made.length > 0, kind).toBe(kind === "new asks");
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await blockedUnder(session, `${cwd}/packages/a`), kind).toBe(
				kind === "new asks" ? project : "a",
			);
		}
	});
});

describe("open_inbox, as the plugin's mod asks whether Loopback takes calls", () => {
	it.each(["all", "new asks"] as const)(
		"is refused with the code to a caller refused %s, reaching no core",
		async (kind) => {
			const { edge, made } = refusing({ ...WALL, kind });

			for (const input of [{}, { askId: "ask-1" }]) {
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const answer = await callTool("open_inbox", input, { edge, declare: false });
				expect(answer.result?.["isError"]).toBe(true);
				expect(refusedIn(answer.result)).toEqual({ v: 1, ...WALLED });

				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const routed = await api("/agent/inbox", { edge });
				expect(routed.status).toBe(402);
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				expect(await routed.json()).toMatchObject({ code: "plan.subscribe" });
			}

			expect(made).toEqual([]);
		},
	);

	it("answers a caller let in its address", async () => {
		const answer = await callTool("open_inbox", {}, { declare: false });
		expect(answer.result?.["isError"]).toBeUndefined();
		expect(textOf(answer.result ?? {})).toBe(`${ORIGIN}/w/default`);
	});

	it("leaves a permission prompt of one refused new asks to the harness's own, as its hook decides nothing", async () => {
		const { edge } = refusing(WALL);
		const prompt = { tool: "Bash", input: '{"command":"git push"}', session: "s", cwd };
		const answer = await callTool("ask_permission", { v: 1, ...prompt }, { edge, declare: false });
		expect(withoutMeta(answer.result)).toEqual(NO_DECISION);
	});
});
