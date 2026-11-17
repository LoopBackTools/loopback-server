import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { budgetsFor, type Meter } from "../../src/edge/index.ts";
import { CallerGone } from "../../src/edge/wait.ts";
import type { AskNamed, CoreRpc, Wait } from "../../src/rpc.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import { BASE, core, deploy, type Edge, opened, ORIGIN, OWNER, reply, TOKENS } from "./helpers.ts";

/**
 * A deployed edge learns that its client has left only from its request's `signal`: a callback the
 * core makes into a request whose client has gone still answers, so nothing else tells it. These
 * tests call the edge's `fetch` in this isolate, with a request whose signal the test aborts, so the
 * runtime cancels nothing and the core's callbacks into the edge keep answering, as they do
 * deployed. The signal alone decides whether the caller is still there.
 */

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A deployment whose meter keeps each wait the edge hands the core for a question. */
const watching = () => {
	const waits: Wait[] = [];
	const meter: Meter = (wrapped) =>
		new Proxy(wrapped, {
			get: (target, name) =>
				name === "askQuestion"
					? (((caller, input, client, wait, mode) => {
							if (wait !== undefined) waits.push(wait);
							return target.askQuestion(caller, input, client, wait, mode);
						}) satisfies CoreRpc["askQuestion"])
					: Reflect.get(target, name),
		});
	return { edge: deploy({ meter: () => meter }), waits };
};

/** How an agent asks a question through one surface, given the signal its request carries. */
type Surface = (edge: Edge, question: string, signal?: AbortSignal) => Promise<unknown>;

/** Sends `request` to `edge`, and answers with the reply its body carries, once it has all come. */
const send = async (edge: Edge, request: Request, read: (text: string) => unknown) => {
	const ctx = createExecutionContext();
	const response = await edge.fetch(request, env, ctx);
	const text = await response.text();
	await waitOnExecutionContext(ctx);
	return read(text);
};

/** The reply an MCP tool call's streamed answer carries: `null` for none yet. */
const mcpReply = (text: string): unknown => {
	const answer = text
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => JSON.parse(line.slice(5).trim()) as { id?: number; result?: unknown })
		.find((message) => message.id === 1);
	const content = (answer?.result as { content?: { text?: string }[] } | undefined)?.content;
	const said = content?.[0]?.text;
	return said === undefined ? undefined : (JSON.parse(said) as { reply: unknown }).reply;
};

/** An MCP `tools/call` for `ask_question`, in either protocol era, sent with no progress token. */
const overMcp =
	(era: "legacy" | "modern"): Surface =>
	(edge, question, signal) => {
		const modern = era === "modern";
		const headers: Record<string, string> = {
			Authorization: `Bearer ${TOKENS.owner}`,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...(modern
				? {
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "tools/call",
						"Mcp-Name": "ask_question",
					}
				: {}),
		};
		const params = {
			name: "ask_question",
			arguments: { question, project: "edge-test" },
			...(modern
				? {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientInfo": { name: "departure-test", version: "1.0.0" },
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					}
				: {}),
		};
		return send(
			edge,
			new Request(`${ORIGIN}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
				...(signal === undefined ? {} : { signal }),
			}),
			mcpReply,
		);
	};

/** `PUT /api/v1/agent/questions`. */
const overHttp: Surface = (edge, question, signal) =>
	send(
		edge,
		new Request(`${BASE}/agent/questions`, {
			method: "PUT",
			headers: { Authorization: `Bearer ${TOKENS.owner}`, "Content-Type": "application/json" },
			body: JSON.stringify({ question, project: "edge-test" }),
			...(signal === undefined ? {} : { signal }),
		}),
		(text) => (JSON.parse(text) as { reply: unknown }).reply,
	);

describe.each<[string, Surface]>([
	["over HTTP", overHttp],
	["over MCP, 2025 era", overMcp("legacy")],
	["over MCP, 2026-07-28", overMcp("modern")],
])("an agent that leaves mid-wait, %s", (_surface, ask) => {
	it("is seen gone by its wait as soon as its request's signal aborts", async () => {
		const { edge, waits } = watching();
		const question = `Still there? ${crypto.randomUUID()}`;
		const leaving = new AbortController();
		const first = ask(edge, question, leaving.signal);
		const open = await opened(
			(each) => each.kind === "question" && each.prompt.question === question,
		);
		const [wait] = waits;
		if (wait === undefined) throw new Error("The edge handed the core no wait.");
		const named: AskNamed = { askId: open.id, kind: "question" };
		await expect(wait.progress(100)).resolves.toBeUndefined();
		await expect(Promise.resolve().then(() => wait.opened?.(named))).resolves.toBeUndefined();

		leaving.abort();
		await expect(wait.progress(101)).rejects.toBeInstanceOf(CallerGone);
		await expect(Promise.resolve().then(() => wait.opened?.(named))).rejects.toBeInstanceOf(
			CallerGone,
		);
		// The core's next lap finds the caller gone too, and the call ends.
		expect((await first) ?? null).toBeNull();
	});

	it("leaves a reply that lands after it left for its retry, which rejoins the one ask and gets it", async () => {
		// The core asks the caller once a reply lands, and every lap of TEST_BUDGETS.keepAliveMs.
		expect(TEST_BUDGETS.keepAliveMs).toBe(1_000);
		const question = `Gone, then answered? ${crypto.randomUUID()}`;
		const leaving = new AbortController();
		const first = ask(deploy({}), question, leaving.signal);
		const open = await opened(
			(each) => each.kind === "question" && each.prompt.question === question,
		);
		// The client leaves. Nothing breaks the core's callbacks into this request: only the signal says.
		leaving.abort();
		// Inside the lap, so it is the core's check as it hands the reply over that finds the caller gone.
		await pause(100);
		await reply(open.id, { outcome: "answered", selected: [], text: "After you left." });
		// The first call never gets the reply: over HTTP it answers none yet, and over MCP the SDK has
		// closed the stream of a request whose signal aborted, so it answers nothing.
		expect((await first) ?? null).toBeNull();

		// On a deployment that waits a second at most, so a retry that opened a second ask says so.
		const again = await ask(
			deploy({ budgets: () => budgetsFor("free", { waitMs: 1_000, keepAliveMs: 1_000 }) }),
			question,
		);
		expect(again).toEqual({ outcome: "answered", selected: [], text: "After you left." });
		const snapshot = await core().Snapshots_read(OWNER, {});
		const asked = [...snapshot.body.open, ...snapshot.body.recent].filter(
			(each) => each.kind === "question" && each.prompt.question === question,
		);
		expect(asked.map((each) => each.id)).toEqual([open.id]);
	});
});

describe("an agent over MCP's 2025 era", () => {
	it("is seen gone when it left before the SDK was handed its request, whose own signal never hears", async () => {
		// The SDK's 2025-era server listens for its request's abort only once it has built the server
		// and connected it, so a client gone by then never aborts the signal the SDK gives the call.
		const leaving = new AbortController();
		const edge = deploy({
			admit: () => async () => {
				leaving.abort();
				return undefined;
			},
		});
		const question = `Gone before the SDK knew? ${crypto.randomUUID()}`;
		const first = overMcp("legacy")(edge, question, leaving.signal);
		const open = await opened(
			(each) => each.kind === "question" && each.prompt.question === question,
		);
		await pause(100);
		await reply(open.id, { outcome: "answered", selected: [], text: "After you left." });
		expect((await first) ?? null).toBeNull();

		const again = await overMcp("legacy")(
			deploy({ budgets: () => budgetsFor("free", { waitMs: 1_000, keepAliveMs: 1_000 }) }),
			question,
		);
		expect(again).toEqual({ outcome: "answered", selected: [], text: "After you left." });
		const snapshot = await core().Snapshots_read(OWNER, {});
		const asked = [...snapshot.body.open, ...snapshot.body.recent].filter(
			(each) => each.kind === "question" && each.prompt.question === question,
		);
		expect(asked.map((each) => each.id)).toEqual([open.id]);
	});
});
