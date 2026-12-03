import { ALLOW } from "@loopbacktools/contract";
import type { Ask, Reply } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { budgetsFor } from "../../src/edge/index.ts";
import type { Json, JsonObject } from "../json.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import deployedEdge from "./edge.8017c7e.json?raw";
import { api, callTool, deploy, json, jwtDeployment, opened, reply, textOf } from "./helpers.ts";

/** A PermissionRequest hook's decision, as Claude Code reads it, key for key. */
const decided = (decision: JsonObject) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

/** What the call is told when the person allows it. */
const ALLOWED = decided({ behavior: "allow" });

/** What the call is told when the person hasn't decided by the end of its wait. */
const WAITING = decided({
	behavior: "deny",
	message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
});

/** The person's Allow. */
const ALLOW_REPLY: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: [ALLOW] }],
};

/** Waits that run out in 300 ms, as a call's does before the person decides. */
const IMPATIENT = budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 });

/** A Bash call's input, as its hook passes it on. */
const bash = (command: string, more: JsonObject = {}) =>
	JSON.stringify({ command, description: "Run it", ...more });

/** Two calls' inputs a reading of the command, or of the input, could take for one. */
const PAIRS: ReadonlyArray<readonly [difference: string, shown: string, other: string]> = [
	["a glob unquoted", bash("rm -rf '*'"), bash("rm -rf *")],
	[
		"a redirection unquoted",
		bash("echo key '>' ~/.ssh/authorized_keys"),
		bash("echo key > ~/.ssh/authorized_keys"),
	],
	["a variable quoted", bash('rm -rf "$DIR"'), bash("rm -rf '$DIR'")],
	["a home directory unquoted", bash("rm '~/x'"), bash("rm ~/x")],
	["a file read unquoted", bash("cat x '<' y"), bash("cat x < y")],
	["a here-document that expands", bash("cat <<'EOF'\n$X\nEOF"), bash("cat <<EOF\n$X\nEOF")],
	["its spaces", bash("rm -rf build"), bash("rm  -rf build")],
	["a space at its end", bash("rm -rf build"), bash("rm -rf build ")],
	["a tab for a space", bash("rm -rf build"), bash("rm\t-rf build")],
	["the spaces around a pipe", bash("cat x | sh"), bash("cat x|sh")],
	["a pipe unquoted", bash("echo x '|' sh"), bash("echo x | sh")],
	["a new line more", bash("cd web\nrm -rf build"), bash("cd web\n\nrm -rf build")],
	["a new line at its end", bash("rm -rf build"), bash("rm -rf build\n")],
	["a line continued", bash("rm -rf build"), bash("rm -rf \\\nbuild")],
	["a comment", bash("rm -rf build"), bash("rm -rf build # tidy")],
	["its description", bash("rm -rf build"), bash("rm -rf build", { description: "Tidy" })],
	["its timeout", bash("rm -rf build"), bash("rm -rf build", { timeout: 600_000 })],
	["how its JSON is written", '{"command":"rm -rf build"}', '{ "command": "rm -rf build" }'],
];

/** A session's calls in a working directory of their own, and its prompts, by their input. */
const session = () => {
	const id = crypto.randomUUID();
	const cwd = `/w/${id}`;
	const impatient = deploy({ budgets: () => IMPATIENT });

	const call = async (input: string, edge = impatient) => {
		const answer = await callTool(
			"ask_permission",
			{ tool: "Bash", input, session: id, cwd },
			{ edge, declare: false },
		);

		return textOf(answer.result ?? {});
	};

	const promptOf = (input: string) =>
		opened(
			(ask) =>
				ask.kind === "question" && ask.permission?.cwd === cwd && ask.permission.input === input,
		);

	return { call, promptOf };
};

describe("ask_permission's Allow, for one call's input exactly", () => {
	it.each(PAIRS)(
		"given after its call's wait ran out, is never taken by a call with %s different, and is by its own call, once",
		async (_, shown, other) => {
			const { call, promptOf } = session();
			expect(await call(shown)).toBe(WAITING);
			const prompt = await promptOf(shown);
			expect((await reply(prompt.id, ALLOW_REPLY)).status).toBe(200);

			expect(await call(other)).toBe(WAITING);
			const asked = await promptOf(other);
			expect(asked.id).not.toBe(prompt.id);

			expect(await call(shown)).toBe(ALLOWED);
			expect(await call(shown)).toBe(WAITING);
			const afresh = await promptOf(shown);
			expect(afresh.id).not.toBe(prompt.id);

			for (const { id } of [asked, afresh]) {
				// oxlint-disable-next-line no-await-in-loop -- one reply after another, as a person gives them
				expect((await reply(id, { outcome: "dismissed" })).status).toBe(200);
			}
		},
	);

	it.each(PAIRS)(
		"given while both calls wait, answers its own call and not one with %s different",
		async (_, shown, other) => {
			const { call, promptOf } = session();
			const patient = deploy({});
			const both = [call(shown, patient), call(other, patient)] as const;
			const prompt = await promptOf(shown);
			const asked = await promptOf(other);
			expect(asked.id).not.toBe(prompt.id);

			expect((await reply(prompt.id, ALLOW_REPLY)).status).toBe(200);
			expect(await both[0]).toBe(ALLOWED);
			expect((await reply(asked.id, { outcome: "dismissed" })).status).toBe(200);
			expect(await both[1]).toBe("{}");
		},
	);
});

/**
 * What the edge at 8017c7e answers with, as JSON Schema of its own generated schemas
 * (`edge/generated/schemas.gen.ts`), descriptions left out: every object strict, as they are. A core
 * is deployed before its edge, so this is the edge the core meets on the way to this release, which
 * answers 500 for a body its schemas refuse, though the core took the call.
 *
 * SAFETY: the record is JSON Schema, as `z.toJSONSchema` wrote it.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the record is read as it was written: zod throws on what isn't JSON Schema
const { $defs } = JSON.parse(deployedEdge) as {
	readonly $defs: Record<string, z.core.JSONSchema.JSONSchema>;
};

/** One of its schemas. */
const schema = (name: "Ask" | "AskPage" | "Snapshot") =>
	z.fromJSONSchema({ $ref: `#/$defs/${name}`, $defs });

const ANSWERED = { ask: schema("Ask"), page: schema("AskPage"), snapshot: schema("Snapshot") };

/** A permission prompt in a workspace of its own, opened by a call with `more` beside its call. */
const prompted = async (more: JsonObject = {}) => {
	const { edge, token } = await jwtDeployment({ budgets: () => IMPATIENT });
	const workspace = crypto.randomUUID();
	const person = await token({ workspace });
	const agent = await token({ workspace, kind: "agent" });

	const read = async (path: string, init: RequestInit = {}) => {
		const response = await api(path, { ...init, edge, token: person });
		expect(response.status, path).toBe(200);

		return response.json<Json>();
	};

	await callTool(
		"ask_permission",
		{ tool: "Bash", input: bash("pnpm test"), session: "s", agent: "", cwd: "/w/acme", ...more },
		{ edge, declare: false, token: agent },
	);

	const response = await api("/asks?open=true", { edge, token: person });
	const { items } = await response.json<{ readonly items: ReadonlyArray<Ask> }>();
	const [ask] = items;

	if (ask === undefined) {
		throw new Error("The prompt never opened.");
	}

	return { ask, read };
};

/** What a schema says is wrong with a body: nothing, when it takes it. */
const wrongWith = (answers: z.ZodType, body: Json) => answers.safeParse(body).error?.issues ?? [];

describe("a permission prompt, as the edge at 8017c7e answers with it", () => {
	it("is taken in a get, a list, a snapshot and a reply's answer, for a call that named no event, as that edge's calls name none", async () => {
		const { ask, read } = await prompted();
		const path = `/asks/${ask.id}`;

		const open = {
			get: wrongWith(ANSWERED.ask, await read(`${path}?owner=${ask.owner}`)),
			list: wrongWith(ANSWERED.page, await read("/asks?open=true")),
			snapshot: wrongWith(ANSWERED.snapshot, await read("/snapshot")),
			reply: wrongWith(
				ANSWERED.ask,
				await read(`${path}/reply?owner=${ask.owner}`, json(ALLOW_REPLY)),
			),
		};

		expect(open).toEqual({ get: [], list: [], snapshot: [], reply: [] });

		const closed = {
			get: wrongWith(ANSWERED.ask, await read(`${path}?owner=${ask.owner}`)),
			list: wrongWith(ANSWERED.page, await read("/asks?open=false")),
			snapshot: wrongWith(ANSWERED.snapshot, await read("/snapshot")),
		};

		expect(closed).toEqual({ get: [], list: [], snapshot: [] });

		expect(ask.kind === "question" && ask.permission).toEqual({
			tool: "Bash",
			input: bash("pnpm test"),
			cwd: "/w/acme",
		});
	});

	it("is refused in all of them once it says an event, which only a call naming one has it say", async () => {
		const { ask, read } = await prompted({ event: "PermissionRequest" });
		const path = `/asks/${ask.id}`;

		expect(ask.kind === "question" && ask.permission?.event).toBe("PermissionRequest");

		const bodies = [
			[ANSWERED.ask, await read(`${path}?owner=${ask.owner}`)],
			[ANSWERED.page, await read("/asks?open=true")],
			[ANSWERED.snapshot, await read("/snapshot")],
			[ANSWERED.ask, await read(`${path}/reply?owner=${ask.owner}`, json(ALLOW_REPLY))],
		] as const;

		for (const [answers, body] of bodies) {
			expect(JSON.stringify(wrongWith(answers, body))).toContain(
				'"unrecognized_keys","keys":["event"]',
			);
		}
	});
});
