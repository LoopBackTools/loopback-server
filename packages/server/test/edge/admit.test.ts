import { agentRefusal } from "@loopbacktools/contract";
import { openApiDocument } from "@loopbacktools/contract/document";
import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../../src/edge/generated/mcp.gen.ts";
import { budgetsFor, rpcOf, uploadPath } from "../../src/edge/index.ts";
import type { Admit, Meter, Refusal } from "../../src/edge/index.ts";
import { OPENING_OPERATIONS } from "../../src/edge/mcp/tasks.ts";
import type { CoreRpc } from "../../src/rpc.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	api,
	callTool,
	connect,
	core,
	counted,
	deploy,
	fetchEdge,
	json,
	jwtDeployment,
	opened,
	ORIGIN,
	OWNER,
	question,
	reply,
	rpc,
	textOf,
	TOKENS,
	withoutMeta,
} from "./helpers.ts";
import type { Era } from "./helpers.ts";
import { issuedUpload, ok } from "../core/answered.ts";
import type { JsonObject } from "../json.ts";

/**
 * A deployment's admission turning a caller away, through the edge's real routes. Each surface
 * answers in its own terms: REST and the event socket with the refusal's problem at its status, and
 * MCP by serving the request and answering each tool call with the refusal's words, which the agent
 * reads and passes on to the person. No surface reaches the caller's core for a call it refuses.
 *
 * A refusal of all turns away every call. A refusal of new asks turns away only the calls that would
 * open a new ask, on either surface: each reaches the core only to continue what is already started,
 * so a conversation already started carries on, a blocking call's rejoin included.
 */

/**
 * A 2025-era client's cancel of its request 3, in the session the edge gave it, sent to `edge` as
 * the client sends it: on a request of its own.
 */
const cancelOf2025 = (edge: ReturnType<typeof deploy>) =>
	fetchEdge(
		`${ORIGIN}/mcp`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKENS.owner.agents}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"Mcp-Session-Id": "a-session",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId: 3, reason: "AbortError: This operation was aborted" },
			}),
		},
		edge,
	);

const SUBSCRIBE: Refusal = {
	status: 402,
	code: "plan.subscribe",
	message: "To keep using Loopback, subscribe at https://example.test/billing.",
};

/**
 * A deployment whose admission answers `refusal` to everyone, and every call made on its cores. Any
 * other port it is given replaces the test Worker's.
 */
const refusing = (refusal: Refusal, ports: Parameters<typeof deploy>[0] = {}) => {
	const calls: Array<string> = [];

	const edge = deploy({
		...ports,
		cores: (bound) => ({
			of: (workspace) => {
				calls.push(`of ${workspace}`);

				return counted(rpcOf(bound.CORE), calls);
			},
		}),
		admit: () => async () => refusal,
	});

	return { edge, calls };
};

/** What a refused tool call answers: the refusal as an agent reads it, as a tool error, alone. */
const REFUSED_CALL = {
	resultType: "complete",
	isError: true,
	content: [{ type: "text", text: agentRefusal(SUBSCRIBE) }],
};

describe("a caller admission turns away", () => {
	const { edge, calls } = refusing(SUBSCRIBE);

	it("is answered on REST with the refusal's problem, at its status", async () => {
		const snapshot = await api("/snapshot", { edge });
		expect(snapshot.status).toBe(402);
		expect(await snapshot.json()).toEqual({ code: SUBSCRIBE.code, message: SUBSCRIBE.message });
		expect(snapshot.headers.get("Retry-After")).toBeNull();
		expect(snapshot.headers.get("Cache-Control")).toBe("no-store");
		expect(calls).toEqual([]);
	});

	it("is answered on the event socket's upgrade with the refusal's problem, at its status", async () => {
		const events = await api("/events", {
			edge,
			headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
		});

		expect(events.status).toBe(402);
		expect(await events.json()).toEqual({ code: SUBSCRIBE.code, message: SUBSCRIBE.message });
		expect(calls).toEqual([]);
	});

	it.each<Era>(["legacy", "auto"])(
		"still connects over MCP and lists its tools (%s negotiation)",
		async (mode) => {
			const client = await connect({ edge, mode });
			const { tools } = await client.listTools();
			expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
			await client.close();
			expect(calls).toEqual([]);
		},
	);

	// `ping` is the 2025 handshake's: 2026-07-28 has none.
	it("is still answered a ping", async () => {
		const client = await connect({ edge, mode: "legacy" });
		await expect(client.ping()).resolves.toBeDefined();
		await client.close();
		expect(calls).toEqual([]);
	});

	// A call it opened before it was turned away may still be waiting. A cancel opens nothing: it only
	// stops that call, and keeps its reply for a retry once the caller is let in again.
	it("has a 2025-era client's cancel of a call passed on to the core", async () => {
		const cancelling = refusing(SUBSCRIBE);
		const cancelled = await cancelOf2025(cancelling.edge);
		expect(cancelled.status).toBe(202);
		expect(cancelling.calls).toEqual(["of default", "revision", "cancelCall"]);
	});

	it.each([true, false])(
		"has every tool call answered with the refusal's words (declaring tasks: %s)",
		async (declare) => {
			const asked = await callTool(
				"ask_question",
				{ questions: [{ question: "Am I let in?" }], project: "edge-test" },
				{ edge, declare },
			);

			expect(asked.error).toBeUndefined();
			expect(withoutMeta(asked.result)).toEqual(REFUSED_CALL);
			// A tool that needs no core is refused the same way.
			const inbox = await callTool("open_inbox", {}, { edge, declare });
			expect(withoutMeta(inbox.result)).toEqual(REFUSED_CALL);
			expect(calls).toEqual([]);
		},
	);

	it("has its tool call answered with the refusal's words by a client of the 2025 handshake", async () => {
		const client = await connect({ edge, mode: "legacy" });

		const result = await client.callTool({
			name: "ask_question",
			arguments: { questions: [{ question: "Am I let in, the old way?" }], project: "edge-test" },
		});

		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe(agentRefusal(SUBSCRIBE));
		await client.close();
		expect(calls).toEqual([]);
	});

	it("still follows a task it opened before it was turned away", async () => {
		const following = refusing(SUBSCRIBE);

		const outcome = await core().askQuestion(
			OWNER,
			{
				questions: [{ question: "Opened while let in?" }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (outcome.outcome !== "started") {
			throw new Error(`The question was ${outcome.outcome}.`);
		}

		const taskId = `ask_question:${outcome.taskId}`;
		const followed = await rpc("tasks/get", { taskId }, { edge: following.edge });
		expect(followed.error).toBeUndefined();
		expect(followed.result).toMatchObject({ taskId, status: "working" });
		expect(following.calls).toEqual(["of default", "revision", "followTask"]);
	});
});

describe("a refusal", () => {
	it("tells REST and the event socket when to try again, when it says", async () => {
		const { edge, calls } = refusing({
			status: 429,
			code: "rate_limited",
			message: "Slow down.",
			retryAfterSeconds: 5,
		});

		const snapshot = await api("/snapshot", { edge });
		expect(snapshot.status).toBe(429);
		expect(snapshot.headers.get("Retry-After")).toBe("5");
		expect(await snapshot.json()).toEqual({ code: "rate_limited", message: "Slow down." });

		const events = await api("/events", {
			edge,
			headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
		});

		expect(events.status).toBe(429);
		expect(events.headers.get("Retry-After")).toBe("5");
		expect(calls).toEqual([]);
	});

	it("rounds a fraction of a second up, since `Retry-After` takes whole seconds", async () => {
		const { edge } = refusing({ ...SUBSCRIBE, status: 429, retryAfterSeconds: 0.2 });
		expect((await api("/snapshot", { edge })).headers.get("Retry-After")).toBe("1");
	});
});

describe("admission", () => {
	it("reads the verified token's claims, turning one token away and letting another in", async () => {
		const seen: Array<unknown> = [];

		const overPlan: Admit = async ({ claims }) => {
			seen.push(claims["plan"]);

			return claims["plan"] === "over" ? SUBSCRIBE : undefined;
		};

		const { edge, token } = await jwtDeployment({ admit: () => overPlan });
		const over = await token({ plan: "over" });
		const free = await token({ plan: "free" });

		const refused = await api("/snapshot", { edge, token: over });
		expect(refused.status).toBe(402);
		expect(await refused.json()).toEqual({ code: SUBSCRIBE.code, message: SUBSCRIBE.message });
		expect((await api("/snapshot", { edge, token: free })).status).toBe(200);

		const refusedTool = await callTool("open_inbox", {}, { edge, token: over });
		expect(withoutMeta(refusedTool.result)).toEqual(REFUSED_CALL);
		const admittedTool = await callTool("open_inbox", {}, { edge, token: free });
		expect(admittedTool.result).toMatchObject({
			content: [{ type: "text", text: expect.stringMatching(/^https:\/\//) }],
		});
		expect(admittedTool.result).not.toHaveProperty("isError");

		// Once for each request, on every surface.
		expect(seen).toEqual(["over", "free", "over", "free"]);
	});
});

/** A refusal of new asks only, as a deployment answers an agent with none left. */
const NEW_ASKS: Refusal = { status: 402, code: "plan.subscribe", kind: "new asks", message: "M" };

/** What a refused tool call answers: the refusal as an agent reads it, exactly, as a tool error. */
const answeredWith = (refusal: Refusal) => ({
	resultType: "complete",
	isError: true,
	content: [{ type: "text", text: agentRefusal(refusal) }],
});

/** The operations that open a new ask: the ones the edge's task tools list as opening one. */
const NEW_ASK_OPERATIONS = OPENING_OPERATIONS;

/** An operation that opens an ask. */
type Opening = (typeof NEW_ASK_OPERATIONS)[number];

/** A valid call of each operation that opens an ask, in `project`. Another such operation needs one. */
const openingInputs = (project: string) =>
	({
		ask_question: { questions: [{ question: "May I ask?" }], project },
		request_review: {
			title: "May I show you?",
			content: [{ type: "markdown", text: "This." }],
			project,
		},
		request_action: { title: "Grant me access", steps: "Settings, then Members.", project },
		send_update: { title: "May I tell you?", body: "Something.", project },
	}) satisfies { readonly [K in Opening]: JsonObject };

/** The method and path the API serves an operation at, as the contract's document says. */
const routeOf = (operationId: string) => {
	// SAFETY: the contract's OpenAPI document holds each path as an item of operations by method,
	// each naming its operationId; the item's other fields are read past, as none names one.
	const paths = openApiDocument.paths as Record<
		string,
		Record<string, { readonly operationId?: string }>
	>;

	for (const [path, item] of Object.entries(paths)) {
		for (const [method, operation] of Object.entries(item)) {
			if (operation.operationId === operationId) {
				return { method: method.toUpperCase(), path };
			}
		}
	}

	throw new Error(`The contract serves ${operationId} at no route.`);
};

/**
 * Each operation that opens an ask, from the task tools' own list: its tool, its route, and a valid
 * call of it in `project`.
 */
const openings = (project: string) => {
	const inputs = openingInputs(project);

	return NEW_ASK_OPERATIONS.map((tool) => [tool, routeOf(tool), inputs[tool]] as const);
};

/** A deployment let in, whose blocking calls wait only a moment for the person. */
const impatient = () =>
	deploy({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }) });

/** What a blocking `ask_question` whose wait ran out is told, of the ask `askId` asking `question`. */
const callAgain = (questionText: string, askId: string) =>
	`No reply yet: question "${questionText}" (${askId}).\nNext: ask_question again with the same arguments, to keep waiting. It rejoins this ask.`;

/** A valid call of every other tool. */
const OTHER_TOOLS = [
	["update_ask", { askId: "missing", message: "Hello?" }],
	["close_ask", { askId: "missing", reason: "Stale." }],
	["search_asks", { query: "anything" }],
	["read_ask", { askId: "missing" }],
	["open_inbox", {}],
	["create_upload", { contentType: "image/png" }],
	["submit_feedback", { message: "The inbox lost a reply.", type: "bug", impact: "blocked" }],
] as const;

/** The inbox's address, which tells the plugin whether new asks are taken. */
const INBOX_ROUTE = "/agent/inbox";

/**
 * Every other route a gate guards, each with a request that changes nothing another request here
 * reads, so a caller let in and a refused one can each make it in turn.
 */
const OTHER_ROUTES: ReadonlyArray<readonly [string, RequestInit]> = [
	["/whoami", {}],
	["/events/tickets?feed=own", { method: "POST" }],
	["/snapshot", {}],
	["/asks", {}],
	["/asks/missing", {}],
	["/asks/missing/reply", json({ outcome: "dismissed" })],
	["/files/missing", {}],
	["/agent/moves", json({ askId: "missing", message: "Hello?" }, "PUT")],
	["/agent/closes", json({ askId: "missing", reason: "Stale." }, "PUT")],
	["/agent/asks?query=anything", {}],
	["/agent/asks/missing", {}],
	[INBOX_ROUTE, {}],
	["/agent/uploads", json({ contentType: "image/png" })],
	["/agent/feedback", json({ message: "The inbox lost a reply.", type: "bug", impact: "blocked" })],
];

/** The event socket's upgrade, as a client sending its token as a header asks for it. */
const UPGRADE = { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" } };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** Every ask in the owner's space, open or recently closed, by id. */
const asksNow = async () => {
	const { body } = ok(await core().Snapshots_read(OWNER, {}));

	return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
};

/** The asks in the owner's space, open or recently closed, opened in `project`. */
const asksIn = async (project: string) => {
	const { body } = ok(await core().Snapshots_read(OWNER, {}));

	return [...body.open, ...body.recent].filter((ask) => ask.project === project);
};

/** The ask a question opened in `project`, by its id. */
const askIdIn = async (project: string): Promise<string> => {
	const [ask, ...more] = await asksIn(project);

	if (ask === undefined || more.length > 0) {
		throw new Error(`Not one ask in ${project}.`);
	}

	return ask.id;
};

const decided = (decision: JsonObject) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

describe('a refusal of "new asks"', () => {
	it("answers a new ask_question, request_review, request_action or send_update with its message, and makes no ask", async () => {
		const { edge } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		const before = await asksNow();

		for (const [tool, , input] of openings(project)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await callTool(tool, input, { edge, declare: false });
			expect(answer.error, tool).toBeUndefined();
			expect(withoutMeta(answer.result), tool).toEqual(answeredWith(NEW_ASKS));
		}

		// A client of the 2025 handshake is answered the same.
		const client = await connect({ edge, mode: "legacy" });

		const legacy = await client.callTool({
			name: "ask_question",
			arguments: openingInputs(project).ask_question,
		});

		await client.close();
		expect(legacy.isError).toBe(true);
		expect(textOf(legacy)).toBe(agentRefusal(NEW_ASKS));
		expect(await asksNow()).toEqual(before);
		expect(await asksIn(project)).toEqual([]);
	});

	it("answers a task-capable client's new ask at once with its message, never as a task", async () => {
		const { edge } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		const before = await asksNow();

		for (const [tool, , input] of openings(project)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await callTool(tool, input, { edge, declare: true });
			expect(answer.error, tool).toBeUndefined();
			expect(answer.result, tool).not.toHaveProperty("taskId");
			expect(withoutMeta(answer.result), tool).toEqual(answeredWith(NEW_ASKS));
		}

		expect(await asksNow()).toEqual(before);
		expect(await asksIn(project)).toEqual([]);
	});

	it("lets a blocking ask_question whose wait ran out rejoin its ask, and brings the person's reply", async () => {
		const project = crypto.randomUUID();
		const asked = "Still waiting at the wall?";
		const input = { questions: [{ question: asked }], project };
		// Let in, the call waits its budget and is told to call again.
		const first = await callTool("ask_question", input, { edge: impatient(), declare: false });
		const waited = { askId: await askIdIn(project) };
		expect(textOf(first.result ?? {})).toBe(callAgain(asked, waited.askId));

		// Refused new asks, the same call rejoins the ask and waits for the person.
		const { edge } = refusing(NEW_ASKS);
		const again = callTool("ask_question", input, { edge, declare: false });
		await opened((ask) => ask.id === waited.askId && ask.waiting);
		await reply(waited.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Yes" }],
		});
		const answered = await again;
		expect(answered.result?.["isError"]).toBeUndefined();
		expect(textOf(answered.result ?? {})).toBe(
			`Answered: question "${asked}" (${waited.askId}).\nQuestion 1. They wrote: "Yes"`,
		);
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([waited.askId]);
	});

	it("lets a blocking call over HTTP whose wait ran out rejoin its ask, and brings the person's reply", async () => {
		const project = crypto.randomUUID();
		const asked = "Still waiting at the wall, over HTTP?";
		const input = { questions: [{ question: asked }], project };
		const first = await api("/agent/questions", { ...json(input, "PUT"), edge: impatient() });
		expect(first.status).toBe(200);
		const waited: { readonly askId: string } = await first.json();
		expect(waited).toEqual({
			askId: waited.askId,
			reply: null,
			message: callAgain(asked, waited.askId),
		});

		const { edge } = refusing(NEW_ASKS);
		const again = api("/agent/questions", { ...json(input, "PUT"), edge });
		await opened((ask) => ask.id === waited.askId && ask.waiting);
		await reply(waited.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Yes" }],
		});
		const answered = await again;
		expect(answered.status).toBe(200);
		expect(await answered.json()).toEqual({
			askId: waited.askId,
			reply: {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Yes" }],
			},
			message: `Answered: question "${asked}" (${waited.askId}).\nQuestion 1. They wrote: "Yes"`,
		});
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([waited.askId]);
	});

	it("answers a task-capable client's move that hands its ask back, and its call that rejoins one, with a task at once", async () => {
		const { edge } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		const input = { questions: [{ question: "Keep the cache at the wall?" }], project };
		const started = await callTool("ask_question", input, {});
		expect(started.result).toMatchObject({ resultType: "task" });
		const askId = await askIdIn(project);

		const rejoined = await callTool("ask_question", input, { edge, declare: true });
		expect(rejoined.result).toMatchObject({ resultType: "task" });
		expect(rejoined.result?.["taskId"]).toBe(started.result?.["taskId"]);

		await reply(askId, { outcome: "follow_up", question: "Which cache?" });

		const moved = await callTool(
			"update_ask",
			{ askId, message: "The build cache." },
			{ edge, declare: true },
		);

		expect(moved.result).toMatchObject({ resultType: "task" });
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([askId]);
	});

	it("lets the next round of a review the person asked changes on through, as update_ask", async () => {
		const project = crypto.randomUUID();
		const content = [{ type: "markdown" as const, text: "Ask anything." }];

		const reviewed = await core().requestReview(
			OWNER,
			{
				title: "Before the wall",
				content,
				project,
			},
			undefined,
			undefined,
			undefined,
		);

		if (reviewed.outcome !== "started") {
			throw new Error(`The review was ${reviewed.outcome}.`);
		}

		await reply(reviewed.askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, quote: "anything" }, text: "warmer" }],
		});

		const { edge } = refusing(NEW_ASKS, {
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }),
		});

		const next = await callTool(
			"update_ask",
			{
				askId: reviewed.askId,
				content: [{ type: "markdown", text: "Ask us anything." }],
				notes: [{ id: "n1", done: true }],
			},
			{ edge, declare: false },
		);

		expect(next.result?.["isError"]).toBeUndefined();
		expect(textOf(next.result ?? {})).toMatch(/^No reply yet: review "Before the wall" /);
		expect(await asksIn(project)).toMatchObject([{ id: reviewed.askId, version: 2 }]);

		// A new review is a new ask, which the wall refuses.
		const fresh = await callTool(
			"request_review",
			{ title: "After the wall", content, project },
			{ edge, declare: false },
		);

		expect(withoutMeta(fresh.result)).toEqual(answeredWith(NEW_ASKS));
		expect(await asksIn(project)).toHaveLength(1);
	});

	it.each([true, false])(
		"gives review_plan's first round and ask_permission no decision, so Claude Code's own prompt shows, and permission_denied nothing, and opens nothing (declaring tasks: %s)",
		async (declare) => {
			const { edge } = refusing(NEW_ASKS);
			const project = crypto.randomUUID();
			const session = crypto.randomUUID();
			const cwd = `/Users/ada/${project}`;
			const reason = "[Destructive or Unwanted Actions]";

			const hooks = [
				["review_plan", { plan: "# Plan\n\nPast the wall.", planFile: "/p.md", session, cwd }],
				["ask_permission", { tool: "Bash", input: '{"command":"ls"}', session, cwd }],
				["permission_denied", { tool: "Bash", input: '{"command":"ls"}', reason, session, cwd }],
			] as const;

			for (const [tool, input] of hooks) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const answer = await callTool(tool, input, { edge, declare });
				expect(answer.error, tool).toBeUndefined();
				expect(withoutMeta(answer.result), tool).toEqual({
					resultType: "complete",
					content: [{ type: "text", text: "" }],
				});
			}

			// Over HTTP the same: no decision, as text.
			const planned = await api("/agent/plans", { ...json(hooks[0][1], "PUT"), edge });
			expect(planned.status).toBe(200);
			expect(planned.headers.get("Content-Type")).toMatch(/^text\/plain/);
			expect(await planned.text()).toBe("");
			const denied = await api("/agent/denials", { ...json(hooks[2][1], "PUT"), edge });
			expect(denied.status).toBe(200);
			expect(await denied.text()).toBe("");
			expect(await asksIn(project)).toEqual([]);
		},
	);

	it("serves an auto-mode block told before the wall again, rejoining its update, which opens nothing", async () => {
		const project = crypto.randomUUID();

		const input = {
			tool: "Bash",
			input: JSON.stringify({ command: `rm -rf ${project}` }),
			reason: "[Destructive or Unwanted Actions]",
			session: crypto.randomUUID(),
			cwd: `/Users/ada/${project}`,
		};

		const first = await callTool("permission_denied", input, { declare: false });
		const askId = await askIdIn(project);
		const sent = `Sent: update "Auto mode blocked: Bash" (${askId}).`;
		expect(textOf(first.result ?? {})).toBe(sent);

		const { edge } = refusing(NEW_ASKS);
		const again = await callTool("permission_denied", input, { edge, declare: false });
		expect(again.result?.["isError"]).toBeUndefined();
		expect(textOf(again.result ?? {})).toBe(sent);
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([askId]);
	});

	it("serves a rejoin of a permission prompt asked before the wall, which opens nothing", async () => {
		const project = crypto.randomUUID();

		const input = {
			tool: "Bash",
			input: JSON.stringify({ command: `echo ${project}` }),
			session: crypto.randomUUID(),
			cwd: `/Users/ada/${project}`,
		};

		const first = await callTool("ask_permission", input, { edge: impatient(), declare: false });
		expect(textOf(first.result ?? {})).toBe(
			decided({
				behavior: "deny",
				message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
			}),
		);
		const askId = await askIdIn(project);

		const { edge } = refusing(NEW_ASKS);
		const again = callTool("ask_permission", input, { edge, declare: false });
		await opened((ask) => ask.id === askId && ask.waiting);
		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		expect(textOf((await again).result ?? {})).toBe(decided({ behavior: "allow" }));
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([askId]);
	});

	it("serves a later round of a plan's review opened before the wall", async () => {
		const project = crypto.randomUUID();

		const input = {
			plan: "# Plan: before the wall\n\nOne step.",
			planFile: "/p.md",
			session: crypto.randomUUID(),
			cwd: `/Users/ada/${project}`,
		};

		// Waiting as long as a deployment lets it, so the reply reaches it however slowly it is found.
		const first = callTool("review_plan", input, { declare: false });
		const askId = (await opened((ask) => ask.project === project)).id;
		await reply(askId, { outcome: "changes_requested", version: 1, comment: "Two steps." });
		expect(textOf((await first).result ?? {})).toContain("Changes requested");

		const { edge } = refusing(NEW_ASKS, {
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }),
		});

		const next = await callTool(
			"review_plan",
			{ ...input, plan: "# Plan: past the wall\n\nTwo steps." },
			{ edge, declare: false },
		);

		expect(next.result?.["isError"]).toBeUndefined();
		expect(textOf(next.result ?? {})).toBe(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PermissionRequest",
					decision: {
						behavior: "deny",
						message: "The plan is waiting in Loopback. Call ExitPlanMode again to keep waiting.",
					},
				},
			}),
		);
		expect(await asksIn(project)).toMatchObject([{ id: askId, version: 2 }]);
	});

	it("lists the same tools, with the same schemas, as a caller let in", async () => {
		const { edge } = refusing(NEW_ASKS);
		const refused = await connect({ edge });
		const admitted = await connect();
		const [listed, expected] = await Promise.all([refused.listTools(), admitted.listTools()]);
		await Promise.all([refused.close(), admitted.close()]);
		expect(listed.tools).toEqual(expected.tools);
	});

	it("lets update_ask, close_ask, create_upload, search_asks and read_ask through to the core, a review's next round among them", async () => {
		const { edge, calls } = refusing(NEW_ASKS);

		// A question the person asked something back on, before the wall.
		const askId = await question("Go on past the wall?");
		await reply(askId, { outcome: "follow_up", question: "Which wall?" });

		const answering = callTool(
			"update_ask",
			{ askId, message: "The free asks'." },
			{ edge, declare: false },
		);

		await opened((ask) => ask.id === askId && ask.status === "awaiting_human");
		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"], text: "Go on" }],
		});
		expect(textOf((await answering).result ?? {})).toBe(
			`Answered: question "Go on past the wall?" (${askId}).\nQuestion 1: "Yes". They wrote: "Go on"`,
		);

		// A review the person asked changes on before the wall: its next round is a move, not an ask.
		const review = await core().requestReview(
			OWNER,
			{
				title: "Past the wall",
				content: [{ type: "markdown", text: "One wall." }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (review.outcome !== "started") {
			throw new Error(`The review was ${review.outcome}.`);
		}

		await reply(review.askId, { outcome: "changes_requested", version: 1, comment: "Two." });

		const revising = callTool(
			"update_ask",
			{ askId: review.askId, content: [{ type: "markdown", text: "Two walls." }] },
			{ edge, declare: false },
		);

		await opened((ask) => ask.id === review.askId && ask.status === "awaiting_human");
		await reply(review.askId, { outcome: "approved", version: 2 });
		expect(textOf((await revising).result ?? {})).toBe(
			`Approved: review "Past the wall" (${review.askId}), round 2.`,
		);

		const issued = await callTool("create_upload", { contentType: "image/png" }, { edge });
		expect(textOf(issued.result ?? {})).toContain(`${ORIGIN}/api/v1/uploads/`);

		// An ask opened before the wall, closed after it.
		const stale = await question("Close me past the wall?");
		const closed = await callTool("close_ask", { askId: stale, reason: "Overtaken." }, { edge });
		expect(textOf(closed.result ?? {})).toBe(
			`Closed question "Close me past the wall?" (${stale}).`,
		);

		// What the person already said, and one ask in full, are read past the wall too.
		const found = await callTool("search_asks", { query: "close me past the wall" }, { edge });
		expect(textOf(found.result ?? {})).toContain(`${stale} · question · edge-test · `);
		const read = await callTool("read_ask", { askId: stale }, { edge });
		expect(textOf(read.result ?? {})).toContain(`question "Close me past the wall?" (${stale})`);

		expect(calls).toEqual(
			expect.arrayContaining(["updateAsk", "closeAsk", "createUpload", "searchAsks", "readAsk"]),
		);
	});

	it("passes a 2025-era client's cancel of a call on to the core, as a call that rejoined its ask waits", async () => {
		const { edge, calls } = refusing(NEW_ASKS);
		const cancelled = await cancelOf2025(edge);
		expect(cancelled.status).toBe(202);
		expect(calls).toEqual(["of default", "revision", "cancelCall"]);
	});

	it("lets tasks/get follow a task opened before the refusal to the person's reply", async () => {
		const { edge, calls } = refusing(NEW_ASKS);

		const outcome = await core().askQuestion(
			OWNER,
			{
				questions: [{ question: "Opened before the wall?" }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (outcome.outcome !== "started") {
			throw new Error(`The question was ${outcome.outcome}.`);
		}

		const taskId = `ask_question:${outcome.taskId}`;

		const working = await rpc("tasks/get", { taskId }, { edge });
		expect(working.error).toBeUndefined();
		expect(working.result).toMatchObject({ taskId, status: "working" });

		await reply(outcome.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Yes" }],
		});
		const done = await rpc("tasks/get", { taskId }, { edge });
		expect(done.error).toBeUndefined();
		expect(done.result).toMatchObject({ taskId, status: "completed" });
		// SAFETY: a completed task's result is the tool's result, a JSON object, whose content the
		// test reads as the blocks it holds.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the task's result is read as this shape: checking it would add a refusal the test doesn't make today
		const result = done.result?.["result"] as { readonly content?: unknown };
		expect(textOf(result)).toBe(
			`Answered: question "Opened before the wall?" (${outcome.askId}).\nQuestion 1. They wrote: "Yes"`,
		);
		expect(calls.filter((call) => call === "followTask")).toHaveLength(2);
	});

	it("refuses no HTTP route but those that open an ask and the inbox's: a snapshot, a reply and an upload answer as unrefused", async () => {
		const { edge } = refusing(NEW_ASKS);

		const snapshot = await api("/snapshot", { edge });
		expect(snapshot.status).toBe(200);

		const askId = await question("Answered past the wall?");

		const replied = await api(`/asks/${askId}/reply?owner=owner`, {
			...json({ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Yes"] }] }),
			edge,
		});

		expect(replied.status).toBe(200);

		const issued = issuedUpload(await core().createUpload(OWNER, "image/png"));

		const stored = await fetchEdge(
			`${ORIGIN}${uploadPath({ workspace: "default", storeRef: issued.storeRef, token: issued.token })}`,
			{
				method: "PUT",
				body: PNG,
				// Sent straight to another deployment's `fetch`, a body carries no length of its own.
				headers: { "Content-Type": "image/png", "Content-Length": String(PNG.byteLength) },
			},
			edge,
		);

		expect(stored.status).toBe(201);

		const events = await api("/events?feed=own", { ...UPGRADE, edge });
		expect(events.status).toBe(101);
		events.webSocket?.accept();
		events.webSocket?.close();

		const inbox = await api(INBOX_ROUTE, { edge });
		expect(inbox.status).toBe(402);
		expect(await inbox.json()).toEqual({ code: "plan.subscribe", message: "M" });

		// Every other route answers as it answers a caller let in.
		for (const [path, init] of OTHER_ROUTES.filter(([route]) => route !== INBOX_ROUTE)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(path, { ...init, edge });
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const admitted = await api(path, init);
			expect(refused.status, path).not.toBe(402);
			expect(refused.status, path).toBe(admitted.status);
		}
	});

	it("answers a new ask on the routes that open one with its problem, at its status, and makes no ask", async () => {
		const { edge } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		const before = await asksNow();

		for (const [, { method, path }, input] of openings(project)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(path, { ...json(input, method), edge });
			expect(refused.status, path).toBe(402);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json(), path).toEqual({ code: "plan.subscribe", message: "M" });
		}

		expect(await asksNow()).toEqual(before);
		expect(await asksIn(project)).toEqual([]);
	});
});

/**
 * A meter's opening call as a deployment writes its own wrapper: every argument named and passed
 * on, the mode included, and each outcome seen.
 */
const forwardingAsk =
	(metered: CoreRpc, seen: Array<string>): CoreRpc["askQuestion"] =>
	async (caller, input, client, wait, mode) => {
		const outcome = await metered.askQuestion(caller, input, client, wait, mode);
		seen.push(outcome.outcome);

		return outcome;
	};

describe("a meter", () => {
	it("that passes every argument on keeps a refusal of new asks, and sees the ask not opened", async () => {
		const seen: Array<string> = [];

		const meter: Meter = (metered) =>
			new Proxy(metered, {
				get: (target, name) => {
					if (name === "askQuestion") {
						return forwardingAsk(target, seen);
					}

					// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
					const value: unknown = Reflect.get(target, name);

					return value;
				},
			});

		const { edge } = refusing(NEW_ASKS, { meter: () => meter });
		const project = crypto.randomUUID();

		const answer = await callTool("ask_question", openingInputs(project).ask_question, {
			edge,
			declare: false,
		});

		expect(withoutMeta(answer.result)).toEqual(answeredWith(NEW_ASKS));
		expect(seen).toEqual(["not_opened"]);
		expect(await asksIn(project)).toEqual([]);
	});
});

describe("a refusal without a kind", () => {
	it.each<Refusal>([SUBSCRIBE, { ...SUBSCRIBE, kind: "all" }])(
		"still refuses every tool call and every route (kind: $kind)",
		async (refusal) => {
			const { edge, calls } = refusing(refusal);
			const project = crypto.randomUUID();

			for (const declare of [true, false]) {
				for (const [tool, , input] of openings(project)) {
					// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
					const answer = await callTool(tool, input, { edge, declare });
					expect(withoutMeta(answer.result), tool).toEqual(answeredWith(refusal));
				}

				for (const [tool, input] of OTHER_TOOLS) {
					// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
					const answer = await callTool(tool, input, { edge, declare });
					expect(withoutMeta(answer.result), tool).toEqual(answeredWith(refusal));
				}
			}

			const routes: ReadonlyArray<readonly [string, RequestInit]> = [
				...openings(project).map(
					([, { method, path }, input]) => [path, json(input, method)] as const,
				),
				...OTHER_ROUTES,
				["/events", UPGRADE],
			];

			for (const [path, init] of routes) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const refused = await api(path, { ...init, edge });
				expect(refused.status, path).toBe(refusal.status);
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				expect(await refused.json(), path).toEqual({
					code: refusal.code,
					message: refusal.message,
				});
			}

			expect(calls).toEqual([]);
			expect(await asksIn(project)).toEqual([]);
		},
	);
});

/** The wall a hosted plan's weekly limit puts up: new asks refused, with words for the person. */
const WALL: Refusal = {
	status: 429,
	code: "plan.limit",
	kind: "new asks",
	message: "This week's asks are used up. Loopback opens new ones on Monday.",
};

/** A Bash call from the plugin's hook before Claude Code's own check, in a project of its own. */
const beforeTheCheck = (command: string, project: string) => ({
	tool: "Bash",
	input: JSON.stringify({ command, description: "Run it" }),
	session: crypto.randomUUID(),
	cwd: `/Users/ada/${project}`,
	event: "PreToolUse",
});

/** PreToolUse's `ask`, with the wall's words as its reason: Claude Code's own prompt decides. */
const ASKED_AT_THE_WALL = JSON.stringify({
	hookSpecificOutput: {
		hookEventName: "PreToolUse",
		permissionDecision: "ask",
		permissionDecisionReason: WALL.message,
	},
});

describe("a walled agent's calls before Claude Code's own check", () => {
	it("answers a command that isn't outward no opinion, on either surface, reaching no core", async () => {
		const { edge, calls } = refusing(WALL);
		const input = beforeTheCheck("git status", crypto.randomUUID());

		for (const declare of [true, false]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await callTool("ask_permission", input, { edge, declare });
			expect(withoutMeta(answer.result)).toEqual({
				resultType: "complete",
				content: [{ type: "text", text: "" }],
			});
		}

		const routed = await api("/agent/permissions", { ...json(input, "PUT"), edge });
		expect(routed.status).toBe(200);
		expect(await routed.text()).toBe("");
		expect(calls).toEqual([]);
	});

	it("answers an outward command it can only open a new prompt for ask, with the wall's words, at once, opening nothing", async () => {
		const { edge } = refusing(WALL);
		const project = crypto.randomUUID();
		const input = beforeTheCheck("git push origin main", project);

		for (const declare of [true, false]) {
			const started = Date.now();
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await callTool("ask_permission", input, { edge, declare });
			expect(Date.now() - started).toBeLessThan(3000);
			expect(answer.result?.["isError"]).toBeUndefined();
			expect(textOf(answer.result ?? {})).toBe(ASKED_AT_THE_WALL);
		}

		const routed = await api("/agent/permissions", { ...json(input, "PUT"), edge });
		expect(routed.status).toBe(200);
		expect(await routed.text()).toBe(ASKED_AT_THE_WALL);
		expect(await asksIn(project)).toEqual([]);
	});

	it("hands the person's decision on a prompt put to them before the wall to the call made again", async () => {
		const project = crypto.randomUUID();
		const input = beforeTheCheck("git push origin main", project);
		await callTool("ask_permission", input, { declare: false });
		const askId = await askIdIn(project);

		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});

		const { edge } = refusing(WALL);
		const again = await callTool("ask_permission", input, { edge, declare: false });

		expect(textOf(again.result ?? {})).toBe(
			JSON.stringify({
				hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
			}),
		);
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([askId]);
	});

	it("still gives a PermissionRequest that would open a new prompt no decision", async () => {
		const { edge } = refusing(WALL);
		const project = crypto.randomUUID();

		const input = {
			...beforeTheCheck("git push origin main", project),
			event: "PermissionRequest",
		};

		const answer = await callTool("ask_permission", input, { edge, declare: false });
		expect(textOf(answer.result ?? {})).toBe("");
		expect(await asksIn(project)).toEqual([]);
	});
});

/** PreToolUse's `ask`, with `message` as its reason: Claude Code's own prompt decides, saying why. */
const askedWith = (message: string) =>
	JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "ask",
			permissionDecisionReason: message,
		},
	});

/** The calls of the hooks that put a decision to the person, in `project`. */
const deciding = (project: string) => {
	const session = crypto.randomUUID();
	const cwd = `/Users/ada/${project}`;

	return {
		plan: { plan: "# Plan\n\nPast the wall.", planFile: "/p.md", session, cwd },
		permission: { tool: "Bash", input: '{"command":"ls"}', session, cwd },
		ordinary: beforeTheCheck("git status", project),
		outward: beforeTheCheck("git push origin main", project),
	};
};

describe("a refusal of all, to the hooks' calls", () => {
	/** The refusals of all: one without a kind, and one that names it. */
	const ALL: ReadonlyArray<Refusal> = [SUBSCRIBE, { ...SUBSCRIBE, kind: "all" }];

	it.each(ALL)(
		"gives review_plan's first round and ask_permission no decision, as a refusal of new asks does, on either surface, and opens nothing (kind: $kind)",
		async (refusal) => {
			const { edge } = refusing(refusal);
			const project = crypto.randomUUID();
			const { plan, permission, ordinary, outward } = deciding(project);

			const none = [
				["review_plan", "/agent/plans", plan],
				["ask_permission", "/agent/permissions", permission],
				["ask_permission", "/agent/permissions", ordinary],
			] as const;

			for (const declare of [true, false]) {
				for (const [tool, , input] of none) {
					// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
					const answer = await callTool(tool, input, { edge, declare });
					expect(answer.error, tool).toBeUndefined();
					expect(withoutMeta(answer.result), tool).toEqual({
						resultType: "complete",
						content: [{ type: "text", text: "" }],
					});
				}

				// An outward command before Claude Code's own check: `ask`, with the wall's words.
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const asked = await callTool("ask_permission", outward, { edge, declare });
				expect(asked.result?.["isError"]).toBeUndefined();
				expect(textOf(asked.result ?? {})).toBe(askedWith(refusal.message));
			}

			// Over HTTP the same: no decision, as text.
			for (const [, path, input] of none) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const routed = await api(path, { ...json(input, "PUT"), edge });
				expect(routed.status, path).toBe(200);
				expect(routed.headers.get("Content-Type"), path).toMatch(/^text\/plain/);
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				expect(await routed.text(), path).toBe("");
			}

			const routed = await api("/agent/permissions", { ...json(outward, "PUT"), edge });
			expect(routed.status).toBe(200);
			expect(await routed.text()).toBe(askedWith(refusal.message));
			expect(await asksIn(project)).toEqual([]);
		},
	);

	it.each(ALL)(
		"lists the same tools, with the same schemas, as a caller let in (kind: $kind)",
		async (refusal) => {
			const { edge } = refusing(refusal);
			const refused = await connect({ edge });
			const admitted = await connect();
			const [listed, expected] = await Promise.all([refused.listTools(), admitted.listTools()]);
			await Promise.all([refused.close(), admitted.close()]);
			expect(listed.tools).toEqual(expected.tools);
		},
	);

	it("hands the person's decision on a prompt put to them before the wall to the call made again, as a refusal of new asks does", async () => {
		const project = crypto.randomUUID();
		const input = beforeTheCheck("git push origin main", project);
		await callTool("ask_permission", input, { declare: false });
		const askId = await askIdIn(project);

		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});

		const { edge } = refusing({ ...SUBSCRIBE, kind: "all" });
		const again = await callTool("ask_permission", input, { edge, declare: false });

		expect(textOf(again.result ?? {})).toBe(
			JSON.stringify({
				hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
			}),
		);
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([askId]);
	});

	it.each(ALL)(
		"answers permission_denied, terminal_answered and session_project with nothing, on either surface, storing nothing and reaching no core (kind: $kind)",
		async (refusal) => {
			const project = crypto.randomUUID();
			const { permission } = deciding(project);

			// A prompt put to the person before the wall, which a turn's end would close.
			const before = await callTool("ask_permission", permission, {
				edge: impatient(),
				declare: false,
			});

			expect(before.result?.["isError"]).toBeUndefined();
			const askId = await askIdIn(project);

			const { edge, calls } = refusing(refusal);
			const reason = "[Destructive or Unwanted Actions]";
			const blocked = { ...permission, input: '{"command":"rm -rf build"}', reason };
			const ended = { event: "turn", session: permission.session };
			const named = { v: 1, session: permission.session, project };

			const telling = [
				["permission_denied", "/agent/denials", blocked],
				["terminal_answered", "/agent/terminal", ended],
				["session_project", "/agent/projects", named],
			] as const;

			for (const declare of [true, false]) {
				for (const [tool, , input] of telling) {
					// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
					const answer = await callTool(tool, input, { edge, declare });
					expect(answer.error, tool).toBeUndefined();
					expect(withoutMeta(answer.result), tool).toEqual({
						resultType: "complete",
						content: [{ type: "text", text: "" }],
					});
				}
			}

			for (const [, path, input] of telling) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const routed = await api(path, { ...json(input, "PUT"), edge });
				expect(routed.status, path).toBe(200);
				expect(routed.headers.get("Content-Type"), path).toMatch(/^text\/plain/);
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				expect(await routed.text(), path).toBe("");
			}

			// No update told of the block, and the prompt the turn's end would have closed is open.
			expect(calls).toEqual([]);
			expect(await asksIn(project)).toMatchObject([{ id: askId, status: "awaiting_human" }]);
		},
	);

	it.each(ALL)(
		"keeps the wall's words for every other call, a read, update_ask and a move among them, reaching no core (kind: $kind)",
		async (refusal) => {
			const { edge, calls } = refusing(refusal);

			const others = [
				["read_ask", { askId: "missing" }],
				["update_ask", { askId: "missing", message: "Hello?" }],
				["close_ask", { askId: "missing", reason: "Stale." }],
			] as const;

			for (const declare of [true, false]) {
				for (const [tool, input] of others) {
					// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
					const answer = await callTool(tool, input, { edge, declare });
					expect(withoutMeta(answer.result), tool).toEqual(answeredWith(refusal));
				}
			}

			const routes: ReadonlyArray<readonly [string, RequestInit]> = [
				["/agent/asks/missing", {}],
				["/agent/moves", json({ askId: "missing", message: "Hello?" }, "PUT")],
				["/agent/closes", json({ askId: "missing", reason: "Stale." }, "PUT")],
			];

			for (const [path, init] of routes) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const refused = await api(path, { ...init, edge });
				expect(refused.status, path).toBe(refusal.status);
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				expect(await refused.json(), path).toEqual({
					code: refusal.code,
					message: refusal.message,
				});
			}

			expect(calls).toEqual([]);
		},
	);
});
