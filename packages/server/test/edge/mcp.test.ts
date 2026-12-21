import { narrowListing } from "@loopbacktools/contract";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import packageJson from "../../package.json" with { type: "json" };
import { AGENT_OPERATIONS } from "../../src/edge/agent.ts";
import type { AgentCaller } from "../../src/edge/agent.ts";
import { registerTools } from "../../src/edge/generated/mcp.gen.ts";
import { TasksExtension } from "../../src/edge/generated/mcp-runtime.gen.ts";
import {
	budgetsFor,
	HOOK_OPERATIONS,
	INSTRUCTIONS,
	NotConfigured,
	RetryLater,
	rpcOf,
} from "../../src/edge/index.ts";
import type { Admitted, Gate } from "../../src/edge/index.ts";
import { LoopbackMcpServer } from "../../src/edge/mcp/server.ts";
import { TASK_POLICY, taskStoreFor } from "../../src/edge/mcp/tasks.ts";
import { CORE_BEHIND } from "../../src/edge/revision.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	api,
	BASE,
	breaking,
	callTool,
	connect,
	core,
	deploy,
	fetchEdge,
	opened,
	ORIGIN,
	OWNER,
	question as openQuestion,
	refusedIn,
	reply,
	ownerRef,
	roomOf,
	textOf,
	TOKENS,
} from "./helpers.ts";
import type { Era } from "./helpers.ts";
import { ok } from "../core/answered.ts";
import type { JsonObject } from "../json.ts";

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** The tools a client sees listed by a server `serve` builds for each request, in an era. */
const listingOf = async (serve: () => McpServer, mode: Era = "auto") => {
	const handler = createMcpHandler(serve, { responseMode: "sse" });

	const client = new Client(
		{ name: "loopback-test", version: "1.0.0" },
		{ versionNegotiation: { mode } },
	);

	await client.connect(
		new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
			fetch: (url, init) => handler.fetch(new Request(url, init)),
		}),
	);
	const { tools } = await client.listTools();
	await client.close();

	return tools;
};

/**
 * What a tool that waits for the person told a client that waited: one block of text, and nothing
 * structured beside it, since such a tool publishes no output schema.
 */
const toldIn = (result: { readonly content?: unknown; readonly structuredContent?: unknown }) => {
	expect(result.structuredContent).toBeUndefined();
	expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);

	return textOf(result);
};

/** Tools as the SDK lists them: the hiding of the plugin's own, which the edge adds, left out. */
const unhidden = (tools: Awaited<ReturnType<typeof listingOf>>) =>
	tools.map(({ _meta: _hidden, ...tool }) => tool);

/** Whether a value, and everything in it, is frozen. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a value the walk recurses into, which is of any kind, as Object.values hands it on, and no declared type takes every one
const deeplyFrozen = <A>(value: A): boolean =>
	!Predicate.isObjectOrArray(value) ||
	(Object.isFrozen(value) && Object.values(value).every(deeplyFrozen));

/** A deployment of the edge spending other budgets on a waiting agent than the test Worker's. */
const spending = (budgets: Parameters<typeof budgetsFor>[1]) =>
	deploy({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, ...budgets }) });

const region = (index: number) => ({
	id: `r${index}`,
	label: `Part ${index}`,
	x: index,
	y: 0,
	width: 1,
	height: 1,
});

/** Board 1's title, and what its agent says of it, as spec 5.3 sends it. */
const BOARD_TITLE = "Webhook retries: proposed architecture";

const BOARD_SUMMARY =
	"Failed webhooks go to a queue and retry with backoff; after six attempts they're kept in R2. Move, rename or add boxes and I'll read the diagram back with your reply.";

/** Board 1's source, as the agent sends it (spec 5.3). */
const BOARD = `${[
	"flowchart LR",
	'  stripe["Stripe<br>Outside"]',
	'  webhooks["webhooks<br>Worker"]',
	'  ledger[("LEDGER<br>D1 database")]',
	'  retries["RETRIES<br>Queue · 2s → 64s"]',
	'  retrier["retrier<br>Worker"]',
	'  dead_letters["DEAD_LETTERS<br>R2 bucket"]',
	"  stripe -->|POST| webhooks",
	"  webhooks -->|apply| ledger",
	"  webhooks -->|on failure| retries",
	"  retries --> retrier",
	"  retrier -.->|retry apply| ledger",
	"  retrier -->|after 6 attempts| dead_letters",
].join("\n")}\n`;

/** Where each of board 1's boxes is, as a person lays it out, in a front matter of `positions`. */
const laidOut = (...more: ReadonlyArray<string>) =>
	[
		"---",
		"positions:",
		"  stripe: [0, 170]",
		"  webhooks: [250, 170]",
		"  ledger: [500, 0]",
		"  retries: [500, 170]",
		"  retrier: [750, 170]",
		"  dead_letters: [750, 350]",
		...more,
		"---",
		"",
	].join("\n");

/** Board 1 with the box a person adds. */
const WITH_BOX = BOARD.replace(
	'R2 bucket"]\n',
	'R2 bucket"]\n  alert_on_call["Alert on-call<br>Slack #billing-ops"]\n',
);

/** Board 1 as people edit it in its room, an edit at a time: laid out, a box, an arrow, its place. */
const STEPS = [
	`${laidOut()}${BOARD}`,
	`${laidOut()}${WITH_BOX}`,
	`${laidOut()}${WITH_BOX}  dead_letters --> alert_on_call\n`,
	`${laidOut("  alert_on_call: [500, 350]")}${WITH_BOX}  dead_letters --> alert_on_call\n`,
] as const;

/** Board 1 as the person left it: the 692-byte source of spec 5.4's golden. */
const EDITED = STEPS[3];

/** Spec 5.4's golden, byte for byte: what the agent is told of board 1's two edits sent back. */
const changesRequestedOnBoard = (askId: string) =>
	[
		`Changes requested: review "Webhook retries: proposed architecture" (${askId}), round 1. 2 edits:`,
		"Diagram 1:",
		"```diff",
		"@@ line 18 @@",
		'+  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
		"@@ line 25 @@",
		"+  dead_letters --> alert_on_call",
		"```",
		"Diagram 1 as they left it, with where they put each box under positions:",
		"```mermaid",
		"---",
		"positions:",
		"  stripe: [0, 170]",
		"  webhooks: [250, 170]",
		"  ledger: [500, 0]",
		"  retries: [500, 170]",
		"  retrier: [750, 170]",
		"  dead_letters: [750, 350]",
		"  alert_on_call: [500, 350]",
		"---",
		"flowchart LR",
		'  stripe["Stripe<br>Outside"]',
		'  webhooks["webhooks<br>Worker"]',
		'  ledger[("LEDGER<br>D1 database")]',
		'  retries["RETRIES<br>Queue · 2s → 64s"]',
		'  retrier["retrier<br>Worker"]',
		'  dead_letters["DEAD_LETTERS<br>R2 bucket"]',
		'  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
		"  stripe -->|POST| webhooks",
		"  webhooks -->|apply| ledger",
		"  webhooks -->|on failure| retries",
		"  retries --> retrier",
		"  retrier -.->|retry apply| ledger",
		"  retrier -->|after 6 attempts| dead_letters",
		"  dead_letters --> alert_on_call",
		"```",
		`Next: update_ask (askId "${askId}") with the next round: diagram 1 as they left it, with your changes, its positions kept.`,
	].join("\n");

/** Spec 5.7's golden, byte for byte: what read_ask says of board 1's two edits, made and not sent. */
const BOARD_BEING_EDITED = [
	"Being edited now, not sent yet: diagram 1 at rev 4, 2 edits:",
	"```diff",
	"@@ line 18 @@",
	'+  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
	"@@ line 25 @@",
	"+  dead_letters --> alert_on_call",
	"```",
	"Diagram 1 as it is now, with where each box is under positions:",
	`\`\`\`mermaid\n${EDITED}\`\`\``,
	"Their reply carries the diagram as they send it.",
].join("\n");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A day as read_ask's header names one in the year it is read: "18 Nov", in UTC. */
const dayOf = (at: string) => {
	const day = new Date(at);

	return `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()] ?? ""}`;
};

describe.each<Era>(["legacy", "auto"])("the MCP endpoint (%s negotiation)", (mode) => {
	const connectHere = (options: Parameters<typeof connect>[0] = {}) =>
		connect({ mode, ...options });

	it("refuses a client without a token in the map", async () => {
		const response = await fetchEdge(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
		expect(response.status).toBe(401);
		await expect(connectHere({ token: "f".repeat(64) })).rejects.toThrow();
	});

	it("offers the contract's tools, and says what spans them", async () => {
		const client = await connectHere();
		expect(client.getServerVersion()).toMatchObject({
			name: "loopback",
			version: packageJson.version,
		});
		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name).toSorted()).toEqual([
			"ask_permission",
			"ask_question",
			"close_ask",
			"create_upload",
			"open_inbox",
			"permission_denied",
			"read_ask",
			"request_action",
			"request_review",
			"review_plan",
			"search_asks",
			"send_update",
			"session_project",
			"submit_feedback",
			"terminal_answered",
			"update_ask",
		]);
		// Word for word in test/edge/caching.test.ts; here, in either era.
		expect(client.getInstructions()).toBe(INSTRUCTIONS);
		// Background tasks, for a client that declares them, a call from any other waiting; and the
		// skills, the same for every client (test/edge/skills.test.ts).
		expect(client.getServerCapabilities()?.extensions).toEqual({
			"io.modelcontextprotocol/skills": { directoryRead: true },
			"io.modelcontextprotocol/tasks": {},
		});
		await client.close();
	});

	it("lists exactly what the SDK would", async () => {
		// The same tools on the SDK's own server, which converts every schema on every listing, with
		// the same tasks, so the same tools publish no output schema, and submit_feedback its receipt's.
		const expected = await listingOf(() => {
			const server = new McpServer({ name: "loopback", version: packageJson.version });

			const unreached = taskStoreFor({
				caller: OWNER,
				core: () => Promise.reject(new Error("A listing reaches no core.")),
				failed: (error) => {
					throw error;
				},
				check: () => ({ budgetMs: 0, keepAliveMs: 1, progress: async () => {} }),
			});

			new TasksExtension(unreached).attach(server);
			registerTools(server, () => AGENT_OPERATIONS, {
				permits: () => true,
				context: (): (AgentCaller & { readonly tasks: TasksExtension }) | null => null,
				noContext: () => ({ content: [], isError: true }),
				tasks: TASK_POLICY,
			});

			return server;
		}, mode);

		expect(expected).toHaveLength(16);
		const client = await connectHere();

		// What the SDK would list, but for each diagram's syntax, which the edge lists as Mermaid alone.
		const narrowed = expected.map((tool) => ({
			...tool,
			inputSchema: narrowListing(tool.inputSchema),
		}));

		// The first listing may be the one that converts; the second is answered from what it kept.
		expect(unhidden((await client.listTools()).tools)).toEqual(narrowed);
		expect(unhidden((await client.listTools()).tools)).toEqual(narrowed);
		await client.close();
	});

	it("blocks ask_question until the person answers, reporting progress meanwhile", async () => {
		const client = await connectHere({ edge: spending({ keepAliveMs: 200 }) });
		const progress: Array<number> = [];
		const question = `Which database (${mode})?`;

		const call = client.callTool(
			{
				name: "ask_question",
				arguments: {
					questions: [{ question, options: [{ label: "D1" }, { label: "Durable Object SQLite" }] }],
					project: "edge-test",
				},
			},
			{ onprogress: (update) => progress.push(update.progress) },
		);

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
		);

		expect(ask.project).toBe("edge-test");
		// Only the 2026-07-28 envelope names the client on every request.
		expect(ask.client).toBe(mode === "auto" ? "loopback-test 1.0.0" : undefined);
		await pause(500);
		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["D1"], text: "Keep it simple" }],
		});
		const result = await call;
		expect(result.isError).toBeFalsy();
		expect(toldIn(result)).toBe(
			`Answered: question "${question}" (${ask.id}).\nQuestion 1: "D1". They wrote: "Keep it simple"`,
		);
		expect(progress.length).toBeGreaterThan(1);
		await client.close();
	});

	it("runs a review through a follow-up to approval", async () => {
		const client = await connectHere();
		const title = `Release notes (${mode})`;

		const review = client.callTool({
			name: "request_review",
			arguments: {
				title,
				content: [{ type: "markdown", text: "Loopback 0.1 is out." }],
				project: "edge-test",
			},
		});

		const ask = await opened((open) => open.kind === "review" && open.prompt.title === title);
		await reply(ask.id, { outcome: "follow_up", question: "Is 0.1 the right number?" });
		const followUp = await review;
		expect(toldIn(followUp)).toBe(
			`They asked back on review "${title}" (${ask.id}): Is 0.1 the right number?\nNext: update_ask (askId "${ask.id}") with your answer in message. You can change the content in the same call.`,
		);

		const answer = client.callTool({
			name: "update_ask",
			arguments: { askId: ask.id, message: "Yes: it is the first release." },
		});

		await opened((open) => open.id === ask.id && open.status === "awaiting_human");
		await reply(ask.id, { outcome: "approved", version: 1, comment: "Ship it" });
		expect(toldIn(await answer)).toBe(
			`Approved: review "${title}" (${ask.id}), round 1.\nComment: Ship it`,
		);
		await client.close();
	});

	it("lists a diagram's syntax as Mermaid alone, though a dot diagram is still taken as its source", async () => {
		const client = await connectHere();
		const { tools } = await client.listTools();
		const review = tools.find((tool) => tool.name === "request_review");
		expect(JSON.stringify(review?.inputSchema)).toContain(
			'"syntax":{"type":"string","const":"mermaid"}',
		);
		expect(JSON.stringify(review?.inputSchema)).not.toContain('"dot"');

		const title = `Graph (${mode}) ${crypto.randomUUID()}`;
		const source = "digraph { a -> b }";

		const pending = client.callTool({
			name: "request_review",
			arguments: {
				title,
				content: [{ type: "diagram", syntax: "dot", source }],
				project: "edge-test",
			},
		});

		const ask = await opened((open) => open.kind === "review" && open.prompt.title === title);
		const read = await client.callTool({ name: "read_ask", arguments: { askId: ask.id } });
		expect(read.isError).toBeFalsy();
		expect(toldIn(read)).toContain("diagram 1 (dot):");
		expect(toldIn(read)).toContain(source);

		await reply(ask.id, { outcome: "approved", version: 1 });
		expect(toldIn(await pending)).toBe(`Approved: review "${title}" (${ask.id}), round 1.`);
		await client.close();
	});

	it("tells the agent board 1's two edits as spec 5.7 gives them while people make them, and as spec 5.4 gives them once a request for changes carries them", async () => {
		const client = await connectHere();
		expect(new TextEncoder().encode(EDITED).byteLength).toBe(692);

		// The other era's board 1 may be open still: this era's is the one opened after these.
		const before = new Set(
			ok(await core().Snapshots_read(OWNER, {})).body.open.map((open) => open.id),
		);

		const review = client.callTool({
			name: "request_review",
			arguments: {
				title: BOARD_TITLE,
				summary: BOARD_SUMMARY,
				content: [{ type: "diagram", syntax: "mermaid", source: BOARD }],
				project: "billing-api",
			},
		});

		const ask = await opened(
			(open) => open.kind === "review" && open.prompt.title === BOARD_TITLE && !before.has(open.id),
		);

		if (ask.kind !== "review") {
			throw new Error(ask.kind);
		}

		expect(ask.prompt.content).toEqual([{ type: "diagram", syntax: "mermaid", source: BOARD }]);

		// People edit it in its room, an edit at a time, to rev 4.
		const room = await roomOf(ask.id);
		await room.edit(1, 0, BOARD, STEPS[0]);
		await room.edit(1, 1, STEPS[0], STEPS[1]);
		await room.edit(1, 2, STEPS[1], STEPS[2]);
		await room.edit(1, 3, STEPS[2], STEPS[3]);

		const read = await client.callTool({ name: "read_ask", arguments: { askId: ask.id } });
		expect(read.isError).toBeFalsy();

		expect(toldIn(read)).toBe(
			[
				[
					`review "${BOARD_TITLE}" (${ask.id}) · billing-api · version 1`,
					`Opened ${dayOf(ask.createdAt)}; open, their move.`,
				].join("\n"),
				`Summary:\n${BOARD_SUMMARY}`,
				`diagram 1 (mermaid):\n\`\`\`mermaid\n${BOARD}\`\`\``,
				BOARD_BEING_EDITED,
			].join("\n\n"),
		);

		const overHttp = await api(`/agent/asks/${ask.id}`);
		expect(overHttp.status).toBe(200);
		const body: { ask: unknown; working?: unknown; message: string } = await overHttp.json();
		expect(Object.keys(body)).toEqual(["ask", "working", "message"]);
		expect(body.working).toEqual([{ block: 1, rev: 4, source: EDITED }]);
		expect(body.message).toBe(textOf(read));

		const replied = await reply(ask.id, {
			outcome: "changes_requested",
			version: 1,
			diagrams: [{ block: 1, source: EDITED }],
		});

		expect(replied.status).toBe(200);
		expect(toldIn(await review)).toBe(changesRequestedOnBoard(ask.id));
		room.close();
		await client.close();
	});

	it("runs a review round after round, with notes on what it shows, through update_ask", async () => {
		const client = await connectHere();
		const title = `Billing copy (${mode}) ${crypto.randomUUID()}`;

		const review = client.callTool({
			name: "request_review",
			arguments: {
				title,
				content: [{ type: "markdown", text: "Billing is **a flat price of $20** a month." }],
				project: "edge-test",
			},
		});

		const ask = await opened((open) => open.kind === "review" && open.prompt.title === title);
		await reply(ask.id, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, quote: "a flat price of $20" }, text: "make it $25" }],
		});
		expect(toldIn(await review)).toBe(
			[
				`Changes requested: review "${title}" (${ask.id}), round 1. 1 note:`,
				'n1 on "a flat price of $20": make it $25',
				`Next: update_ask (askId "${ask.id}"), with done or a reply on n1.`,
			].join("\n"),
		);

		const round2 = client.callTool({
			name: "update_ask",
			arguments: {
				askId: ask.id,
				content: [{ type: "markdown", text: "Billing is **$25 a month**." }],
				notes: [{ id: "n1", done: true }],
			},
		});

		await opened((open) => open.id === ask.id && open.status === "awaiting_human");
		await reply(ask.id, { outcome: "approved", version: 2 });
		expect(toldIn(await round2)).toBe(`Approved: review "${title}" (${ask.id}), round 2.`);
		await client.close();
	});

	it("refuses an image naming more than 200 regions, as the tool's input schema says, and opens nothing", async () => {
		const client = await connectHere();
		const title = `Regions (${mode}) ${crypto.randomUUID()}`;

		const shown = (count: number) =>
			client.callTool({
				name: "request_review",
				arguments: {
					title,
					content: [
						{
							type: "image",
							uploadId: "u4hx7c2m",
							width: 1000,
							height: 10,
							regions: Array.from({ length: count }, (_, index) => region(index)),
						},
					],
					project: "edge-test",
				},
			});

		const refused = await shown(201);
		expect(refusedIn(refused)).toMatchObject({
			code: "request.invalid",
			message: expect.stringMatching(
				/^Input validation error: Invalid arguments for tool request_review: content\.0/,
			),
		});
		// Two hundred pass the schema, and reach the space, which holds no such upload.
		const held = await shown(200);
		expect(refusedIn(held)).toMatchObject({
			code: "content.invalid",
			message: 'No uploaded image "u4hx7c2m". Upload it with create_upload first.',
		});
		const snapshot = ok(await core().Snapshots_read(OWNER, {}));
		expect(
			snapshot.body.open.filter((open) => open.kind === "review" && open.prompt.title === title),
		).toEqual([]);
		await client.close();
	});

	it("changes the options while the person answers, so their answer to the old ones is refused, and the new one reaches the call", async () => {
		const client = await connectHere();
		const question = `Which region (${mode}) ${crypto.randomUUID()}?`;

		const asking = client.callTool({
			name: "ask_question",
			arguments: {
				questions: [{ question, options: [{ label: "eu-west" }, { label: "us-east" }] }],
				project: "edge-test",
			},
		});

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
		);

		const changed = await client.callTool({
			name: "update_ask",
			arguments: {
				askId: ask.id,
				questions: [
					{
						question,
						options: [{ label: "eu-west" }, { label: "us-east" }, { label: "ap-south" }],
					},
				],
			},
		});

		expect(changed.isError).toBeFalsy();
		expect(toldIn(changed)).toBe(
			`Changed question "${question}" (${ask.id}), now version 2. Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		);

		const stale = await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["eu-west"] }],
		});

		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "ask.changed" });

		const fresh = await reply(ask.id, {
			outcome: "answered",
			version: 2,
			answers: [{ question: "1", selected: ["ap-south"] }],
		});

		expect(fresh.status).toBe(200);
		expect(toldIn(await asking)).toBe(
			`Answered: question "${question}" (${ask.id}).\nQuestion 1: "ap-south"`,
		);
		await client.close();
	});

	it("closes an ask the agent opened, and the call waiting on it hears it closed", async () => {
		const client = await connectHere();
		const question = `Still needed (${mode}) ${crypto.randomUUID()}?`;

		const asking = client.callTool({
			name: "ask_question",
			arguments: { questions: [{ question }], project: "edge-test" },
		});

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
		);

		const closed = await client.callTool({
			name: "close_ask",
			arguments: { askId: ask.id, reason: "Settled it in the code." },
		});

		expect(closed.isError).toBeFalsy();
		expect(toldIn(closed)).toBe(`Closed question "${question}" (${ask.id}).`);
		expect(toldIn(await asking)).toBe("You closed it.");

		const again = await client.callTool({
			name: "update_ask",
			arguments: { askId: ask.id, message: "One more thing." },
		});

		expect(again.isError).toBe(true);
		expect(refusedIn(again)).toMatchObject({
			code: "ask.closed",
			message: "That ask is closed. Open a new ask for anything still to settle.",
		});
		expect(again.structuredContent).toBeUndefined();
		await client.close();
	});

	it("searches the person's asks, one line each, and reads one in full, as text", async () => {
		const client = await connectHere();
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;
		const askId = await openQuestion(`Where is ${marker} (${mode})?`);

		const found = await client.callTool({
			name: "search_asks",
			arguments: { query: marker, open: true },
		});

		expect(found.isError).toBeFalsy();
		expect(toldIn(found)).toBe(
			`1 ask:\n${askId} · question · edge-test · open, their move · "Where is ${marker} (${mode})?"`,
		);
		const read = await client.callTool({ name: "read_ask", arguments: { askId } });
		expect(read.isError).toBeFalsy();
		expect(toldIn(read).split("\n").slice(0, 2)).toEqual([
			`question "Where is ${marker} (${mode})?" (${askId}) · edge-test · version 1`,
			expect.stringMatching(/^Opened \d{1,2} [A-Z][a-z]{2}; open, their move\.$/),
		]);
		const missing = await client.callTool({ name: "read_ask", arguments: { askId: "missing" } });
		expect(missing.isError).toBe(true);
		expect(refusedIn(missing)).toMatchObject({ code: "not_found", message: 'No ask "missing".' });
		const tooMany = await client.callTool({ name: "search_asks", arguments: { limit: 51 } });
		expect(tooMany.isError).toBe(true);
		expect(refusedIn(tooMany)).toMatchObject({
			code: "request.invalid",
			message: expect.stringMatching(
				/^Input validation error: Invalid arguments for tool search_asks: limit/,
			),
		});

		const tooLong = await client.callTool({
			name: "search_asks",
			arguments: { query: "x".repeat(501) },
		});

		expect(tooLong.isError).toBe(true);
		expect(refusedIn(tooLong)).toMatchObject({
			code: "request.invalid",
			message: expect.stringMatching(
				/^Input validation error: Invalid arguments for tool search_asks: query/,
			),
		});
		await client.close();
	});

	it("gives the address of the inbox, or of one ask in it", async () => {
		const client = await connectHere();
		const inbox = await client.callTool({ name: "open_inbox", arguments: {} });
		expect(inbox.isError ?? false).toBe(false);
		expect(textOf(inbox)).toBe(`${ORIGIN}/w/default`);
		expect(inbox.structuredContent).toBeUndefined();
		const one = await client.callTool({ name: "open_inbox", arguments: { askId: "a b" } });
		expect(textOf(one)).toBe(`${ORIGIN}/w/default/asks/a%20b?owner=owner`);
		await client.close();
	});

	it("refuses an ask that does not name its project", async () => {
		const client = await connectHere();

		const result = await client.callTool({
			name: "ask_question",
			arguments: { questions: [{ question: "Who am I?" }] },
		});

		expect(result.isError).toBe(true);
		await client.close();
	});

	it("refuses a seventh question, as the tool's input schema says, and opens nothing", async () => {
		const client = await connectHere();
		const marker = `Seventh (${mode}) ${crypto.randomUUID()}`;

		const result = await client.callTool({
			name: "ask_question",
			arguments: {
				questions: Array.from({ length: 7 }, (_, index) => ({ question: `${marker} ${index}?` })),
				project: "edge-test",
			},
		});

		expect(result.isError).toBe(true);
		const snapshot = ok(await core().Snapshots_read(OWNER, {}));
		expect(
			snapshot.body.open.filter(
				(ask) =>
					ask.kind === "question" &&
					ask.prompt.questions.some((asked) => asked.question.startsWith(marker)),
			),
		).toEqual([]);
		await client.close();
	});

	it("refuses update_ask for an ask it doesn't know, in the contract's words", async () => {
		const client = await connectHere();

		const result = await client.callTool({
			name: "update_ask",
			arguments: { askId: "missing", message: "Hello?" },
		});

		expect(result.isError).toBe(true);
		expect(refusedIn(result)).toMatchObject({ code: "not_found", message: 'No ask "missing".' });
		expect(result.structuredContent).toBeUndefined();
		await client.close();
	});

	it("uploads an image at an address naming the workspace, and shows it in a review", async () => {
		const client = await connectHere();

		const issued = await client.callTool({
			name: "create_upload",
			arguments: { contentType: "image/png" },
		});

		expect(issued.structuredContent).toBeUndefined();
		const text = textOf(issued);
		const uploadId = /^Upload ready \(([a-z2-7]{8})\)/.exec(text)?.[1] ?? "";
		expect(uploadId).toMatch(/^[a-z2-7]{8}$/);
		const uploadUrl = /@FILE '([^']+)'/.exec(text)?.[1] ?? "";
		// The workspace, the space's id in its core, then the token.
		const token = uploadUrl.split("/").at(-1) ?? "";
		expect(token).not.toBe("");
		expect(uploadUrl).toBe(`${BASE}/uploads/default/${ownerRef}/${token}`);
		expect(text).toBe(
			[
				`Upload ready (${uploadId}): run, with the file's path in place of FILE:`,
				`curl -sS --fail-with-body -X PUT -H 'Content-Type: image/png' --data-binary @FILE '${uploadUrl}'`,
				`Then put uploadId "${uploadId}" in an image or video block. It expires in fifteen minutes.`,
			].join("\n"),
		);

		const stored = await fetchEdge(uploadUrl, {
			method: "PUT",
			body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
			headers: { "Content-Type": "image/png" },
		});

		expect(stored.status).toBe(201);

		const missing = await client.callTool({
			name: "request_review",
			arguments: {
				title: "Missing",
				content: [{ type: "image", uploadId: "nope" }],
				project: "edge-test",
			},
		});

		expect(missing.isError).toBe(true);
		expect(textOf(missing)).toContain("create_upload");

		const title = `Screenshot (${mode})`;

		const review = client.callTool({
			name: "request_review",
			arguments: {
				title,
				content: [{ type: "image", uploadId }],
				project: "edge-test",
			},
		});

		const ask = await opened((open) => open.kind === "review" && open.prompt.title === title);
		expect(ask.id).toMatch(/^[a-z2-7]{8}$/);
		await reply(ask.id, { outcome: "dismissed" });
		expect(toldIn(await review)).toBe(`Dismissed: review "${title}" (${ask.id}), with no answer.`);
		await client.close();
	});

	it("issues a video ticket whose command declares the video's type", async () => {
		const client = await connectHere();

		const issued = await client.callTool({
			name: "create_upload",
			arguments: { contentType: "video/mp4" },
		});

		expect(issued.isError ?? false).toBe(false);
		expect(textOf(issued)).toContain("-H 'Content-Type: video/mp4'");

		const bad = await client.callTool({
			name: "create_upload",
			arguments: { contentType: "video/quicktime" },
		});

		expect(bad.isError).toBe(true);
		await client.close();
	});

	it("leaves the ask open when the agent stops waiting, and stops showing it waiting within a lap", async () => {
		// The test Worker's own keep-alive, 1 s, is the lap.
		expect(TEST_BUDGETS.keepAliveMs).toBe(1000);
		const client = await connectHere();
		const stop = new AbortController();
		const question = `Abandon me (${mode})?`;

		const call = client.callTool(
			{ name: "ask_question", arguments: { questions: [{ question }], project: "edge-test" } },
			{ signal: stop.signal },
		);

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
		);

		stop.abort();
		await expect(call).rejects.toThrow();
		await client.close();
		let waiting = true;

		for (let tries = 0; waiting && tries < 60; tries += 1) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			const read = await core().Asks_read(OWNER, { id: ask.id, owner: "owner" });

			if (read.status !== 200) {
				throw new Error(`The ask is ${read.status}.`);
			}

			expect(read.body.status).toBe("awaiting_human");
			waiting = read.body.waiting;

			if (waiting) {
				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await pause(100);
			}
		}

		expect(waiting).toBe(false);
	});

	it("ends a wait at its budget with a result that says to call again, and the call rejoins", async () => {
		const client = await connectHere({ edge: spending({ waitMs: 500 }) });
		const asked = `Within budget (${mode})?`;
		const input = { questions: [{ question: asked }], project: "edge-test" };
		const first = await client.callTool({ name: "ask_question", arguments: input });
		expect(first.isError ?? false).toBe(false);

		const { id: askId } = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === asked,
		);

		expect(toldIn(first)).toBe(
			`No reply yet: question "${asked}" (${askId}).\nNext: ask_question again with the same arguments, to keep waiting. It rejoins this ask.`,
		);
		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Yes" }],
		});
		const again = await client.callTool({ name: "ask_question", arguments: input });
		expect(toldIn(again)).toBe(
			`Answered: question "${asked}" (${askId}).\nQuestion 1. They wrote: "Yes"`,
		);
		await client.close();
	});

	it("tells the agent an incident to quote, not Loopback's internals, when a tool breaks", async () => {
		const client = await connectHere({
			edge: breaking(new Error("SQLITE_FULL: secret internals")),
		});

		const result = await client.callTool({
			name: "ask_question",
			arguments: { questions: [{ question: "Break?" }], project: "edge-test" },
		});

		expect(result.isError).toBe(true);
		expect(refusedIn(result)).toMatchObject({
			code: "server.defect",
			message: expect.stringMatching(/^Something went wrong in Loopback\. Incident \S+\.$/),
		});
		expect(textOf(result)).not.toContain("SQLITE_FULL");
		await client.close();
	});

	it("connects and lists its tools while its core is behind, and a call that needs the core is told to try again", async () => {
		const client = await connectHere({
			edge: deploy({ cores: (bound) => ({ of: () => rpcOf(bound.OLD_CORE) }) }),
		});

		expect((await client.listTools()).tools).toHaveLength(16);
		// A call that needs no core is answered as ever.
		const inbox = await client.callTool({ name: "open_inbox", arguments: {} });
		expect(textOf(inbox)).toBe(`${ORIGIN}/w/default`);

		const asked = await client.callTool({
			name: "ask_question",
			arguments: { questions: [{ question: `Behind (${mode})?` }], project: "edge-test" },
		});

		expect(asked.isError).toBe(true);
		expect(refusedIn(asked)).toMatchObject({ code: "core.retry_later", message: CORE_BEHIND });
		await client.close();
	}, 30_000);

	it("tells the agent what a missing setting or a core being updated means, in their own words", async () => {
		for (const error of [
			new NotConfigured("Set LOOPBACK_TOKENS to the tokens that open each space."),
			new RetryLater("Loopback is being updated. Try again in a moment."),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const client = await connectHere({ edge: breaking(error) });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const result = await client.callTool({
				name: "ask_question",
				arguments: { questions: [{ question: "Configured?" }], project: "edge-test" },
			});

			expect(result.isError, error.name).toBe(true);
			expect(refusedIn(result), error.name).toMatchObject({ message: error.message });
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await client.close();
		}
	});
});

describe("a blocking call", () => {
	it("keeps alive past its client's timeout with progress, and returns the reply", async () => {
		// The client gives up after 2 s without a word; the edge tells it every 1 s that it is alive.
		expect(TEST_BUDGETS.keepAliveMs).toBe(1000);
		const client = await connect({ token: TOKENS.ada.agents });
		const question = "Past the client's timeout?";

		const call = client.callTool(
			{ name: "ask_question", arguments: { questions: [{ question }], project: "edge-test" } },
			{ timeout: 2000, resetTimeoutOnProgress: true, onprogress: () => {} },
		);

		// Ada's agent asks, so the ask is in Ada's own inbox, and she replies.
		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
			{
				space: "default",
				actor: { id: "ada", name: "ada" },
				role: "owner",
				freshUntil: "unbounded",
			},
		);

		await pause(3500);
		await reply(
			ask.id,
			{
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Still here." }],
			},
			TOKENS.ada.inbox,
		);
		const result = await call;
		expect(result.isError).toBeFalsy();
		expect(toldIn(result)).toBe(
			`Answered: question "${question}" (${ask.id}).\nQuestion 1. They wrote: "Still here."`,
		);
		await client.close();
	}, 15_000);

	it("hears no reply yet before its token runs out, however long the plan would wait", async () => {
		const expiring: Gate = {
			authenticate: () =>
				Effect.succeed<Admitted>({
					access: {
						workspace: "default",
						space: "default",
						actor: OWNER.actor,
						role: "owner",
						as: "agent",
					},
					expiresAt: Date.now() + 2000,
					freshUntil: "unbounded",
					claims: {},
				}),
			authorizationServers: Effect.succeed([]),
		};

		// The deployment's own budget would wait 10 s.
		expect(TEST_BUDGETS.waitMs).toBe(10_000);
		const client = await connect({ edge: deploy({ gate: () => expiring }) });
		const started = Date.now();

		const result = await client.callTool({
			name: "ask_question",
			arguments: {
				questions: [{ question: "Before the token runs out, over MCP?" }],
				project: "edge-test",
			},
		});

		expect(Date.now() - started).toBeLessThan(8000);
		expect(result.isError ?? false).toBe(false);
		expect(toldIn(result)).toMatch(
			/^No reply yet: question "Before the token runs out, over MCP\?" \([a-z2-7]{8}\)\.\n/,
		);
		await client.close();
	});
});

const count = (spies: ReadonlyArray<{ mock: { calls: ReadonlyArray<unknown> } }>) =>
	spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);

describe("the tools' schemas", () => {
	it("converts each tool's schema once per isolate", async () => {
		const registered = vi.spyOn(LoopbackMcpServer.prototype, "registerTool");

		try {
			const client = await connect();
			await client.listTools();
			// The schemas the generated tools hand the server: the ones it converts to JSON Schema.
			// Every tool answers in text, so none hands it an output schema, but submit_feedback, whose
			// receipt is JSON.
			const inputs = new Set<StandardSchemaWithJSON>();
			const outputs = new Set<StandardSchemaWithJSON>();

			for (const [name, config] of registered.mock.calls) {
				if (config.inputSchema !== undefined) {
					inputs.add(config.inputSchema);
				}

				if (config.outputSchema !== undefined) {
					outputs.add(config.outputSchema);
				}

				expect(config.outputSchema === undefined, name).toBe(name !== "submit_feedback");
			}

			expect(inputs.size).toBe(16);
			expect(outputs.size).toBe(1);

			const conversions = [
				...[...inputs].map((schema) => vi.spyOn(schema["~standard"].jsonSchema, "input")),
				...[...outputs].map((schema) => vi.spyOn(schema["~standard"].jsonSchema, "output")),
			];

			await client.listTools();
			await client.listTools();

			expect(count(conversions)).toBe(0);
			await client.close();
		} finally {
			vi.restoreAllMocks();
		}
	});
});

const register = (server: McpServer) => {
	server.registerTool("greet", { inputSchema: { name: z.string() } }, async ({ name }) => ({
		content: [{ type: "text", text: `Hello, ${name}.` }],
	}));

	return server;
};

describe("the tools' schemas, as the server is handed them", () => {
	it("are stand-ins, each its schema in all but keeping its JSON Schema, frozen", async () => {
		const given = vi.spyOn(LoopbackMcpServer.prototype, "registerTool");
		const registered = vi.spyOn(McpServer.prototype, "registerTool");

		try {
			const client = await connect();
			await client.listTools();
			await client.close();
			expect(given.mock.calls.length).toBeGreaterThanOrEqual(7);
			expect(registered.mock.calls).toHaveLength(given.mock.calls.length);
			let checked = 0;
			// Each listing of a tool whose input carries a diagram block, by tool and draft.
			const diagramListings = new Map<string, Array<{ target: string; listed: string }>>();

			for (const [index, [name, config]] of given.mock.calls.entries()) {
				for (const key of ["inputSchema", "outputSchema"] as const) {
					const original = config[key];

					// SAFETY: the server registers each tool with the stand-in standInFor made for the
					// tool's schema, a Standard Schema with its JSON Schema, or none where it has none.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the registration is read as this shape: checking it would add a refusal the test doesn't make today
					const standIn = registered.mock.calls[index]?.[1][key] as
						| StandardSchemaWithJSON
						| undefined;

					// A schema the tool leaves out is left out of its registration too.
					expect(standIn === undefined, `${name}'s ${key}`).toBe(original === undefined);

					if (original === undefined || standIn === undefined) {
						continue;
					}

					expect(standIn, `${name}'s ${key}`).not.toBe(original);
					expect(standIn["~standard"].vendor).toBe(original["~standard"].vendor);
					expect(standIn["~standard"].version).toBe(original["~standard"].version);

					for (const io of ["input", "output"] as const) {
						for (const target of ["draft-2020-12", "draft-07"] as const) {
							const json = standIn["~standard"].jsonSchema[io]({ target });
							// The input is listed narrowed (`narrowListing`); the output is as it is.
							const whole = original["~standard"].jsonSchema[io]({ target });
							expect(json).toEqual(io === "input" ? narrowListing(whole) : whole);

							// The narrowing itself, not only its match with narrowListing: no listing of any tool
							// whose input carries a diagram block, in either draft, offers dot.
							if (io === "input" && JSON.stringify(whole).includes('"diagram"')) {
								const listings = diagramListings.get(name) ?? [];
								listings.push({ target, listed: JSON.stringify(json) });
								diagramListings.set(name, listings);
							}

							expect(deeplyFrozen(json), `${name}'s ${key} ${io} ${target}`).toBe(true);
							// Kept, for the next server to be handed the same.
							expect(standIn["~standard"].jsonSchema[io]({ target })).toBe(json);
						}

						expect(standIn["~standard"].jsonSchema[io]({ target: "draft-07" })).not.toBe(
							standIn["~standard"].jsonSchema[io]({ target: "draft-2020-12" }),
						);
					}

					// Kept for each direction apart: no tool lists one schema both ways, so only this shows it.
					expect(standIn["~standard"].jsonSchema.output({ target: "draft-2020-12" })).not.toBe(
						standIn["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
					);

					for (const value of [
						{},
						{ unexpected: 1 },
						{ questions: [{ question: "Valid?" }], project: "p" },
					]) {
						// What the schema takes, the stand-in takes as it does. What it refuses, the stand-in
						// throws as the refusal an agent reads, but a hook's call, which is answered nothing.
						// oxlint-disable-next-line no-await-in-loop -- one value after another, so a failure names the one it came from
						const taken = await original["~standard"].validate(value);
						const quiet = HOOK_OPERATIONS.some((operation) => operation === name);

						// oxlint-disable-next-line no-await-in-loop -- one value after another, so a failure names the one it came from
						const answered = await Promise.resolve(standIn["~standard"].validate(value)).then(
							(validated) => validated,
							String,
						);

						const refused = /^Error: \{"v":1,"code":"request\.invalid",/;
						const isRefused = Predicate.isString(answered) && refused.test(answered);
						expect(isRefused, name).toBe(taken.issues !== undefined && !quiet);
						expect(taken.issues === undefined ? answered : taken, name).toEqual(taken);
					}

					// What the memo can't key goes to the schema itself, every time.
					const asked = vi.spyOn(original["~standard"].jsonSchema, "input");

					const options = {
						target: "draft-2020-12",
						libraryOptions: { unrepresentable: "any" },
					} as const;

					standIn["~standard"].jsonSchema.input(options);
					standIn["~standard"].jsonSchema.input(options);
					expect(asked.mock.calls).toEqual([[options], [options]]);
					asked.mockRestore();
					checked += 1;
				}
			}

			// Each registration's input, and submit_feedback's output, its receipt: no other tool publishes
			// an output schema, since every other tool answers in text.
			const receipts = given.mock.calls.filter(([name]) => name === "submit_feedback");
			expect(receipts.length).toBeGreaterThan(0);
			expect(checked).toBe(given.mock.calls.length + receipts.length);
			// Every tool whose input carries a diagram block was listed in both drafts, and no listing of
			// any of them offers dot.
			expect([...diagramListings.keys()]).toEqual(
				expect.arrayContaining(["request_review", "send_update", "update_ask"]),
			);

			for (const [name, listings] of diagramListings) {
				expect(listings.length, name).toBeGreaterThanOrEqual(2);
				expect(new Set(listings.map((listing) => listing.target)), name).toEqual(
					new Set(["draft-07", "draft-2020-12"]),
				);
			}

			expect(
				[...diagramListings].flatMap(([name, listings]) =>
					listings.some((listing) => listing.listed.includes('"dot"')) ? [name] : [],
				),
			).toEqual([]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("leave the SDK what isn't a schema it converts itself: a raw shape of fields", async () => {
		const expected = await listingOf(() => register(new McpServer({ name: "t", version: "1" })));
		expect(expected.map((tool) => tool.inputSchema)).toEqual([
			expect.objectContaining({ type: "object", properties: { name: { type: "string" } } }),
		]);
		expect(
			await listingOf(() => register(new LoopbackMcpServer({ name: "t", version: "1" }))),
		).toEqual(expected);
	});
});

describe("listen streams", () => {
	it("acknowledges a listen and closes it, since Loopback publishes no list changes", async () => {
		const response = await fetchEdge(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKENS.owner.agents}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "subscriptions/listen",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "subscriptions/listen",
				params: {
					notifications: { toolsListChanged: true },
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientInfo": { name: "listen-test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		});

		// A stream left open never ends: read it for two seconds at most.
		const body = await Promise.race([response.text(), pause(2000).then(() => "still open")]);
		expect(body).not.toBe("still open");

		const frames = body
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => {
				const frame: JsonObject = JSON.parse(line.slice(5).trim());

				return frame;
			});

		expect(frames).toHaveLength(2);
		expect(frames[0]).toMatchObject({
			method: "notifications/subscriptions/acknowledged",
			params: { notifications: {} },
		});
		expect(frames[1]).toMatchObject({ id: 1, result: {} });
	});
});

describe("what the edge reads of an MCP request before the SDK does", () => {
	it("serves a request_review of about 100 KiB, past what it reads ahead, and opens its ask", async () => {
		const title = `A long review ${crypto.randomUUID()}`;
		const text = "Each line of this review is a line the person reads.\n".repeat(2000);
		const args = { title, content: [{ type: "markdown", text }], project: "edge-test" };
		// Past the 64 KiB the edge reads ahead, and inside the 256 KiB an ask may hold.
		expect(JSON.stringify(args).length).toBeGreaterThan(96 * 1024);
		expect(JSON.stringify(args).length).toBeLessThan(128 * 1024);
		const answer = await callTool("request_review", args);
		expect(answer.error).toBeUndefined();
		const ask = await opened((each) => each.kind === "review" && each.prompt.title === title);
		expect(ask.kind === "review" && ask.prompt.content).toEqual([{ type: "markdown", text }]);
	});

	it("answers a request whose body fails as it is read with the error the SDK has for it, not as a fault of its own", async () => {
		const ctx = createExecutionContext();

		const response = await deploy({}).fetch(
			new Request(`${ORIGIN}/mcp`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${TOKENS.owner.agents}`,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","method":"notifi'));
						controller.error(new Error("Can't read from request stream: the client disconnected."));
					},
				}),
			}),
			env,
			ctx,
		);

		await waitOnExecutionContext(ctx);
		expect({ status: response.status, body: await response.json() }).toEqual({
			status: 400,
			body: {
				jsonrpc: "2.0",
				id: null,
				error: {
					code: -32_700,
					message: "The request ended before all of it was sent. Send it again.",
				},
			},
		});
	});
});
