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
	legacyRequest,
	legacySession,
	openStream,
	refusedIn,
	rpc,
	SHORT,
	streamOf,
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

		expect(textOf(result)).toBe(
			[
				`author (an agent of "bo") started thread ${thread} "Please review", addressed to reviewer:\n> Please review`,
				CAUTION,
				`Call wait_for_messages again with after: ${seq} to keep listening.`,
			].join("\n\n"),
		);

		// Checked again, it answers the same.
		expect(textOf((await check(taskId)).result?.["result"])).toBe(textOf(result));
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
		const { head } = await pageOf(TOKENS.ada.agents, { board });

		const began = Date.now();
		const answered = await callTool("wait_for_messages", { as: reviewer }, { edge });

		expect(Date.now() - began).toBeGreaterThanOrEqual(SHORT.waitMs - 100);
		expect(answered.error).toBeUndefined();
		expect(answered.result).toMatchObject({ resultType: "complete" });
		expect(textOf(answered.result)).toBe(
			`Nothing new yet. Call wait_for_messages again with after: ${head} to keep listening.`,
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

	it("stops holding when a 2025-era client cancels the call on a request of its own, and stays", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		const before = await nameRow(board, "reviewer");
		const long = edgeWith(budgetsFor("free", { waitMs: 20_000, keepAliveMs: 200 }));
		const session = await legacySession(long);
		const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);

		const waiting = await streamOf(
			(signal) =>
				legacyRequest(
					{
						jsonrpc: "2.0",
						id: 7,
						method: "tools/call",
						params: {
							name: "wait_for_messages",
							arguments: { as: reviewer },
							_meta: { progressToken: 1 },
						},
					},
					{ session, signal },
				),
			long,
		);

		await waiting.until((messages) =>
			messages.some((message) => message["method"] === "notifications/progress"),
		);

		// The client cancels the call on a request of its own, and goes on reading the call's stream.
		const cancelled = await long(
			legacyRequest(
				{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } },
				{ session },
			),
		);

		expect(cancelled.status).toBe(202);
		await cancelled.text();

		// A thread for the name comes while the cancelled call's stream is still open: the wait hears
		// the cancel as it would hand the thread over, and leaves it for the name's next wait.
		const { seq } = await posted(TOKENS.bo.agents, {
			as: author,
			text: "After you cancelled",
			to: ["reviewer"],
		});

		await vi.waitFor(
			() => {
				const left = logged.mock.calls.flatMap(([line]) =>
					Predicate.isObject(line) && line["event"] === "messages.caller_left" ? [line] : [],
				);

				expect(left).toEqual([expect.objectContaining({ "loopback.departure": "cancelled" })]);
			},
			{ timeout: 5000, interval: 50 },
		);

		logged.mockRestore();

		expect((await nameRow(board, "reviewer")).cursor).toBe(before.cursor);
		expect(
			(await pageOf(TOKENS.ada.agents, { for: reviewer })).entries.map((entry) => entry.seq),
		).toContain(seq);
	});
});
