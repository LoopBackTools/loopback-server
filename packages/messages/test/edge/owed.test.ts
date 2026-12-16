import { budgetsFor } from "@loopbacktools/server/edge";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Predicate, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PostInput, WaitInput } from "../../src/contract/index.ts";
import { Claimed, Page, Posted, Released } from "../../src/contract/schema.ts";
import { boardName } from "../../src/core/rpc.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import { callTool, closeMcp, edgeWith, refusedIn, rpc, SHORT, TASKS, textOf } from "./mcp-calls.ts";
import type { JsonObject } from "./mcp-calls.ts";
import {
	BASE,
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

/**
 * `count` entries older code wrote after the board's head without projecting them, structure only: a
 * backlog that leaves the board behind, as a board started on new code over 0.9.1's history is.
 */
const behindBy = async (board: string, count: number) => {
	await runInDurableObject(
		exports.Board.getByName(boardName("default", board)),
		(_board, state) => {
			state.storage.sql.exec(
				"WITH RECURSIVE base(m) AS (SELECT MAX(seq) FROM entries), n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO entries (seq, at, kind, thread, author, person, body, data, revision) SELECT m + i, 0, 'opened', NULL, NULL, NULL, NULL, NULL, 1 FROM n, base",
				count,
			);
		},
	);
};

/** A claim through HTTP, as an agent of `agents` makes it: its token and its receipt. */
const claimedFresh = async (agents: string, board: string, name: string) =>
	ok(await post("/claim", agents, { board, name }), Claimed);

/** A wait started as a task by a client that declares Tasks, and its id. */
const taskOf = async (args: JsonObject) =>
	taskIdOf((await callTool("wait_for_messages", args, { declare: [TASKS], edge })).result);

/** One `tasks/get` of a polling client: the task as it stands, and its result's text once completed. */
const polled = async (taskId: string) => {
	const got = await rpc("tasks/get", { taskId }, { declare: [TASKS], edge });

	return { status: got.result?.["status"], text: textOf(got.result?.["result"]) };
};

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
		// A held wait's client acts first, and waits again after.
		expect(held).toMatch(
			/^Receipt: `([^`]+)`\. Once you have handled these, call wait_for_messages again with ack: `\1` to keep listening\.$/mu,
		);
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
		expect(result).toContain("Call wait_for_messages again now, before you act on this");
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

/** How long `call` took to settle, in ms, beside what it settled with. */
const timed = async <A>(call: Promise<A>) => {
	const began = Date.now();
	const answer = await call;

	return { answer, took: Date.now() - began };
};

describe("a held wait", () => {
	it("answers nothing new before 50 s from the call's arrival, on MCP and over HTTP, on a plan that holds with no limit, the catch-up's time included", async () => {
		const board = freshBoard();
		// Two names, as two waits of one holder would replace each other.
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const paid = edgeWith(budgetsFor("paid"));

		// Behind by more than the chunk each call catches up first.
		await behindBy(board, 600);

		const [mcp, http] = await Promise.all([
			timed(callTool("wait_for_messages", { as: implementer }, { edge: paid })),
			timed(
				paid(
					new Request(`${BASE}/wait`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${TOKENS.ada.agents}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ as: reviewer }),
					}),
				).then(async (response) => ({
					status: response.status,
					page: Schema.decodeUnknownSync(Schema.fromJsonString(Page))(await response.text()),
				})),
			),
		]);

		expect(textOf(mcp.answer.result)).toContain("Nothing new yet.");
		expect(http.answer.status).toBe(200);
		expect(http.answer.page.entries).toEqual([]);

		for (const { took } of [mcp, http]) {
			expect(took).toBeLessThan(50_000);
			expect(took).toBeGreaterThan(40_000);
		}
	}, 70_000);
});

describe("one open wait per holder, through tasks/get", () => {
	it("doesn't answer again what a fetched task's result showed: a second wait holds, and a read shows it, marked", async () => {
		const board = freshBoard();
		const me = await claimedFresh(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
		const ack = me.receipt ?? "";
		const first = await taskOf({ as: me.token, ack });
		const row = await posted(TOKENS.bo.agents, { as: alchemy, text: "row", to: ["implementer"] });
		const done = await polled(first);
		expect(done.status).toBe("completed");
		expect(done.text).toContain(`Entry ${row.seq}:`);

		const second = await taskOf({ as: me.token, ack });
		expect((await polled(second)).status).toBe("working");

		const read = await tool("read_messages", { for: me.token });
		expect(read).toContain(`Entry ${row.seq}:`);
		expect(read).toContain("Shown to you before and not acknowledged");
	});

	it("replaces a task that completed and was never fetched, whose result says so, and the newer one answers the row unmarked", async () => {
		const board = freshBoard();
		const me = await claimedFresh(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");
		const ack = me.receipt ?? "";
		const first = await taskOf({ as: me.token, ack });
		const row = await posted(TOKENS.bo.agents, { as: alchemy, text: "row", to: ["implementer"] });

		// The client stopped polling the first, and waits again.
		const second = await taskOf({ as: me.token, ack });
		const replaced = await polled(first);
		expect(replaced.status).toBe("completed");
		expect(replaced.text).toContain("A newer wait for your name replaced this one");

		const answered = await polled(second);
		expect(answered.status).toBe("completed");
		expect(answered.text).toContain(`Entry ${row.seq}:`);
		expect(answered.text).not.toContain("Shown before");
	});
});

describe("a live socket for a name, across a catch-up", () => {
	it("sees every entry that reaches the name, those the catch-up writes after the socket opened included", async () => {
		const board = freshBoard();
		const implementer = await holderToken(TOKENS.ada.agents, board, "implementer");
		const alchemy = await holderToken(TOKENS.bo.agents, board, "alchemy");

		const before = await posted(TOKENS.bo.agents, {
			as: alchemy,
			text: "before",
			to: ["implementer"],
		});

		await behindBy(board, 600);

		const live = liveOf(await openLive(board, TOKENS.ada.agents, { holder: implementer }));
		await live.until((open) => open.entries().some((entry) => entry.seq === before.seq));

		// Behind, each is left for the catch-up, which projects and pushes it.
		const during = await posted(TOKENS.bo.agents, {
			as: alchemy,
			text: "during",
			to: ["implementer"],
		});

		await posted(TOKENS.bo.agents, { as: alchemy, text: "for everyone" });

		const after = await posted(TOKENS.bo.agents, {
			as: alchemy,
			text: "after",
			to: ["implementer"],
		});

		await live.until((open) => open.entries().some((entry) => entry.seq === after.seq), 30_000);

		expect(live.entries().map(({ seq }) => seq)).toEqual([before.seq, during.seq, after.seq]);
	}, 60_000);
});

describe("`everything` with `as`, page by page", () => {
	it("pages the owed part and the board part apart, each once, the board part leaving out what reached the name", async () => {
		const board = freshBoard();
		const implementer = await claimedFresh(TOKENS.ada.agents, board, "implementer");

		const writers = await Promise.all(
			Array.from({ length: 6 }, async (_, index) =>
				holderToken(TOKENS.bo.agents, board, `writer-${index}`),
			),
		);

		const write = async (index: number, body: Omit<PostInput, "as">) =>
			posted(TOKENS.bo.agents, { ...body, as: writers[index % writers.length] ?? "" });

		// 120 owed to implementer, then 110 for everyone, one of them, past the board part's first page,
		// addressed to it.
		const owed: Array<number> = [];

		for (let index = 0; index < 120; index++) {
			// oxlint-disable-next-line no-await-in-loop -- posts land one after another, each its own seq
			owed.push((await write(index, { text: `owed ${index}`, to: ["implementer"] })).seq);
		}

		const after = owed.at(-1) ?? 0;
		const everyone: Array<number> = [];
		let addressed = 0;

		for (let index = 0; index < 110; index++) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			const p = await write(
				index,
				index === 105 ? { text: "late, for you", to: ["implementer"] } : { text: `open ${index}` },
			);

			if (index === 105) {
				addressed = p.seq;
			} else {
				everyone.push(p.seq);
			}
		}

		// Through an edge whose wait holds a second and a half, so the last, which nothing answers, ends soon.
		const wait = async (body: Omit<WaitInput, "as" | "everything">) => {
			const response = await edge(
				new Request(`${BASE}/wait`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${TOKENS.ada.agents}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ ...body, as: implementer.token, everything: true }),
				}),
			);

			expect(response.status).toBe(200);

			return Schema.decodeUnknownSync(Schema.fromJsonString(Page))(await response.text());
		};

		const first = await wait({ after, ack: implementer.receipt ?? "" });
		const firstSeqs = first.entries.map(({ seq }) => seq);
		expect(firstSeqs.filter((seq) => seq <= after)).toEqual(owed.slice(0, 100));
		expect(firstSeqs.filter((seq) => seq > after)).toEqual(everyone.slice(0, 100));
		expect(first.boardAfter).toBe(everyone[99]);

		const second = await wait({ after: first.boardAfter ?? 0, ack: first.receipt ?? "" });
		const secondSeqs = second.entries.map(({ seq }) => seq);
		// The owed part first, the rest of what is owed, then the board part, which leaves out the late one.
		expect(secondSeqs).toEqual([...owed.slice(100), addressed, ...everyone.slice(100)]);
		expect(
			second.entries.every(
				(entry) => (entry.kind === "post" ? entry.reached?.shownBefore : undefined) === undefined,
			),
		).toBe(true);
		expect(second.boardAfter).toBe(second.head);

		// Shown and acknowledged in the owed part, the late one isn't shown again by a board part.
		const third = await wait({ after: first.boardAfter ?? 0, ack: second.receipt ?? "" });
		expect(third.entries.map(({ seq }) => seq)).not.toContain(addressed);

		// With no `after`, the board part starts at the head.
		const atHead = await wait({ ack: third.receipt ?? second.receipt ?? "" });
		expect(atHead.entries).toEqual([]);
	}, 120_000);
});

describe("the edge, meeting a core behind its caller", () => {
	it("serves a core's CoreBehind as core.retry_later, over HTTP and over MCP", async () => {
		const behind = edgeWith(SHORT, {
			core: (real): MessagesCoreRpc => ({
				claim: async () => ({
					rpc: 2,
					ok: false,
					error: {
						code: "CoreBehind",
						message:
							"Messages' core reads an older revision of its contract than the call. Try again once it is updated.",
					},
				}),
				release: async (...args) => real.release(...args),
				post: async (...args) => real.post(...args),
				read: async (...args) => real.read(...args),
				follow: async (...args) => real.follow(...args),
				boards: async (...args) => real.boards(...args),
				removeEntry: async (...args) => real.removeEntry(...args),
				wait: async (...args) => real.wait(...args),
				startWait: async (...args) => real.startWait(...args),
				checkWait: async (...args) => real.checkWait(...args),
				waitResult: async (...args) => real.waitResult(...args),
				cancelWait: async (...args) => real.cancelWait(...args),
				fetch: async (...args) => real.fetch(...args),
				erase: async (...args) => real.erase(...args),
				removePerson: async (...args) => real.removePerson(...args),
				pause: async (...args) => real.pause(...args),
				revision: async () => real.revision(),
				ready: async (...args) => real.ready(...args),
			}),
		});

		const lines: Array<string> = [];
		const errors: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
				lines.push(JSON.stringify(written));

				if (method === "error") {
					errors.push(JSON.stringify(written));
				}
			}),
		);

		const over = await behind(
			new Request(`${BASE}/claim`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${TOKENS.ada.agents}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ board: freshBoard(), name: "implementer" }),
			}),
		);

		expect(over.status).toBe(503);
		expect(await over.json()).toMatchObject({ code: "core.retry_later" });

		const claiming = await callTool(
			"claim",
			{ board: freshBoard(), name: "implementer" },
			{ edge: behind },
		);

		for (const spy of spies) {
			spy.mockRestore();
		}

		expect(refusedIn(claiming.result)).toMatchObject({ code: "core.retry_later" });
		// It ran nothing, and its caller tries again: no one pages it, nor writes an error of it.
		expect(lines.filter((line) => line.includes("messages.core_failed"))).toEqual([]);
		expect(errors).toEqual([]);
	});

	it("says in a read, a held wait and a task's result how many messages wait for a name that lapsed", async () => {
		const board = freshBoard();
		const quiet = await claimedFresh(TOKENS.ada.agents, board, "quiet");
		const watcher = await claimedFresh(TOKENS.bo.agents, board, "watcher");
		await posted(TOKENS.bo.agents, { as: watcher.token, text: "For you", to: ["quiet"] });
		expect(quiet.name).toBe("quiet");

		// Last heard from a lease ago, as a name whose agent stopped is.
		await runInDurableObject(
			exports.Board.getByName(boardName("default", board)),
			(_board, state) => {
				state.storage.sql.exec(
					"UPDATE names SET heard_at = heard_at - ? WHERE name = 'quiet'",
					NAME_LEASE_MS,
				);
			},
		);

		const said =
			"The name quiet lapsed: nothing was heard from its agent for 2 minutes. 1 message is waiting for it. Its threads are free to claim.";

		const everything = { as: watcher.token, everything: true, after: 0 };
		const bo = { edge, token: TOKENS.bo.agents };
		const read = await callTool("read_messages", { board, after: 0 }, bo);
		expect(textOf(read.result)).toContain(said);
		const held = await callTool("wait_for_messages", everything, bo);
		expect(textOf(held.result)).toContain(said);

		const task = taskIdOf(
			(await callTool("wait_for_messages", everything, { ...bo, declare: [TASKS] })).result,
		);

		const got = await rpc("tasks/get", { taskId: task }, { ...bo, declare: [TASKS] });
		expect(textOf(got.result?.["result"])).toContain(said);

		// Over HTTP the page is the contract's, which says nothing of it.
		const page = await post("/read", TOKENS.bo.agents, { board, after: 0 });
		expect(
			Object.keys(
				Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(page.body),
			).toSorted(),
		).toEqual(["entries", "head", "more", "threads"]);
	});

	it("tells a claim of a name held before how to read what it wrote, over the tools alone", async () => {
		const board = freshBoard();
		const first = await claimedFresh(TOKENS.ada.agents, board, "reviewer");
		await posted(TOKENS.ada.agents, { as: first.token, text: "Where I got to" });

		const taken = await callTool("claim", { board, name: "reviewer", take: true }, { edge });
		expect(textOf(taken.result)).toContain(
			`read what it wrote with read_messages board: ${board}, author: reviewer.`,
		);

		// The read it names shows what the name wrote.
		const read = await callTool("read_messages", { board, author: "reviewer" }, { edge });
		expect(textOf(read.result)).toContain("Where I got to");

		const over = await post("/claim", TOKENS.ada.agents, { board, name: "reviewer", take: true });
		expect(over.status).toBe(200);
		expect(over.body).not.toHaveProperty("wrote");
	});
});
