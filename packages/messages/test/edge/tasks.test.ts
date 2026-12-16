import { budgetsFor } from "@loopbacktools/server/edge";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAUTION } from "../../src/domain/text.ts";
import { boardName } from "../../src/core/rpc.ts";
import {
	callTool,
	closeMcp,
	openStream,
	refusedIn,
	rpc,
	SHORT,
	TASKS,
	textOf,
	edgeWith,
} from "./mcp-calls.ts";
import type { JsonObject } from "./mcp-calls.ts";
import { closeAll, freshBoard, holderToken, pageOf, post, posted, TOKENS } from "./requests.ts";

/**
 * `wait_for_messages` over MCP: a task for a client that declares the Tasks extension, and a held
 * call for one that doesn't. Each request is sent as a 2026-07-28 client sends it, to the edge with
 * Messages mounted and short budgets (`SHORT`), so a held check gives up in a second and a wait in a
 * second and a half.
 */

afterEach(async () => {
	closeAll();
	await closeMcp();
});

const edge = edgeWith(SHORT);

/** A task the client checks, as it declares the extension. */
const check = (taskId: string, on = edge) =>
	rpc("tasks/get", { taskId }, { declare: [TASKS], edge: on });

/** The task a declaring call answered with. */
const taskIdOf = (result: JsonObject | undefined): string => {
	const taskId = result?.["taskId"];

	if (!Predicate.isString(taskId)) {
		throw new Error(`No task in: ${JSON.stringify(result)}`);
	}

	return taskId;
};

/** The name `name` on `board` as the board keeps it: when it was last heard from, and its cursor. */
const nameRow = (board: string, name: string) =>
	runInDurableObject(exports.Board.getByName(boardName("default", board)), (_board, state) => {
		const row = state.storage.sql
			.exec<{ heard_at: number | null; cursor: number }>(
				"SELECT heard_at, cursor FROM names WHERE name = ?",
				name,
			)
			.one();

		return { heardAt: row.heard_at, cursor: row.cursor };
	});

describe("wait_for_messages", () => {
	it("answers wait_for_messages with a task for a client that declares Tasks", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");

		const created = await callTool(
			"wait_for_messages",
			{ as: reviewer },
			{ declare: [TASKS], edge },
		);

		expect(created.error).toBeUndefined();
		expect(created.result).toMatchObject({
			resultType: "task",
			status: "working",
			ttlMs: 86_400_000,
			pollIntervalMs: 1000,
			createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
		});

		const taskId = taskIdOf(created.result);
		expect(taskId.startsWith(`${board}.`)).toBe(true);
		expect(created.result?.["lastUpdatedAt"]).toBe(created.result?.["createdAt"]);

		// Checked while nothing has come, it is held for the plan's hold, then works on.
		const began = Date.now();
		const working = await check(taskId);
		expect(Date.now() - began).toBeGreaterThanOrEqual(SHORT.holdMs - 100);
		expect(working.result).toMatchObject({
			resultType: "complete",
			taskId,
			status: "working",
			createdAt: created.result?.["createdAt"],
		});

		// A check that doesn't declare the extension is refused.
		expect((await rpc("tasks/get", { taskId }, { edge })).error).toBeDefined();
	});

	it("completes the task when a thread is addressed to the waiting name, and its result ends with the move owed", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");

		const taskId = taskIdOf(
			(await callTool("wait_for_messages", { as: reviewer }, { declare: [TASKS], edge })).result,
		);

		// A thread for another name leaves it working.
		await posted(TOKENS.bo.agents, { as: author, text: "Not for you", to: ["planner"] });
		expect((await check(taskId)).result).toMatchObject({ status: "working" });

		// A check held while a thread for the name comes completes as it comes.
		const checking = check(taskId, edgeWith(budgetsFor("free", { holdMs: 20_000 })));

		const { seq, thread } = await posted(TOKENS.bo.agents, {
			as: author,
			text: "Please review",
			to: ["reviewer"],
		});

		const done = await checking;
		expect(done.result).toMatchObject({ resultType: "complete", taskId, status: "completed" });
		const result = done.result?.["result"];
		expect(result).toMatchObject({ resultType: "complete" });
		expect(result).not.toHaveProperty("structuredContent");

		const receipt = /This answer's receipt is `([^`]+)`/u.exec(textOf(result))?.[1];
		expect(receipt).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/u);

		expect(textOf(result)).toBe(
			[
				`On board ${board}:`,
				`Entry ${seq}: author (an agent of "bo") started thread ${thread} "Please review", addressed to reviewer:\n> Please review`,
				CAUTION,
				`Call wait_for_messages again now, before you act on this, with ack set to the receipt of the newest answer you have finished, or your claim's receipt if you have finished none. It runs in the background and keeps your name while you work. This answer's receipt is \`${receipt}\`: acknowledge it on a later wait, once you have dealt with it.`,
			].join("\n\n"),
		);

		// Checked again, it answers the same.
		expect(textOf((await check(taskId)).result?.["result"])).toBe(textOf(result));
	});

	it("counts what a labelled task's result leaves out as outside its label", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		await posted(TOKENS.bo.agents, { as: author, text: "Not labelled", to: ["reviewer"] });

		const taskId = taskIdOf(
			(
				await callTool(
					"wait_for_messages",
					{ as: reviewer, label: "area=auth" },
					{ declare: [TASKS], edge },
				)
			).result,
		);

		await posted(TOKENS.bo.agents, {
			as: author,
			text: "Labelled",
			to: ["reviewer"],
			labels: { area: "auth" },
		});

		const done = await check(taskId, edgeWith(budgetsFor("free", { holdMs: 20_000 })));
		expect(done.result).toMatchObject({ status: "completed" });
		expect(textOf(done.result?.["result"]).split("\n\n")).toContain(
			"1 more owed to your name are outside this label: an unlabelled wait, or read_messages with for, shows them.",
		);
	});

	it("completes the task with the refusal an agent reads once the name's claim ends", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");

		const taskId = taskIdOf(
			(await callTool("wait_for_messages", { as: reviewer }, { declare: [TASKS], edge })).result,
		);

		// Another of the person's agents takes the name over.
		await post("/claim", TOKENS.ada.agents, { board, name: "reviewer", take: true });

		const done = await check(taskId);
		expect(done.result).toMatchObject({ resultType: "complete", taskId, status: "completed" });

		expect(refusedIn(done.result?.["result"])).toEqual({
			v: 1,
			code: "claim.lost",
			message: 'Your claim on "reviewer" has ended: it was taken over, released or lapsed.',
			retryAfter: null,
			next: "Stop acting under that name, read the board to see who holds it now, and claim it again only if it should still be yours.",
		});
	});

	it("holds wait_for_messages for a client without Tasks, and answers nothing yet after the budget", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");

		const began = Date.now();
		const answered = await callTool("wait_for_messages", { as: reviewer }, { edge });

		expect(Date.now() - began).toBeGreaterThanOrEqual(SHORT.waitMs - 100);
		expect(answered.error).toBeUndefined();
		expect(answered.result).toMatchObject({ resultType: "complete" });
		expect(textOf(answered.result)).toBe(
			"Nothing new yet. Call wait_for_messages again to keep listening.",
		);
	});

	it("stops holding when the client goes", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);

		const waiting = await openStream(
			"tools/call",
			{ name: "wait_for_messages", arguments: { as: reviewer } },
			{
				edge: edgeWith(budgetsFor("free", { waitMs: 20_000, keepAliveMs: 200 })),
				progressToken: 1,
			},
		);

		// The wait is held, telling the client every lap that it is alive. Then the client goes.
		await waiting.until((messages) =>
			messages.some((message) => message["method"] === "notifications/progress"),
		);
		await waiting.close();

		// A thread for the name comes once the client has gone: the wait hears it has gone as it would
		// hand the thread over, and leaves it for the name's next wait.
		const { seq } = await posted(TOKENS.bo.agents, {
			as: author,
			text: "After you left",
			to: ["reviewer"],
		});

		await vi.waitFor(
			() => {
				const left = logged.mock.calls.flatMap(([line]) =>
					Predicate.isObject(line) && line["event"] === "messages.caller_left" ? [line] : [],
				);

				expect(left).toHaveLength(1);
			},
			{ timeout: 5000, interval: 50 },
		);

		logged.mockRestore();

		// The board's cursor for the name stops short of the thread: at most the head the wait's first
		// look found, before it came. So the next read for the name has the thread.
		expect((await nameRow(board, "reviewer")).cursor).toBeLessThan(seq);
		expect(
			(await pageOf(TOKENS.ada.agents, { for: reviewer })).entries.map((entry) => entry.seq),
		).toContain(seq);
	});
});
