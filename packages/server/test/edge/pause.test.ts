import { Predicate } from "effect";
import { describe, expect, it } from "vitest";
import type { Pause } from "../../src/rpc/index.ts";
import {
	api,
	callTool,
	core,
	json,
	jwtDeployment,
	NO_DECISION,
	quietFor,
	refusedIn,
	rpc,
	textOf,
	withoutMeta,
} from "./helpers.ts";
import type { JsonObject } from "../json.ts";

/**
 * What an agent and the person are answered at the edge while the person's asks are paused by their
 * host (`CoreRpc.pause`): the pause's own code and words, at its status, as an admission's refusal is,
 * but for the plugin's hooks, which are answered nothing, so Claude Code's own prompt decides; and a
 * call auto mode blocked, which is told to the person all the same.
 */

const DAY = 24 * 60 * 60_000;
const MESSAGE = "Acme is out of free asks until Monday 00:00 UTC.";
const cwd = "/work/pause-test";

/** A person in a workspace of their own, with their inbox's token and their agents'. */
const person = async () => {
	const workspace = crypto.randomUUID();
	const { edge, token } = await jwtDeployment();
	const inbox = await token({ workspace, kind: "person" });
	const agent = await token({ workspace, kind: "agent" });
	const until = Date.now() + 5 * DAY;
	const said: Pause = { until, status: 402, code: "plan.subscribe", message: MESSAGE };
	let revision = 0;

	const say = (pause: Pause | null) =>
		core().pause(workspace, [{ person: "person-1", pause }], (revision += 1));

	return {
		agent: { edge, token: agent },
		inbox: { edge, token: inbox },
		pause: () => say(said),
		limited: () => say({ ...said, status: 429, code: "plan.limit" }),
		resume: () => say(null),
	};
};

type Person = Awaited<ReturnType<typeof person>>;

/** Asks a question as a task, and answers the task's id and its ask's. */
const asks = async ({ agent }: Person) => {
	const opened = await callTool(
		"ask_question",
		{ questions: [{ question: "Keep the cache?" }], project: "pause" },
		agent,
	);

	const opening = opened.result?.["taskId"];
	const taskId = Predicate.isString(opening) ? opening : "";

	return { taskId, askId: taskId.split(":")[1] ?? "" };
};

/** The id of the open ask whose words hold `text`, once there is one. */
const openedWith = async ({ inbox }: Person, text: string): Promise<string> => {
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- polled until it is there
		const response = await api("/snapshot", inbox);

		const listed: { readonly open: ReadonlyArray<{ readonly id: string }> } =
			// oxlint-disable-next-line no-await-in-loop -- polled until it is there
			await response.json();

		const found = listed.open.find((ask) => JSON.stringify(ask).includes(text));

		if (found !== undefined) {
			return found.id;
		}

		// oxlint-disable-next-line no-await-in-loop -- polled until it is there
		await scheduler.wait(20);
	}
};

const tools = (askId: string): ReadonlyArray<readonly [string, JsonObject]> => [
	["ask_question", { questions: [{ question: "Another?" }], project: "pause" }],
	["request_review", { title: "T", content: [{ type: "markdown", text: "x" }], project: "pause" }],
	["request_action", { title: "T", project: "pause" }],
	["send_update", { title: "T", project: "pause" }],
	["update_ask", { askId, context: "More." }],
	["close_ask", { askId, reason: "Done." }],
	["search_asks", { query: "cache" }],
	["read_ask", { askId }],
	["open_inbox", {}],
	["create_upload", { contentType: "image/png" }],
];

const hooks = (): ReadonlyArray<readonly [string, string, JsonObject]> => {
	const session = crypto.randomUUID();

	return [
		["review_plan", "/agent/plans", { plan: "# P", planFile: "/p.md", session, cwd }],
		["ask_permission", "/agent/permissions", { tool: "Bash", input: "{}", session, cwd }],
	];
};

/** The hook before Claude Code's own check, on a Bash command. */
const before = (command: string) => ({
	tool: "Bash",
	input: JSON.stringify({ command }),
	event: "PreToolUse",
	session: "s",
	cwd,
});

describe("an agent of a person whose asks are paused", () => {
	it.each([true, false])(
		"is refused every tool with the pause's words, declaring tasks: %s",
		async (declare) => {
			const someone = await person();
			const { askId } = await asks(someone);
			await someone.pause();

			for (const [name, input] of tools(askId)) {
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const answer = await callTool(name, input, { ...someone.agent, declare });
				const refused = refusedIn(answer.result);
				expect(refused, name).toMatchObject({ v: 1, code: "plan.subscribe", message: MESSAGE });
				// Paying lifts it any moment, so no time to wait out is said.
				expect(refused["retryAfter"], name).toBeNull();
			}

			await someone.resume();
			const answer = await callTool("read_ask", { askId }, { ...someone.agent, declare });
			expect(answer.result?.["isError"] ?? false).toBe(false);
		},
	);

	it.each([true, false])(
		"is refused at once each call that would hold its turn, and follows each as a task once they carry on, declaring tasks: %s",
		async (declare) => {
			const someone = await person();
			// Its move on a question the person asked back hands the ask back to them, which waits.
			const { askId } = await asks(someone);

			const asked = {
				...json({ outcome: "follow_up", question: "Which cache?" }),
				...someone.inbox,
			};

			expect((await api(`/asks/${askId}/reply?owner=person-1`, asked)).status).toBe(200);
			// A permission prompt a hook put to them, whose read waits.
			const session = crypto.randomUUID();
			const input = JSON.stringify({ command: `git push ${session}` });
			const prompt = { tool: "Bash", input, event: "PermissionRequest", session, cwd };
			const held = callTool("ask_permission", prompt, { ...someone.agent, declare: false });
			const promptId = await openedWith(someone, session);
			await someone.pause();
			expect(withoutMeta((await held).result)).toEqual(NO_DECISION);

			const holding = [
				["update_ask", { askId, message: "The build cache." }],
				["read_ask", { askId: promptId }],
				["ask_question", { questions: [{ question: "Keep the cache?" }], project: "pause" }],
			] as const;

			for (const [name, args] of holding) {
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const answer = await callTool(name, args, { ...someone.agent, declare });
				expect(answer.result, name).not.toHaveProperty("taskId");
				expect(refusedIn(answer.result), name).toMatchObject({ code: "plan.subscribe" });
			}

			await someone.resume();

			for (const [name, args] of holding) {
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const answer = await callTool(name, args, { ...someone.agent, declare: true });
				expect(answer.result, name).toMatchObject({ resultType: "task" });
			}
		},
	);

	it("is refused every route at the pause's status", async () => {
		const someone = await person();
		const { askId } = await asks(someone);
		await someone.pause();

		for (const [path, init] of [
			["/agent/questions", json({ questions: [{ question: "Another?" }], project: "p" }, "PUT")],
			["/agent/moves", json({ askId, context: "More." }, "PUT")],
			["/agent/closes", json({ askId, reason: "Done." }, "PUT")],
			["/agent/asks?query=cache", {}],
			[`/agent/asks/${askId}`, {}],
			["/agent/inbox", {}],
			["/agent/uploads", json({ contentType: "image/png" })],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const refused = await api(path, { ...init, ...someone.agent });
			expect(refused.status, path).toBe(402);
			expect(refused.headers.get("Retry-After"), path).toBeNull();
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await refused.json(), path).toEqual({ code: "plan.subscribe", message: MESSAGE });
		}
	});

	it("is told when to try again at a limit that waiting alone ends (429)", async () => {
		const someone = await person();
		await someone.limited();
		const { agent } = someone;
		const refused = refusedIn((await callTool("search_asks", { query: "x" }, agent)).result);
		expect(refused).toMatchObject({ code: "plan.limit" });
		expect(refused["retryAfter"]).toBeGreaterThan(4 * 24 * 60 * 60);
		const route = await api("/agent/asks?query=x", agent);
		expect(route.status).toBe(429);
		expect(Number(route.headers.get("Retry-After"))).toBeGreaterThan(4 * 24 * 60 * 60);
		await route.text();
	});

	it("has its hooks answered nothing, never an error, on either surface", async () => {
		const someone = await person();
		await someone.pause();

		for (const [name, path, input] of hooks()) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const answer = await callTool(name, { v: 1, ...input }, { ...someone.agent, declare: false });
			expect(withoutMeta(answer.result), name).toEqual(quietFor(name));
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const routed = await api(path, { ...json({ v: 1, ...input }, "PUT"), ...someone.agent });
			expect(routed.status, path).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await routed.text(), path).toBe(quietFor(name).content[0]?.text);
		}
	});

	it("has a call auto mode blocked told to the person all the same, on either surface", async () => {
		const someone = await person();
		await someone.pause();
		const session = crypto.randomUUID();
		const blocked = { v: 1, tool: "Bash", input: "{}", reason: "[No]", session, cwd };

		const tool = await callTool("permission_denied", blocked, { ...someone.agent, declare: false });
		expect(textOf(tool.result ?? {})).toMatch(/\S/);

		const routed = await api("/agent/denials", {
			...json({ ...blocked, session: `${session}-route` }, "PUT"),
			...someone.agent,
		});

		expect(routed.status).toBe(200);
		expect(await routed.text()).toMatch(/\S/);

		const listed: {
			readonly open: ReadonlyArray<{ readonly kind: string; readonly blocked?: boolean }>;
		} = await (await api("/snapshot", someone.inbox)).json();

		expect(listed.open.map((ask) => [ask.kind, ask.blocked])).toEqual([
			["update", true],
			["update", true],
		]);
	});

	it("has a command that reaches outside the machine asked about in the terminal, saying why, and an ordinary one left alone", async () => {
		const someone = await person();
		await someone.pause();

		const asked = JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "ask",
				permissionDecisionReason: MESSAGE,
			},
		});

		for (const [command, answer] of [
			["git push", asked],
			["git status", "{}"],
		] as const) {
			const called = { v: 1, ...before(command) };
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const tool = await callTool("ask_permission", called, { ...someone.agent, declare: false });
			expect(textOf(tool.result ?? {}), command).toBe(answer);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const routed = await api("/agent/permissions", { ...json(called, "PUT"), ...someone.agent });
			expect(routed.status, command).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await routed.text(), command).toBe(answer);
		}
	});

	it("is told why at the end of its turn", async () => {
		const someone = await person();
		await someone.pause();
		const ended = { v: 1, event: "turn", session: "s" };

		const answer = await callTool("terminal_answered", ended, { ...someone.agent, declare: false });
		const routed = await api("/agent/terminal", { ...json(ended, "PUT"), ...someone.agent });

		for (const text of [
			JSON.stringify(withoutMeta(answer.result)),
			JSON.stringify(await routed.text()),
		]) {
			expect(text).toContain("plan.subscribe");
			expect(text).toContain(MESSAGE);
		}
	});

	it("follows a task that works on, saying why, and completes once they carry on", async () => {
		const someone = await person();
		const { taskId, askId } = await asks(someone);

		const replied = await api(`/asks/${askId}/reply?owner=person-1`, {
			...json({ outcome: "follow_up", question: "Which cache?" }),
			...someone.inbox,
		});

		expect(replied.status).toBe(200);
		await someone.pause();
		expect((await rpc("tasks/get", { taskId }, someone.agent)).result).toMatchObject({
			status: "working",
			statusMessage: MESSAGE,
		});
		await someone.resume();
		expect((await rpc("tasks/get", { taskId }, someone.agent)).result).toMatchObject({
			status: "completed",
		});
	});
});

describe("a person whose asks are paused", () => {
	it("reads them, and is refused every move with 403 ask.paused, in the pause's words", async () => {
		const someone = await person();
		const { askId } = await asks(someone);
		await someone.pause();
		const on = `/asks/${askId}`;
		const read = await api(`${on}?owner=person-1`, someone.inbox);
		expect(read.status).toBe(200);
		expect((await api("/snapshot", someone.inbox)).status).toBe(200);
		const until = new Date(Date.now() + DAY).toISOString();

		for (const [path, init] of [
			[`${on}/reply`, json({ outcome: "dismissed" })],
			[`${on}/snooze`, json({ until })],
			[`${on}/snooze`, { method: "DELETE" }],
			[`${on}/archive`, { method: "POST" }],
			[`${on}/archive`, { method: "DELETE" }],
			[`${on}/audience`, json({ workspace: true, groups: [], canDecide: false }, "PUT")],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const refused = await api(`${path}?owner=person-1`, { ...init, ...someone.inbox });
			expect(refused.status, path).toBe(403);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			expect(await refused.json(), path).toEqual({ code: "ask.paused", message: MESSAGE });
		}
	});
});
