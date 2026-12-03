import type { Ask, Reply } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/index.ts";
import type { JsonObject } from "../json.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import golden from "./claude-code-replies.json" with { type: "json" };
import { callTool, deploy, opened, reply, textOf } from "./helpers.ts";

/**
 * Every reply the released Claude Code plugin (0.10.0) reads from the server, its settings hooks' and
 * its mod's, byte for byte, as recorded from the server before the client profiles (54efe1b). Each
 * reply changed since is changed on purpose, and the file says so beside it (`changed`), with what was
 * measured of Claude Code that makes the change safe. An ask's id, and a session's, which differ on
 * each run, read as `<ask>` and `<session>`.
 */

const patient = deploy({});
const impatient = deploy({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }) });

const answered = (choice: string): Reply => ({
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: [choice] }],
});

/** A call's reply as the plugin reads it, with the ask's id, where it names one, read as `<ask>`. */
const said = (
	result: { readonly isError?: unknown; readonly content?: unknown },
	askId?: string,
	sessionId?: string,
) => {
	const text = textOf(result);
	const asked = askId === undefined ? text : text.replaceAll(askId, "<ask>");

	return {
		isError: result.isError === true,
		text: sessionId === undefined ? asked : asked.replaceAll(sessionId, "<session>"),
	};
};

/** One session's calls, as the plugin makes them. */
const session = () => {
	const id = crypto.randomUUID();
	const cwd = `/w/${id}`;

	const mine = (ask: Ask) =>
		(ask.kind === "question" && ask.permission?.cwd === cwd) ||
		(ask.kind === "review" && ask.prompt.title.startsWith(`Plan ${id}`)) ||
		(ask.kind === "update" && JSON.stringify(ask).includes(id));

	const call = (tool: string, input: JsonObject, edge = patient) =>
		callTool(tool, { session: id, cwd, ...input }, { edge, declare: false });

	return { id, cwd, call, ask: () => opened(mine) };
};

const PERMISSION = { v: 1, tool: "Bash", input: '{"command":"git push"}' };
const PLAN = (id: string) => ({ v: 1, plan: `# Plan ${id}\n\nShip it.`, planFile: "/p.md" });

/** A held call the person answers in the inbox with `words`. */
const decided = async (tool: string, input: (id: string) => JsonObject, words: Reply) => {
	const { call, ask, id } = session();
	const pending = call(tool, input(id));
	const { id: askId } = await ask();
	await reply(askId, words);

	return said((await pending).result ?? {}, askId, id);
};

const scenarios = {
	"ask_permission, settings hook, Allow": async () =>
		await decided("ask_permission", () => PERMISSION, answered("Allow")),
	"ask_permission, settings hook, Deny": async () =>
		await decided("ask_permission", () => PERMISSION, answered("Deny")),
	"ask_permission, settings hook, dismissed": async () =>
		await decided("ask_permission", () => PERMISSION, {
			outcome: "dismissed",
		}),
	"ask_permission, settings hook, its wait run out": async () =>
		said((await session().call("ask_permission", PERMISSION, impatient)).result ?? {}),
	"ask_permission, mod, Allow": async () =>
		await decided(
			"ask_permission",
			() => ({ ...PERMISSION, promptId: crypto.randomUUID() }),
			answered("Allow"),
		),
	"ask_permission, mod, its wait run out": async () =>
		said(
			(
				await session().call(
					"ask_permission",
					{ ...PERMISSION, promptId: crypto.randomUUID() },
					impatient,
				)
			).result ?? {},
		),
	"ask_permission, PreToolUse, a command not outward": async () =>
		said(
			(
				await session().call("ask_permission", {
					...PERMISSION,
					input: '{"command":"ls"}',
					event: "PreToolUse",
				})
			).result ?? {},
		),
	"ask_permission, PreToolUse, an outward command": async () =>
		await (async () => {
			const { call, ask } = session();
			const { result } = await call("ask_permission", { ...PERMISSION, event: "PreToolUse" });

			return said(result ?? {}, (await ask()).id);
		})(),
	"review_plan, approved": async () =>
		await decided("review_plan", PLAN, { outcome: "approved", version: 1 }),
	"review_plan, its wait run out": async () =>
		await (async () => {
			const { call, id } = session();

			return said((await call("review_plan", PLAN(id), impatient)).result ?? {}, undefined, id);
		})(),
	permission_denied: async () =>
		await (async () => {
			const { call, ask, id } = session();

			const { result } = await call("permission_denied", {
				...PERMISSION,
				reason: `[Destructive] ${id}`,
			});

			return said(result ?? {}, (await ask()).id);
		})(),
	"terminal_answered, turn, v 1": async () =>
		said(
			(
				await callTool(
					"terminal_answered",
					{ v: 1, event: "turn", session: crypto.randomUUID() },
					{ declare: false },
				)
			).result ?? {},
		),
	"terminal_answered, turn, no v": async () =>
		said(
			(
				await callTool(
					"terminal_answered",
					{ event: "turn", session: crypto.randomUUID() },
					{ declare: false },
				)
			).result ?? {},
		),
	"terminal_answered, a prompt with no promptId, v 1": async () =>
		said(
			(
				await callTool(
					"terminal_answered",
					{ v: 1, event: "prompt", session: crypto.randomUUID() },
					{ declare: false },
				)
			).result ?? {},
		),
	"session_project, v 1": async () =>
		said(
			(
				await callTool(
					"session_project",
					{ v: 1, session: crypto.randomUUID(), project: "golden" },
					{ declare: false },
				)
			).result ?? {},
		),
};

const replies = async () => {
	const got: Array<readonly [string, ReturnType<typeof said>]> = [];

	for (const [name, run] of Object.entries(scenarios)) {
		// oxlint-disable-next-line no-await-in-loop -- one scenario at a time, so each reply is its own
		got.push([name, await run()]);
	}

	return Object.fromEntries(got);
};

describe("the replies Claude Code's plugin reads", () => {
	it("are each, byte for byte, the reply recorded, or the one it was changed to on purpose", async () => {
		expect(await replies()).toEqual(golden.replies);
	}, 60_000);

	it("say why each changed one changed, beside a reply that is recorded", () => {
		const recorded = Object.keys(golden.replies);

		expect(Object.keys(golden.changed).filter((name) => !recorded.includes(name))).toEqual([]);
	});
});
