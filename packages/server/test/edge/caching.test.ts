import { describe, expect, it } from "vitest";
import snapshot from "../../../contract/test/tools.r6.json" with { type: "json" };
import { HIDDEN_OPERATIONS } from "../../src/edge/index.ts";
import type { Refusal } from "../../src/edge/index.ts";
import instructions from "./instructions.r6.txt?raw";
import { callTool, connect, deploy, fetchEdge, opened, ORIGIN, reply, TOKENS } from "./helpers.ts";
import type { Edge } from "./helpers.ts";

/**
 * What an agent's prompt cache holds steady, through the test Worker's real `/mcp`. A client keeps
 * the tool list it fetched when its session started, and every tool definition sits in the cached
 * prefix of its prompt, so the list must be the same for every caller, every plan and every moment,
 * and as small as it can be. A tool's result is appended to the conversation, so it is short text,
 * never the same reply twice over as JSON. See docs/agent-tools.md, "What the agent sees".
 *
 * `packages/contract/test/tools.r6.json` is the listing as reviewed, and `instructions.r6.txt` beside
 * this file the server's instructions: a change to either changes its file, in the same commit.
 */

/**
 * The most the tools an agent reads may weigh in the serialised `tools/list`, in bytes. The plugin's
 * own tools are listed too, but Claude keeps them from the model (`HIDDEN_OPERATIONS`), so no
 * conversation holds them, and nothing here counts them. The rest weigh 31,150 bytes, which leaves
 * 350, a sentence: `submit_feedback`, whose description and fields are Cloudflare's word for word,
 * weighs 2,715 of them, and the two the plugin's mod calls, `ask_permission` and `review_plan`, 3,186.
 * Every tool that isn't read-only says so, `"readOnlyHint":false`, 21 bytes each. Raising it is a
 * reviewed change.
 */
const TOOLS_BUDGET_BYTES = 31_500;

/**
 * The most the whole `tools/list` may weigh, in bytes, the plugin's hidden tools and all, as a client
 * that doesn't honour the hiding shows its model every one. It weighs 32,266, with every tool's
 * annotations, which leaves 234. Raising it is a reviewed change.
 */
const LIST_BUDGET_BYTES = 32_500;

/** A caller the deployment refused everything, as one past a hard limit is. */
const REFUSED_ALL: Refusal = { status: 402, code: "plan.subscribe", message: "Subscribe." };

/** A caller the deployment refused new asks only, as one past a weekly limit is. */
const REFUSED_NEW_ASKS: Refusal = { ...REFUSED_ALL, kind: "new asks" };

const refusing = (refusal: Refusal) => deploy({ admit: () => async () => refusal });

/**
 * The answer to `tools/list`, exactly as the edge sends it: the JSON text of its message, from the
 * stream the request is answered on.
 */
const listed = async (edge?: Edge): Promise<string> => {
	const response = await fetchEdge(
		`${ORIGIN}/mcp`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKENS.owner.agents}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/list",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientInfo": { name: "caching-test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": {
							extensions: { "io.modelcontextprotocol/tasks": {} },
						},
					},
				},
			}),
		},
		edge,
	);

	expect(response.status).toBe(200);
	const body = await response.text();

	const answers = (body.startsWith("{") ? [body] : body.split("\n"))
		.map((line) => line.replace(/^data:\s*/, ""))
		.filter((line) => line.startsWith('{"') && line.includes('"id":1'));

	expect(answers).toHaveLength(1);

	return answers[0] ?? "";
};

/** The tools in an answer to `tools/list`. */
const toolsIn = (answer: string): Array<{ readonly name: string }> => {
	const toolList: { readonly result: { readonly tools: Array<{ readonly name: string }> } } =
		JSON.parse(answer);

	return toolList.result.tools;
};

describe("the tool list", () => {
	it("is the same, byte for byte, for a caller let in, one refused all, and one refused new asks", async () => {
		const admitted = await listed();
		expect(toolsIn(admitted).length).toBeGreaterThan(0);
		expect(await listed(refusing(REFUSED_ALL))).toBe(admitted);
		expect(await listed(refusing(REFUSED_NEW_ASKS))).toBe(admitted);
	});

	it("is the reviewed snapshot", async () => {
		expect(toolsIn(await listed())).toEqual(snapshot.tools);
	});

	it("weighs no more than its budget, the tools an agent reads no more than theirs", async () => {
		const tools = toolsIn(await listed());
		const bytes = (of: typeof tools) => new TextEncoder().encode(JSON.stringify(of)).byteLength;
		const read = tools.filter((tool) => !HIDDEN_OPERATIONS.includes(tool.name));
		expect(read).toHaveLength(snapshot.tools.length - HIDDEN_OPERATIONS.length);
		expect(bytes(read)).toBeLessThanOrEqual(TOOLS_BUDGET_BYTES);
		expect(bytes(tools)).toBeLessThanOrEqual(LIST_BUDGET_BYTES);
	});
});

/**
 * The digits of a date, such as 2026-11-18, or of a count, such as 50: what the instructions never
 * hold, since a date or a count is what changes.
 */
const VARIES = /\d{4}-\d{2}-\d{2}|\b\d{2,}\b/;

describe("the server's instructions", () => {
	it("are the reviewed snapshot, instructions.r6.txt, word for word", async () => {
		const client = await connect();
		expect(client.getInstructions()).toBe(instructions);
		await client.close();
	});

	it("hold no date and no count", async () => {
		const client = await connect();
		const served = client.getInstructions() ?? "";
		expect(served).not.toBe("");
		expect(served).not.toMatch(VARIES);
		await client.close();
	});
});

describe("a tool's result for a reply", () => {
	it("is one block of text, not JSON", async () => {
		const question = `Short text for a reply ${crypto.randomUUID()}?`;

		const call = callTool(
			"ask_question",
			{
				questions: [{ question, options: [{ label: "Yes" }, { label: "No" }] }],
				project: "edge-test",
			},
			{ declare: false },
		);

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
		);

		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		});
		const answer = await call;
		expect(answer.error).toBeUndefined();
		// SAFETY: a tool's result holds its content as an array of blocks, each with a type and text.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tool's result is read as this shape: checking it would add a refusal the test doesn't make today
		const content = answer.result?.["content"] as ReadonlyArray<{ type: string; text: string }>;
		expect(content).toHaveLength(1);
		expect(content[0]?.type).toBe("text");
		const text = content[0]?.text ?? "";
		expect(() => {
			const parsed: unknown = JSON.parse(text);

			return parsed;
		}).toThrow();
		expect(text).toBe(`Answered: question "${question}" (${ask.id}).\nQuestion 1: "Yes"`);
		expect(answer.result).not.toHaveProperty("structuredContent");
	});
});
