import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { budgetsFor } from "@loopbacktools/server-091/edge";
import {
	Claimed as Claimed091,
	Page as Page091,
	Posted as Posted091,
	Released as Released091,
} from "@loopbacktools/messages-091/contract/schema";
import { Effect, Predicate, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { boardName } from "../../src/core/rpc.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import { boardIn } from "../core/messages.ts";
import { owedSeqs } from "../core/owed.ts";
import { callTool, closeMcp, rpc, TASKS, textOf } from "../edge/mcp-calls.ts";
import type { Edge, JsonObject } from "../edge/mcp-calls.ts";
import { BASE, freshBoard, TOKENS } from "../edge/requests.ts";
import { edge091 } from "./worker.ts";
import type { Reached } from "./worker.ts";

/**
 * The published 0.9.1 edge against this code's core (the design's T19, its edge part), as a
 * deployment whose cores moved first runs until its edge deploys: every call it makes is answered at
 * revision 1, which its own strict schemas hold every answer to, and its agents get 0.9.1's meaning
 * with the incident fixed.
 */

afterEach(async () => {
	await closeMcp();
});

/** The one workspace the token gate opens. */
const SPACE = "default";

/** 0.9.1's edge with budgets short enough for a test to see a wait or a held check run out. */
const SHORT = budgetsFor("free", { waitMs: 1500, keepAliveMs: 300, holdMs: 1000 });

/** 0.9.1's edge with `SHORT`, a request sent to it as a client sends it. */
const edgeOf = (reached?: Reached): Edge => {
	const edge = edge091(SHORT, reached);

	return async (request) => edge.fetch(request, env, createExecutionContext());
};

const old = edgeOf();

/** An answer of 0.9.1's edge: its status, and its body as JSON. */
const sent = async (edge: Edge, path: string, token: string, body?: JsonObject) => {
	const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

	const response = await edge(
		new Request(
			`${BASE}${path}`,
			body === undefined
				? { method: "GET", headers }
				: { method: "POST", headers, body: JSON.stringify(body) },
		),
	);

	const text = await response.text();

	return {
		status: response.status,
		body: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text),
	};
};

/** What 0.9.1's edge answered at 200, held to 0.9.1's own schema. */
const okAs = async <A>(
	answer: Promise<{ readonly status: number; readonly body: Schema.Json }>,
	schema: Schema.Codec<A, unknown>,
) => {
	const { status, body } = await answer;

	expect(status, JSON.stringify(body)).toBe(200);

	return Schema.decodeUnknownSync(schema)(body, { onExcessProperty: "error" });
};

const claim = (agents: string, board: string, name: string) =>
	okAs(sent(old, "/claim", agents, { board, name }), Claimed091);

const posting = (agents: string, body: JsonObject) =>
	okAs(sent(old, "/post", agents, body), Posted091);

const reading = (token: string, body: JsonObject) => okAs(sent(old, "/read", token, body), Page091);

const waiting = (agents: string, body: JsonObject) =>
	okAs(sent(old, "/wait", agents, body), Page091);

/** The seqs owed to `name` on `board`, read inside the board. */
const owedOn = (board: string, name: string) =>
	Effect.runPromise(owedSeqs(boardIn(SPACE, board), name));

/** A tool's answer through 0.9.1's edge, held: its text, failing on a refusal. */
const tool = async (name: string, args: JsonObject) => {
	const answer = await callTool(name, args, { edge: old });

	expect(answer.result?.["isError"], textOf(answer.result)).not.toBe(true);

	return textOf(answer.result);
};

/** The task a declaring call answered with. */
const taskIdOf = (result: JsonObject | undefined): string => {
	const taskId = result?.["taskId"];

	if (!Predicate.isString(taskId)) {
		throw new Error(`No task in: ${JSON.stringify(result)}`);
	}

	return taskId;
};

/** An answer as JSON, but for its incident's number, which each incident is given afresh. */
const numbered = (answer: { readonly status: number; readonly body: Schema.Json }) =>
	JSON.stringify(answer).replace(/Incident [0-9a-f-]+/u, "Incident N");

describe("the published 0.9.1 edge, against this code's core", () => {
	it("serves every operation over HTTP and MCP, each answer passing its own strict schemas", async () => {
		const board = freshBoard();
		const implementer = (await claim(TOKENS.ada.agents, board, "implementer")).token;
		const alchemy = (await claim(TOKENS.bo.agents, board, "alchemy")).token;

		const x = await posting(TOKENS.ada.agents, {
			as: implementer,
			text: "X",
			labels: { state: "open" },
		});

		await posting(TOKENS.bo.agents, {
			as: alchemy,
			thread: x.thread,
			text: "on X",
			to: ["implementer"],
		});
		await reading(TOKENS.ada.inbox, { board, after: 0 });
		await reading(TOKENS.ada.agents, { for: implementer });
		await waiting(TOKENS.bo.agents, { board, everything: true, after: 0 });
		await okAs(
			sent(old, "/release", TOKENS.ada.agents, { as: implementer, thread: x.thread, text: "done" }),
			Released091,
		);
		expect((await sent(old, "/boards", TOKENS.ada.inbox)).status).toBe(200);
		expect((await sent(old, `/boards/${board}/entries?after=0`, TOKENS.ada.inbox)).status).toBe(
			200,
		);

		// Its tools, as 0.9.1 lists them, each answered in 0.9.1's words.
		const listed = await rpc("tools/list", {}, { edge: old });
		expect(listed.status).toBe(200);
		const claimed = await tool("claim", { board, name: "reviewer" });
		const reviewer = /`([^`]+\.[^`]+)`/u.exec(claimed)?.[1] ?? "";
		expect(reviewer).not.toBe("");
		await tool("post_message", { as: reviewer, thread: x.thread, text: "looking" });
		await tool("read_messages", { board, thread: x.thread });
		await tool("read_messages", { for: reviewer });
		await tool("wait_for_messages", { as: reviewer });
		await tool("release", { as: reviewer });

		// Nothing of revision 2 reaches its agents.
		for (const text of [claimed]) {
			expect(text).not.toMatch(/receipt|ack:|owed/u);
		}
	});

	it("drops an r1 wait's `after` for a name, keeps it as an `everything` wait's board cursor, and drops a reply's `to`", async () => {
		const board = freshBoard();
		const implementer = (await claim(TOKENS.ada.agents, board, "implementer")).token;
		const atmos = (await claim(TOKENS.ada.agents, board, "atmos")).token;
		const alchemy = (await claim(TOKENS.bo.agents, board, "alchemy")).token;
		await claim(TOKENS.bo.agents, board, "reviewer");

		// The incident through 0.9.1's edge: a filtered read's head, passed as `after`, skips nothing.
		const x = await posting(TOKENS.ada.agents, { as: implementer, text: "X" });
		const y = await posting(TOKENS.ada.agents, { as: atmos, text: "Y", to: ["implementer"] });
		expect(
			(await waiting(TOKENS.ada.agents, { as: implementer })).entries.map(({ seq }) => seq),
		).toEqual([y.seq]);

		const z = await posting(TOKENS.bo.agents, {
			as: alchemy,
			thread: x.thread,
			text: "z",
			to: ["reviewer"],
		});

		const read = await reading(TOKENS.ada.inbox, { board, thread: y.thread });
		const answer = await waiting(TOKENS.ada.agents, { as: implementer, after: read.head });
		expect(answer.entries.map(({ seq }) => seq)).toEqual([z.seq]);

		// The reply's `to` was passed over: it reaches the thread's audience, not reviewer.
		expect(await owedOn(board, "reviewer")).toEqual([]);

		// An `everything` wait's `after` stays its board cursor, and it answers the board alone.
		const everything = await waiting(TOKENS.ada.agents, {
			as: implementer,
			everything: true,
			after: y.seq,
		});

		expect(everything.entries.map(({ seq }) => seq)).toEqual(expect.arrayContaining([z.seq]));
		expect(everything.entries.every(({ seq }) => seq > y.seq)).toBe(true);
	});

	it("acknowledges what an r1 call was handed on its next call", async () => {
		const board = freshBoard();
		const implementer = (await claim(TOKENS.ada.agents, board, "implementer")).token;
		const alchemy = (await claim(TOKENS.bo.agents, board, "alchemy")).token;
		const first = await posting(TOKENS.bo.agents, { as: alchemy, text: "a", to: ["implementer"] });
		await waiting(TOKENS.ada.agents, { as: implementer });
		expect(await owedOn(board, "implementer")).toEqual([first.seq]);

		const second = await posting(TOKENS.bo.agents, { as: alchemy, text: "b", to: ["implementer"] });
		const next = await reading(TOKENS.ada.agents, { for: implementer });
		expect(next.entries.map(({ seq }) => seq)).toEqual([second.seq]);
		expect(await owedOn(board, "implementer")).toEqual([second.seq]);
	});

	it("never answers an r1 tasks client's wait as replaced, which it would render as nothing new", async () => {
		const board = freshBoard();
		const implementer = (await claim(TOKENS.ada.agents, board, "implementer")).token;
		const alchemy = (await claim(TOKENS.bo.agents, board, "alchemy")).token;

		const created = await callTool(
			"wait_for_messages",
			{ as: implementer },
			{ declare: [TASKS], edge: old },
		);

		const first = taskIdOf(created.result);

		// The agent posts with its wait open, and waits again.
		await posting(TOKENS.ada.agents, { as: implementer, text: "a question" });
		await callTool("wait_for_messages", { as: implementer }, { declare: [TASKS], edge: old });

		const still = await rpc("tasks/get", { taskId: first }, { declare: [TASKS], edge: old });
		expect(still.result).toMatchObject({ status: "working" });

		const p = await posting(TOKENS.bo.agents, {
			as: alchemy,
			text: "an answer",
			to: ["implementer"],
		});

		const done = await rpc("tasks/get", { taskId: first }, { declare: [TASKS], edge: old });
		expect(done.result).toMatchObject({ status: "completed" });
		const text = textOf(done.result?.["result"]);
		expect(text).toContain("an answer");
		expect(text).not.toContain("Nothing new yet");
		expect(p.seq).toBeGreaterThan(0);
	});

	it("answers a call whose store never answered as it answers one its own core's store never answered", async () => {
		const input = { board: freshBoard(), name: "implementer" };
		const ours = await sent(edgeOf("UNANSWERED_CORE"), "/claim", TOKENS.ada.agents, input);
		const theirs = await sent(edgeOf("UNANSWERED_CORE_091"), "/claim", TOKENS.ada.agents, input);
		expect(numbered(ours)).toBe(numbered(theirs));
		expect(ours.status).toBe(500);
	});

	it("reads a page with what the board knew of a lapse beside it, and tells of the lapse as before", async () => {
		const board = freshBoard();
		await claim(TOKENS.ada.agents, board, "quiet");
		const alchemy = (await claim(TOKENS.bo.agents, board, "alchemy")).token;
		await posting(TOKENS.bo.agents, { as: alchemy, text: "For you", to: ["quiet"] });
		await runInDurableObject(exports.Board.getByName(boardName(SPACE, board)), (_board, state) => {
			state.storage.sql.exec(
				"UPDATE names SET heard_at = heard_at - ? WHERE name = 'quiet'",
				NAME_LEASE_MS,
			);
		});

		const page = await reading(TOKENS.ada.agents, { board, after: 0 });
		expect(page.entries.at(-1)).toMatchObject({ kind: "lapsed", holder: "quiet" });
		expect(await tool("read_messages", { board, after: 0 })).toContain(
			"The name quiet lapsed, as its agent went quiet, and its threads are free to claim.",
		);
		await waiting(TOKENS.bo.agents, { board, everything: true, after: 0 });
	});
});
