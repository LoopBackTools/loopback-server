import type { Ask } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/index.ts";
import { CORE_BEHIND } from "../../src/edge/revision.ts";
import { rpcOf, TEST_BUDGETS } from "./deployment.ts";
import {
	api,
	connect,
	deploy,
	type Edge,
	fetchEdge,
	jwtDeployment,
	opened,
	ORIGIN,
	reply,
	TOKENS,
} from "./helpers.ts";

/**
 * An agent's asks as MCP tasks, through the test Worker's real `/mcp`. Each request is sent as a
 * 2026-07-28 client sends it, with its envelope, so a test says whether it declares the Tasks
 * extension: an interactive client may, and one running unattended may not.
 */

const PROTOCOL = "2026-07-28";
const TASKS = "io.modelcontextprotocol/tasks";

/** The tools that answer with a task when the request declares the extension. */
const TASK_TOOLS = new Set(["ask_question", "request_review", "send_briefing"]);

type Result = Record<string, unknown>;

/** A JSON-RPC answer, and every message the response streamed before it. */
interface Answer {
	readonly result?: Result;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
	readonly streamed: readonly Result[];
}

/** One MCP request to `/mcp`, declaring the Tasks extension unless told not to. */
const rpc = async (
	method: string,
	params: Record<string, unknown>,
	options: {
		readonly declare?: boolean;
		readonly token?: string;
		readonly edge?: Edge;
		readonly progressToken?: number;
	} = {},
): Promise<Answer> => {
	const named = typeof params["taskId"] === "string" ? params["taskId"] : params["name"];
	const response = await fetchEdge(
		`${ORIGIN}/mcp`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${options.token ?? TOKENS.owner}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": PROTOCOL,
				"Mcp-Method": method,
				...(typeof named === "string" ? { "Mcp-Name": named } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": PROTOCOL,
						"io.modelcontextprotocol/clientInfo": { name: "tasks-test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities":
							options.declare === false ? {} : { extensions: { [TASKS]: {} } },
						...(options.progressToken === undefined
							? {}
							: { progressToken: options.progressToken }),
					},
				},
			}),
		},
		options.edge,
	);
	const text = await response.text();
	const messages = text.startsWith("{")
		? [JSON.parse(text) as Result]
		: text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => JSON.parse(line.slice(5).trim()) as Result);
	const answer = messages.find((message) => message["id"] === 1);
	if (answer === undefined)
		throw new Error(`No answer to ${method}: HTTP ${response.status} ${text}`);
	return { ...(answer as Omit<Answer, "streamed">), streamed: messages };
};

/** A tool call, declaring the Tasks extension unless told not to. */
const callTool = (
	name: string,
	args: Record<string, unknown>,
	options: Parameters<typeof rpc>[2] = {},
) => rpc("tools/call", { name, arguments: args }, options);

/** What a result says, without the `_meta` the SDK adds to every 2026-07-28 answer. */
const withoutMeta = (result: Result | undefined): Result => {
	const { _meta: _ignored, ...rest } = result ?? {};
	return rest;
};

/** The text a tool's result carries, its blocks joined. */
const textIn = (result: unknown): string => {
	const content = (result as { readonly content?: readonly { readonly text?: string }[] })?.content;
	return (content ?? []).map((block) => block.text ?? "").join("\n");
};

/** The task a declaring call answered with, and the ask behind it. */
const taskOf = (answer: Answer) => {
	expect(answer.error).toBeUndefined();
	expect(answer.result).toMatchObject({ resultType: "task", status: "working" });
	const taskId = String(answer.result?.["taskId"]);
	const askId = taskId.split(":")[1] ?? "";
	return { taskId, askId };
};

describe("a declaring client", () => {
	it("gets a task, which completes with the person's reply", async () => {
		const created = await callTool("ask_question", {
			question: "Follow me as a task?",
			project: "edge-test",
		});
		const { taskId, askId } = taskOf(created);
		// The operation, then the core's task: the ask and the agent's turn on it, 0 for opening it.
		expect(taskId).toMatch(/^ask_question:[^:]+:0$/);
		expect(created.result).toMatchObject({
			createdAt: expect.any(String),
			lastUpdatedAt: created.result?.["createdAt"],
		});

		const working = await rpc("tasks/get", { taskId });
		expect(working.error).toBeUndefined();
		expect(working.result).toMatchObject({
			resultType: "complete",
			taskId,
			status: "working",
			statusMessage: expect.any(String),
			pollIntervalMs: expect.any(Number),
		});

		expect((await reply(askId, { outcome: "answered", selected: [], text: "yes" })).status).toBe(
			200,
		);
		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ resultType: "complete", taskId, status: "completed" });
		const result = done.result?.["result"];
		expect(result).toMatchObject({ resultType: "complete" });
		expect(JSON.parse(textIn(result))).toEqual({
			askId,
			reply: { outcome: "answered", selected: [], text: "yes" },
			message: "The person answered. They wrote: yes",
		});
	});

	it("completes with exactly what the blocking call answers for the same reply", async () => {
		const input = { question: "The same either way?", project: "edge-test" };
		const { taskId, askId } = taskOf(await callTool("ask_question", input));
		await reply(askId, { outcome: "answered", selected: [], text: "yes" });

		// A client without tasks, calling with the same arguments, rejoins the ask and takes the reply.
		const blocking = await callTool("ask_question", input, { declare: false });
		expect(blocking.result).toMatchObject({ resultType: "complete" });
		expect(blocking.result).not.toHaveProperty("taskId");
		expect(JSON.parse(textIn(blocking.result))).toMatchObject({ askId });

		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(done.result?.["result"]).toEqual(withoutMeta(blocking.result));
	});

	it("is answered inline when the space refuses the ask, as a client without tasks is", async () => {
		const args = {
			title: "A missing image",
			content: [{ type: "image", uploadId: "nope" }],
			project: "edge-test",
		};
		const declared = await callTool("request_review", args);
		const plain = await callTool("request_review", args, { declare: false });
		expect(declared.result).toMatchObject({ resultType: "complete", isError: true });
		expect(declared.result).not.toHaveProperty("taskId");
		expect(JSON.parse(textIn(declared.result))).toMatchObject({ code: "content.invalid" });
		expect(withoutMeta(declared.result)).toEqual(withoutMeta(plain.result));
	});

	it("cancels a task and leaves its ask open for the person", async () => {
		const { taskId, askId } = taskOf(
			await callTool("send_briefing", {
				title: "Stop following me",
				sections: [{ points: [{ title: "One point", detail: "Its detail." }] }],
				project: "edge-test",
			}),
		);
		expect(taskId).toMatch(/^send_briefing:[^:]+:0$/);
		const cancelled = await rpc("tasks/cancel", { taskId });
		expect(cancelled.error).toBeUndefined();
		expect(withoutMeta(cancelled.result)).toEqual({ resultType: "complete" });
		expect((await rpc("tasks/get", { taskId })).result).toMatchObject({
			taskId,
			status: "cancelled",
		});
		const read = await api(`/asks/${askId}`);
		expect(read.status).toBe(200);
		expect(((await read.json()) as Ask).status).toBe("awaiting_human");
	});

	it("acknowledges an update to its own task, and only to one it holds", async () => {
		const { taskId } = taskOf(
			await callTool("request_review", {
				title: "Acknowledge me",
				content: [{ type: "markdown", text: "Some work." }],
				project: "edge-test",
			}),
		);
		expect(taskId).toMatch(/^request_review:[^:]+:0$/);
		const updated = await rpc("tasks/update", { taskId, inputResponses: {} });
		expect(withoutMeta(updated.result)).toEqual({ resultType: "complete" });
		const unknown = await rpc("tasks/update", {
			taskId: "request_review:no-such-ask:0",
			inputResponses: {},
		});
		expect(unknown.error).toMatchObject({ code: -32602, message: "Task not found" });
	});

	it("is told a task of another space is not found, as a task that never was", async () => {
		const { edge, token } = await jwtDeployment();
		const acme = await token({ workspace: "acme" });
		const globex = await token({ workspace: "globex" });
		const { taskId } = taskOf(
			await callTool(
				"ask_question",
				{ question: "Only acme's task?", project: "edge-test" },
				{ edge, token: acme },
			),
		);
		expect((await rpc("tasks/get", { taskId }, { edge, token: acme })).result).toMatchObject({
			status: "working",
		});
		const never = await rpc("tasks/get", { taskId: "ask_question:never:0" }, { edge, token: acme });
		expect(never.error).toEqual({ code: -32602, message: "Task not found" });
		for (const [method, params] of [
			["tasks/get", { taskId }],
			["tasks/cancel", { taskId }],
			["tasks/update", { taskId, inputResponses: {} }],
		] as const) {
			const refused = await rpc(method, params, { edge, token: globex });
			expect(refused.error, method).toEqual(never.error);
		}
		// Another space's cancel did nothing to the task.
		expect((await rpc("tasks/get", { taskId }, { edge, token: acme })).result).toMatchObject({
			status: "working",
		});
	});

	it("is told what a core being updated means, not handed a task or the SDK's words", async () => {
		const edge = deploy({ cores: (bound) => ({ of: () => rpcOf(bound.OLD_CORE) }) });
		const asked = await callTool(
			"ask_question",
			{ question: "Behind, as a task?", project: "edge-test" },
			{ edge },
		);
		expect(asked.result).not.toHaveProperty("taskId");
		expect(asked.result).toMatchObject({ resultType: "complete", isError: true });
		expect(textIn(asked.result)).toBe(CORE_BEHIND);
		const polled = await rpc("tasks/get", { taskId: "ask_question:any:0" }, { edge });
		expect(polled.error?.message).toBe(CORE_BEHIND);
	}, 30_000);

	it("is told an incident to quote, not Loopback's internals, when the core breaks", async () => {
		const edge = deploy({
			cores: (bound) => ({
				of: () =>
					new Proxy(rpcOf(bound.CORE), {
						get(target, name) {
							if (name === "askQuestion" || name === "followTask" || name === "cancelTask") {
								return async () => {
									throw new Error("SQLITE_FULL: secret internals");
								};
							}
							const value: unknown = Reflect.get(target, name);
							return typeof value === "function"
								? (...args: unknown[]) => Reflect.apply(value, target, args)
								: value;
						},
					}),
			}),
		});
		const incident = /^Something went wrong in Loopback\. Incident \S+\.$/;
		const asked = await callTool(
			"ask_question",
			{ question: "Break, as a task?", project: "edge-test" },
			{ edge },
		);
		expect(asked.result).not.toHaveProperty("taskId");
		expect(asked.result).toMatchObject({ isError: true });
		expect(textIn(asked.result)).toMatch(incident);
		for (const method of ["tasks/get", "tasks/cancel"]) {
			const answer = await rpc(method, { taskId: "ask_question:any:0" }, { edge });
			expect(answer.error?.message, method).toMatch(incident);
			expect(JSON.stringify(answer), method).not.toContain("SQLITE_FULL");
		}
	});
});

describe("a client without tasks", () => {
	it("blocks for the reply as before, with progress, and is never handed a task", async () => {
		const edge = deploy({
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, keepAliveMs: 200 }),
		});
		const question = "Block me, as before?";
		const call = callTool(
			"ask_question",
			{ question, project: "edge-test" },
			{ declare: false, edge, progressToken: 7 },
		);
		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.question === question,
		);
		await new Promise((resolve) => setTimeout(resolve, 500));
		await reply(ask.id, { outcome: "answered", selected: [], text: "Still blocking" });
		const answer = await call;
		expect(answer.result).toMatchObject({ resultType: "complete" });
		expect(answer.result).not.toHaveProperty("taskId");
		expect(answer.result).not.toHaveProperty("isError");
		expect(JSON.parse(textIn(answer.result))).toEqual({
			askId: ask.id,
			reply: { outcome: "answered", selected: [], text: "Still blocking" },
			message: "The person answered. They wrote: Still blocking",
		});
		const progress = answer.streamed.filter(
			(message) => message["method"] === "notifications/progress",
		);
		expect(progress.length).toBeGreaterThan(1);
		expect(progress[0]).toMatchObject({ params: { progressToken: 7 } });
		// And no tasks/* method is open to it.
		const refused = await rpc(
			"tasks/get",
			{ taskId: `ask_question:${ask.id}:0` },
			{ declare: false },
		);
		expect(refused.error).toMatchObject({ code: -32021 });
	});
});

describe("the task tools", () => {
	it("publish no output schema, and every other tool keeps its own", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		await client.close();
		expect(tools).toHaveLength(7);
		for (const tool of tools) {
			expect(tool.outputSchema === undefined, tool.name).toBe(TASK_TOOLS.has(tool.name));
		}
		expect(
			tools
				.filter((tool) => tool.outputSchema !== undefined)
				.map((tool) => tool.name)
				.toSorted(),
		).toEqual(["answer_briefing", "answer_follow_up", "create_image_upload", "open_inbox"]);
	});

	it("are advertised with the Tasks extension", async () => {
		const discovered = await rpc("server/discover", {}, { declare: false });
		expect(discovered.result).toMatchObject({ capabilities: { extensions: { [TASKS]: {} } } });
	});
});
