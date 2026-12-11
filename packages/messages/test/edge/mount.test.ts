import { budgetsFor, rpcOf } from "@loopbacktools/server/edge";
import { coreCalls } from "@loopbacktools/server/rpc";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagesCore } from "../../src/core/index.ts";
import { MESSAGES_TOOLS } from "../../src/edge/index.ts";
import {
	callTool,
	closeMcp,
	connect,
	edgeWith,
	MCP_URL,
	openStream,
	pause,
	refusedIn,
	rpc,
	TASKS,
	textOf,
} from "./mcp-calls.ts";
import type { Edge, JsonObject } from "./mcp-calls.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import { BASE, closeAll, freshBoard, holderToken, posted, TOKENS } from "./requests.ts";

/**
 * Messages as a mount of the edge's (`messagesMount`): its tools on the edge's one /mcp, after the
 * inbox's, and no endpoint of its own; a held wait a 2025-era client cancels, and a wait task a
 * client cancels with `tasks/cancel`, each ending on the board.
 */

afterEach(async () => {
	closeAll();
	await closeMcp();
});

/** The names of the tools an edge lists to Ada's agents, in its order. */
const listedOn = async (edge?: Edge) => {
	const client = await connect(edge === undefined ? {} : { edge });

	return (await client.listTools()).tools.map(({ name }) => name);
};

/** Where the skills an edge lists to Ada's agents are, in its order: by name. */
const skillsOn = async (edge?: Edge) => {
	const answer = await rpc("skills/list", {}, edge === undefined ? {} : { edge });
	expect(answer.error).toBeUndefined();
	const skills = answer.result?.["skills"];

	return Array.isArray(skills)
		? skills.map((skill) => (Predicate.isObject(skill) ? skill["uri"] : undefined))
		: [];
};

/** The task a declaring call answered with. */
const taskIdOf = (result: JsonObject | undefined): string => {
	const taskId = result?.["taskId"];

	if (!Predicate.isString(taskId)) {
		throw new Error(`No task in: ${JSON.stringify(result)}`);
	}

	return taskId;
};

/**
 * A stand-in shaped like a 0.10.0 Messages core's binding: it speaks revision 2 of Messages' contract,
 * and answers every other call bare, or throws, as `answer` says.
 */
const olderCore = (answer: () => Promise<object>): MessagesCoreRpc =>
	// SAFETY: a stand-in answering every name, as a binding's stub does, which the adapter reads as one.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a stub answers any name, which no typed object literal can name one by one
	new Proxy(
		{},
		{
			// No `then`, as a stub has none, so the mount's async `core` hands it back as itself.
			get: (_target, method) =>
				method === "then" ? undefined : async () => (method === "revision" ? 2 : answer()),
		},
	) as unknown as MessagesCoreRpc;

/** An edge whose mount reaches `olderCore(answer)`. */
const olderEdge = (answer: () => Promise<object>) =>
	edgeWith(budgetsFor("free"), { core: () => olderCore(answer) });

/** An error as it comes back over RPC: of a name, with its message, marked `remote`. */
const remote = (name: string, message: string) =>
	Object.assign(new Error(message), { name, remote: true });

/** Ada's agents' list of the workspace's boards, through `edge`: its status and its body. */
const boardsThrough = async (edge: Edge) => {
	const answer = await edge(
		new Request(`${BASE}/boards`, { headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } }),
	);

	return { status: answer.status, body: await answer.json() };
};

describe("Messages, mounted on the edge", () => {
	it("lists its five tools on the edge's /mcp, after the inbox's", async () => {
		const inbox = await listedOn(edgeWith(budgetsFor("free"), { mounted: false }));
		const listed = await listedOn();

		expect(inbox.length).toBeGreaterThan(0);
		expect(inbox.filter((name) => MESSAGES_TOOLS.includes(name))).toEqual([]);
		expect(listed).toEqual([...inbox, ...MESSAGES_TOOLS]);
	});

	it("names in MESSAGES_TOOLS the tools it lists", async () => {
		const listed = await listedOn();

		expect(listed.slice(-MESSAGES_TOOLS.length)).toEqual([...MESSAGES_TOOLS]);
		expect(MESSAGES_TOOLS).toEqual([
			"claim",
			"post_message",
			"read_messages",
			"release",
			"wait_for_messages",
		]);
	});

	it("serves its skill, messages, beside the inbox's handoff and release", async () => {
		expect(await skillsOn(edgeWith(budgetsFor("free"), { mounted: false }))).toEqual([
			"skill://handoff/SKILL.md",
			"skill://release/SKILL.md",
		]);
		expect(await skillsOn()).toEqual([
			"skill://handoff/SKILL.md",
			"skill://messages/SKILL.md",
			"skill://release/SKILL.md",
		]);
	});

	it("has no MCP endpoint of its own: /messages/mcp is a path it has no route for", async () => {
		const initialize = {
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "messages-test", version: "1.0.0" },
			},
		};

		const own = await exports.default.fetch(
			new Request("https://messages.test/messages/mcp", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${TOKENS.ada.agents}`,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify(initialize),
			}),
		);

		expect(own.status).toBe(404);
		expect(await own.json()).toEqual({ code: "not_found", message: "No such route." });

		// The edge's own /mcp is where its tools are.
		expect(new URL(MCP_URL).pathname).toBe("/mcp");
	});

	it("cancels a wait task on tasks/cancel: a check held on it ends, and every check after answers cancelled", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		const holding = edgeWith(budgetsFor("free", { holdMs: 20_000 }));

		const taskId = taskIdOf(
			(await callTool("wait_for_messages", { as: reviewer }, { declare: [TASKS], edge: holding }))
				.result,
		);

		// A check held on the task, while nothing has come.
		const checking = await openStream("tasks/get", { taskId }, { declare: [TASKS], edge: holding });

		await pause(300);
		const began = Date.now();
		const cancelled = await rpc("tasks/cancel", { taskId }, { declare: [TASKS], edge: holding });

		expect(cancelled.error).toBeUndefined();
		expect(cancelled.result).toMatchObject({ resultType: "complete" });

		// The held check hears it at once, and answers the task cancelled.
		await checking.until((messages) => messages.some((message) => message["id"] === 1), 5000);
		expect(Date.now() - began).toBeLessThan(5000);

		const answered = checking.messages.find((message) => message["id"] === 1);
		expect(answered?.["result"]).toMatchObject({ taskId, status: "cancelled" });

		// What it waited for comes after: the task stays cancelled, with no result, and the name's
		// next wait has it.
		const { seq } = await posted(TOKENS.bo.agents, {
			as: author,
			text: "After the cancel",
			to: ["reviewer"],
		});

		const after = await rpc("tasks/get", { taskId }, { declare: [TASKS], edge: holding });
		expect(after.result).toMatchObject({ taskId, status: "cancelled" });
		expect(after.result).not.toHaveProperty("result");

		const next = await callTool("wait_for_messages", { as: reviewer }, { edge: holding });
		expect(textOf(next.result)).toContain(`Entry ${seq}:`);

		// Cancelled again, it stays cancelled; a task no one started is one that isn't there.
		const again = await rpc("tasks/cancel", { taskId }, { declare: [TASKS], edge: holding });
		expect(again.result).toMatchObject({ resultType: "complete" });

		const unknown = await rpc(
			"tasks/cancel",
			{ taskId: `${board}.${"A".repeat(43)}` },
			{ declare: [TASKS], edge: holding },
		);

		expect(unknown.error).toMatchObject({ message: "Task not found" });
	});

	it("leaves a completed wait task completed on tasks/cancel", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
		const author = await holderToken(TOKENS.bo.agents, board, "author");
		const edge = edgeWith(budgetsFor("free", { holdMs: 1000 }));

		const taskId = taskIdOf(
			(await callTool("wait_for_messages", { as: reviewer }, { declare: [TASKS], edge })).result,
		);

		await posted(TOKENS.bo.agents, { as: author, text: "For you", to: ["reviewer"] });
		const done = await rpc("tasks/get", { taskId }, { declare: [TASKS], edge });
		expect(done.result).toMatchObject({ status: "completed" });

		await rpc("tasks/cancel", { taskId }, { declare: [TASKS], edge });

		expect((await rpc("tasks/get", { taskId }, { declare: [TASKS], edge })).result).toMatchObject({
			status: "completed",
		});
	});

	it("answers server.not_configured for a core with no MESSAGES_KEY, never an incident, and reaches no board", async () => {
		const board = freshBoard();
		const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");

		// The core of a Worker whose key is unset, as a deployment that never set it serves one.
		const keyless = new MessagesCore(createExecutionContext(), { ...env, MESSAGES_KEY: "" });
		const unset = edgeWith(budgetsFor("free", { waitMs: 20_000 }), { core: () => keyless });
		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
				lines.push(JSON.stringify(written));
			}),
		);

		// Over MCP, a call is answered at once with the refusal an agent reads, a wait as well as a
		// write: none waits for a board it can't reach.
		const began = Date.now();
		const hello = { as: reviewer, text: "Hello." };
		const posting = await callTool("post_message", hello, { edge: unset });
		const waiting = await callTool("wait_for_messages", { as: reviewer }, { edge: unset });

		// Over HTTP, the problem the edge answers a deployment that isn't configured with.
		const listing = await unset(
			new Request(`${BASE}/boards`, { headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } }),
		);

		for (const spy of spies) {
			spy.mockRestore();
		}

		expect(Date.now() - began).toBeLessThan(5000);

		for (const answer of [posting, waiting]) {
			expect(answer.status).toBe(200);
			expect(refusedIn(answer.result)).toMatchObject({
				code: "server.not_configured",
				message: expect.stringContaining("MESSAGES_KEY must be set"),
			});
		}

		// At the status the edge answers its own missing settings with.
		expect(listing.status).toBe(500);
		expect(await listing.json()).toEqual({
			code: "server.not_configured",
			message: expect.stringContaining("MESSAGES_KEY must be set"),
		});

		// The mount's adapter pages each as it reads the core's answer, a deployment that can't run the
		// call, and the edge logs none of them again, nor as a request that died.
		expect(
			lines.filter(
				(line) => line.includes("messages.core_failed") && line.includes("NotConfigured"),
			),
		).toHaveLength(3);
		expect(lines.filter((line) => line.includes("edge.not_configured"))).toEqual([]);
		expect(lines.filter((line) => line.includes("edge.request_died"))).toEqual([]);
		expect(lines.filter((line) => line.includes("boundary.call_failed"))).toEqual([]);
	});

	it("reads a 0.10.0 core's bare failures and thrown refusals as this code's own, over HTTP", async () => {
		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...written: Array<unknown>) => {
				lines.push(JSON.stringify(written));
			}),
		);

		const unset = await boardsThrough(
			olderEdge(async () => ({
				status: 500,
				body: { code: "server.not_configured", message: "MESSAGES_KEY must be set." },
			})),
		);

		const behind = await boardsThrough(
			olderEdge(async () => ({
				status: 503,
				body: { code: "CoreBehind", message: "Messages' core is behind." },
			})),
		);

		const unreached = await boardsThrough(
			olderEdge(async () => {
				throw remote("StoreUnreachable", "A store didn't answer. The core logged why.");
			}),
		);

		const died = await boardsThrough(
			olderEdge(async () => {
				throw remote("CallDied", "A call to the core died. The core logged why.");
			}),
		);

		for (const spy of spies) {
			spy.mockRestore();
		}

		// A setting it lacks, answered as the edge answers its own, and paged once, an error.
		expect(unset).toEqual({
			status: 500,
			body: { code: "server.not_configured", message: "MESSAGES_KEY must be set." },
		});
		// A core behind the edge, which ran nothing: tried again, as `RetryLater`, and paged by nobody.
		expect(behind).toMatchObject({ status: 503, body: { code: "core.retry_later" } });
		// A store that didn't answer, and a defect: an incident to quote, each paged once.
		expect([unreached.status, died.status]).toEqual([500, 500]);
		expect([unreached.body, died.body]).toEqual([
			expect.objectContaining({ code: "server.defect" }),
			expect.objectContaining({ code: "server.defect" }),
		]);

		const paged = lines.filter((line) => line.includes("messages.core_failed"));
		expect(paged).toHaveLength(3);
		expect(paged[0]).toContain('"error.type":"NotConfigured"');
		expect(paged[1]).toContain('"error.type":"StoreUnreachable"');
		expect(paged[2]).toContain('"error.type":"CallDied"');
		expect(lines.filter((line) => line.includes("CoreBehind"))).toEqual([]);
	});
});

describe("a workspace's readiness as a host builds it, with Messages", () => {
	/** Who reads the hooked cores: a host's control plane, quiet here, as no test pages. */
	const control = {
		service: { name: "hosted-control" },
		event: "control.core_failed",
		quiet: true,
	} as const;

	it("readies the workspace's Messages inside the inbox core's ready, and answers Messages' failure as its own", async () => {
		// Over the real Messages core, the workspace's readiness answers once both are ready.
		await expect(
			coreCalls(rpcOf(env.HOOKED_CORE), control).ready(`space-${crypto.randomUUID()}`),
		).resolves.toBeUndefined();

		// Over one whose deployment set no key, the inbox core's ready answers Messages' NotConfigured,
		// saying what the key must be, as a value its caller reads.
		await expect(
			coreCalls(rpcOf(env.KEYLESS_HOOKED_CORE), control).ready(`space-${crypto.randomUUID()}`),
		).rejects.toMatchObject({
			call: "ready",
			error: {
				code: "NotConfigured",
				message: expect.stringContaining("MESSAGES_KEY must be set"),
			},
		});
	});
});
