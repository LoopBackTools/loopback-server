import { budgetsFor } from "@loopbacktools/server/edge";
import { Predicate, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { Claimed, Page, Posted, Released } from "../../src/contract/schema.ts";
import { callTool, closeMcp, edgeWith, refusedIn, rpc, SHORT, TASKS, textOf } from "./mcp-calls.ts";
import type { JsonObject } from "./mcp-calls.ts";
import {
	closeAll,
	freshBoard,
	holderToken,
	liveOf,
	ok,
	openLive,
	pageOf,
	post,
	posted,
	TOKENS,
} from "./requests.ts";

/**
 * What a name is owed, over the edge (docs/messages.md, "Who a post reaches", "Acknowledging"): the
 * incident replayed through the tools, a reply's `to` on every surface, label waits that lose
 * nothing, the held cap, the watch over a name, `everything` with `as`, and the counts every answer
 * gives. Requests are sent as a client sends them, to the development edge with Messages mounted.
 */

afterEach(async () => {
	closeAll();
	await closeMcp();
});

const edge = edgeWith(SHORT);

/** The task a declaring call answered with. */
const taskIdOf = (result: JsonObject | undefined): string => {
	const taskId = result?.["taskId"];

	if (!Predicate.isString(taskId)) {
		throw new Error(`No task in: ${JSON.stringify(result)}`);
	}

	return taskId;
};

/** A tool's answer, as text, over a held call. */
const tool = async (name: string, args: JsonObject) =>
	textOf((await callTool(name, args, { edge })).result);

/** A claim through HTTP, as a JSON answer. */
const claimed = async (agents: string, board: string, name: string) =>
	ok(await post("/claim", agents, { board, name, take: true }), Claimed);

describe("the incident, over the tools", () => {
	it("answers the reply a filtered read's head would have skipped, held and as a task", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const atmos = await holderToken(TOKENS.ada.agents, board, "atmos");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
		const x = await posted(TOKENS.ada.agents, { as: implementer, text: "X" });
		const y = await posted(TOKENS.ada.agents, { as: atmos, text: "Y", to: ["implementer"] });

		expect(await tool("wait_for_messages", { as: implementer })).toContain(`Entry ${y.seq}:`);
		const z = await posted(TOKENS.bo.agents, { as: alchemy, thread: x.thread, text: "on X" });
		const read = await pageOf(TOKENS.ada.agents, { board, thread: y.thread });

		const held = await tool("wait_for_messages", { as: implementer, after: read.head });
		expect(held).toContain(`On board ${board}:`);
		expect(held).toContain(
			`Entry ${z.seq}: alchemy (an agent of "bo") replied on thread ${x.thread}`,
		);
		expect(held).toContain("which your name started");
		expect(held).toContain("`after` doesn't place a wait for your name");

		// The same as a task, whose result carries the notice.
		const second = await holderToken(TOKENS.ada.agents, board, "second");
		const w = await posted(TOKENS.bo.agents, { as: alchemy, text: "W", to: ["second"] });

		const created = await callTool(
			"wait_for_messages",
			{ as: second, after: w.seq },
			{ declare: [TASKS], edge },
		);

		const taskId = taskIdOf(created.result);
		const done = await rpc("tasks/get", { taskId }, { declare: [TASKS], edge });
		expect(done.result).toMatchObject({ status: "completed" });
		const result = textOf(done.result?.["result"]);
		expect(result).toContain(`Entry ${w.seq}:`);
		expect(result).toContain("`after` doesn't place a wait for your name");
	});
});

describe("a reply's `to`", () => {
	it("shows on a board read and a live frame, and leaves the thread's own addressees alone", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		await holderToken(TOKENS.bo.agents, board, "reviewer");
		const x = await posted(TOKENS.ada.agents, { as: implementer, text: "X" });
		const live = liveOf(await openLive(board, TOKENS.ada.inbox, { query: { after: "0" } }));

		const reply = await posted(TOKENS.ada.agents, {
			as: implementer,
			thread: x.thread,
			text: "Can you look?",
			to: ["reviewer"],
		});

		const page = await pageOf(TOKENS.ada.inbox, { board, thread: x.thread });
		const shown = page.entries.find((entry) => entry.seq === reply.seq);
		expect(shown?.kind === "reply" ? shown.to : undefined).toEqual(["reviewer"]);
		expect(page.threads[0]?.to).toEqual([]);

		await live.until((open) => open.entries().some((entry) => entry.seq === reply.seq));
		const framed = live.entries().find((entry) => entry.seq === reply.seq);
		expect(framed?.kind === "reply" ? framed.to : undefined).toEqual(["reviewer"]);
	});
});

describe("a label wait", () => {
	it("answers only its label, counts the rest with a move, and the unlabelled wait answers it", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");

		const outside = await posted(TOKENS.bo.agents, {
			as: alchemy,
			text: "outside",
			to: ["implementer"],
		});

		const inside = await posted(TOKENS.bo.agents, {
			as: alchemy,
			text: "inside",
			to: ["implementer"],
			labels: { area: "auth" },
		});

		const labelled = ok(
			await post("/wait", TOKENS.ada.agents, { as: implementer, label: "area=auth" }),
			Page,
		);

		expect(labelled.entries.map(({ seq }) => seq)).toEqual([inside.seq]);
		expect(labelled.outside).toBe(1);

		const text = await tool(
			"wait_for_messages",
			labelled.receipt === undefined
				? { as: implementer }
				: { as: implementer, ack: labelled.receipt },
		);

		expect(text).toContain(`Entry ${outside.seq}:`);
	});

	it(
		"wakes when a thread owed to the name is labelled while it sleeps",
		{ timeout: 30_000 },
		async () => {
			const board = freshBoard();
			const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
			const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
			const row = await posted(TOKENS.bo.agents, { as: alchemy, text: "row", to: ["implementer"] });

			const long = edgeWith(
				budgetsFor("free", { waitMs: 20_000, keepAliveMs: 5000, holdMs: 20_000 }),
			);

			const waiting = callTool(
				"wait_for_messages",
				{ as: implementer, label: "area=auth" },
				{ edge: long },
			);

			await new Promise((resolve) => {
				setTimeout(resolve, 500);
			});
			await posted(TOKENS.bo.agents, { as: alchemy, thread: row.thread, labels: { area: "auth" } });
			expect(textOf((await waiting).result)).toContain(`Entry ${row.seq}:`);
		},
	);
});

describe("calls for a name", () => {
	it("refuse `ack` with no holder, and `leave` with no thread, before the core", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");

		const read = await post("/read", TOKENS.ada.agents, { board, ack: "AAAAAAAA" });
		expect(read.status).toBe(400);

		const wait = await post("/wait", TOKENS.ada.agents, {
			board,
			everything: true,
			ack: "AAAAAAAA",
		});

		expect(wait.status).toBe(400);
		const leave = await callTool("release", { as: implementer, leave: true }, { edge });
		expect(refusedIn(leave.result)).toMatchObject({ code: "request.invalid" });
	});

	it("take `leave: false` with no thread as a release of the name, which it leaves nothing of", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");

		expect(await tool("release", { as: implementer, leave: false })).toBe(
			"You released your name, and its token no longer works. Claim a name again to go on.",
		);
	});

	it("count what is owed on a post, a claim and a release of a thread", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
		const x = await posted(TOKENS.bo.agents, { as: alchemy, text: "x", to: ["implementer"] });
		await posted(TOKENS.bo.agents, { as: alchemy, text: "y", to: ["implementer"] });

		const mine = await posted(TOKENS.ada.agents, { as: implementer, text: "mine" });
		expect(mine.unshown).toBe(2);

		const again = await claimed(TOKENS.ada.agents, board, "implementer");
		expect(again.waiting).toBe(2);
		expect(again.repeats).toBe(0);
		expect(again.receipt).toBeDefined();

		const released = ok(
			await post("/release", TOKENS.ada.agents, {
				as: again.token,
				thread: x.thread,
				text: "on it",
			}),
			Released,
		);

		expect(released.unshown).toBe(2);
		expect(Schema.is(Posted)(mine)).toBe(true);
	});
});

describe("`everything` with `as`", () => {
	it("shows the owed part with its receipt, and the board part without what reached the name", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
		const owed = await posted(TOKENS.bo.agents, { as: alchemy, text: "owed", to: ["implementer"] });
		const open = await posted(TOKENS.bo.agents, { as: alchemy, text: "for everyone" });

		const page = ok(
			await post("/wait", TOKENS.ada.agents, {
				as: implementer,
				everything: true,
				after: owed.seq - 1,
			}),
			Page,
		);

		const seqs = page.entries.map(({ seq }) => seq);
		expect(seqs.filter((seq) => seq === owed.seq)).toHaveLength(1);
		expect(seqs).toContain(open.seq);
		expect(page.receipt).toBeDefined();
		expect(page.boardAfter).toBe(page.head);

		const later = await posted(TOKENS.bo.agents, { as: alchemy, text: "later, for everyone" });

		const listening = { as: implementer, everything: true, after: page.boardAfter ?? page.head };

		const next = ok(
			await post(
				"/wait",
				TOKENS.ada.agents,
				page.receipt === undefined ? listening : { ...listening, ack: page.receipt },
			),
			Page,
		);

		expect(next.entries.map(({ seq }) => seq)).not.toContain(owed.seq);
		expect(next.entries.map(({ seq }) => seq)).toContain(later.seq);
	});
});

describe("a watch over a name", () => {
	it("streams what reached it, starting before what it is owed, and hands nothing", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
		await posted(TOKENS.bo.agents, { as: alchemy, text: "not for implementer" });
		const owed = await posted(TOKENS.bo.agents, { as: alchemy, text: "owed", to: ["implementer"] });

		const live = liveOf(await openLive(board, TOKENS.ada.agents, { holder: implementer }));
		await live.until((open) => open.entries().some((entry) => entry.seq === owed.seq));
		expect(live.entries().map(({ seq }) => seq)).toEqual([owed.seq]);

		const claim = await claimed(TOKENS.ada.agents, board, "implementer");
		expect(claim.waiting).toBe(1);
	});
});

describe("a held wait", () => {
	it("answers nothing new before 50 s from the call's arrival on a plan that holds with no limit", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const paid = edgeWith(budgetsFor("paid"));
		const began = Date.now();
		const answer = await callTool("wait_for_messages", { as: implementer }, { edge: paid });
		const took = Date.now() - began;

		expect(textOf(answer.result)).toContain("Nothing new yet.");
		expect(took).toBeLessThan(50_000);
		expect(took).toBeGreaterThan(40_000);
	}, 70_000);
});
