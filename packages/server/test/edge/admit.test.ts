import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../../src/edge/generated/mcp.gen.ts";
import { type Admit, type Refusal, rpcOf, uploadPath } from "../../src/edge/index.ts";
import {
	api,
	callTool,
	connect,
	core,
	counted,
	deploy,
	type Era,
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
	withoutMeta,
} from "./helpers.ts";

/**
 * A deployment's admission turning a caller away, through the edge's real routes. Each surface
 * answers in its own terms: REST and the event socket with the refusal's problem at its status, and
 * MCP by serving the request and answering each tool call with the refusal's words, which the agent
 * reads and passes on to the person. No surface reaches the caller's core for a call it refuses.
 *
 * A refusal of all turns away every call. A refusal of new asks turns away only the calls that open
 * an ask, on either surface, so a conversation already started carries on.
 */

const SUBSCRIBE: Refusal = {
	status: 402,
	code: "plan.subscribe",
	message: "To keep using Loopback, subscribe at https://example.test/billing.",
};

/** A deployment whose admission answers `refusal` to everyone, and every call made on its cores. */
const refusing = (refusal: Refusal) => {
	const calls: string[] = [];
	const edge = deploy({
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

/** What a refused tool call answers: the refusal's message, as a tool error, and nothing else. */
const REFUSED_CALL = {
	resultType: "complete",
	isError: true,
	content: [{ type: "text", text: SUBSCRIBE.message }],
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

	it.each([true, false])(
		"has every tool call answered with the refusal's words (declaring tasks: %s)",
		async (declare) => {
			const asked = await callTool(
				"ask_question",
				{ question: "Am I let in?", project: "edge-test" },
				{ edge, declare },
			);
			expect(asked.error).toBeUndefined();
			expect(withoutMeta(asked.result)).toEqual(REFUSED_CALL);
			// A tool that needs no core, and publishes an output schema, is refused the same way.
			const inbox = await callTool("open_inbox", {}, { edge, declare });
			expect(withoutMeta(inbox.result)).toEqual(REFUSED_CALL);
			expect(calls).toEqual([]);
		},
	);

	it("has its tool call answered with the refusal's words by a client of the 2025 handshake", async () => {
		const client = await connect({ edge, mode: "legacy" });
		const result = await client.callTool({
			name: "ask_question",
			arguments: { question: "Am I let in, the old way?", project: "edge-test" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe(SUBSCRIBE.message);
		await client.close();
		expect(calls).toEqual([]);
	});

	it("still follows a task it opened before it was turned away", async () => {
		const following = refusing(SUBSCRIBE);
		const outcome = await core().askQuestion(OWNER, {
			question: "Opened while let in?",
			project: "edge-test",
		});
		if (outcome.outcome !== "started") throw new Error(`The question was ${outcome.outcome}.`);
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
		const seen: unknown[] = [];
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
		expect(admittedTool.result).toMatchObject({ structuredContent: { url: expect.any(String) } });

		// Once for each request, on every surface.
		expect(seen).toEqual(["over", "free", "over", "free"]);
	});
});

/** A refusal of new asks only, as a deployment answers an agent with none left. */
const NEW_ASKS: Refusal = { status: 402, code: "plan.subscribe", kind: "new asks", message: "M" };

/** What a refused tool call answers: the refusal's message, exactly, as a tool error. */
const answeredWith = (message: string) => ({
	resultType: "complete",
	isError: true,
	content: [{ type: "text", text: message }],
});

/** Each operation that opens an ask: its tool, its route, and a valid call of it, in `project`. */
const openings = (project: string) =>
	[
		["ask_question", "/agent/questions", { question: "May I ask?", project }],
		[
			"request_review",
			"/agent/reviews",
			{ title: "May I show you?", content: [{ type: "markdown", text: "This." }], project },
		],
		[
			"send_briefing",
			"/agent/briefings",
			{
				title: "May I brief you?",
				sections: [{ title: "One", points: [{ title: "First" }] }],
				project,
			},
		],
	] as const;

/** A valid call of every other tool. */
const OTHER_TOOLS = [
	["answer_follow_up", { askId: "missing", answer: "Hello?" }],
	["answer_briefing", { askId: "missing", answers: [{ point: "1", answer: "Hello?" }] }],
	["open_inbox", {}],
	["create_image_upload", { contentType: "image/png" }],
] as const;

/**
 * Every other route a gate guards, each with a request that changes nothing another request here
 * reads, so a caller let in and a refused one can each make it in turn.
 */
const OTHER_ROUTES: readonly (readonly [string, RequestInit])[] = [
	["/whoami", {}],
	["/events/tickets", { method: "POST" }],
	["/snapshot", {}],
	["/asks", {}],
	["/asks/missing", {}],
	["/asks/missing/reply", json({ outcome: "dismissed" })],
	["/files/missing", {}],
	["/agent/follow-ups", json({ askId: "missing", answer: "Hello?" }, "PUT")],
	[
		"/agent/briefing-answers",
		json({ askId: "missing", answers: [{ point: "1", answer: "Hello?" }] }, "PUT"),
	],
	["/agent/inbox", {}],
	["/agent/uploads", json({ contentType: "image/png" })],
];

/** The event socket's upgrade, as a client sending its token as a header asks for it. */
const UPGRADE = { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" } };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** Whether any ask in the owner's space, open or recently closed, was opened in `project`. */
const openedIn = async (project: string) => {
	const { body } = await core().Snapshots_read(OWNER, {});
	return [...body.open, ...body.recent].some((ask) => ask.project === project);
};

describe('a refusal of "new asks"', () => {
	it("answers ask_question, request_review and send_briefing with its message, and opens no ask", async () => {
		const { edge, calls } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		for (const [tool, , input] of openings(project)) {
			const answer = await callTool(tool, input, { edge, declare: false });
			expect(answer.error, tool).toBeUndefined();
			expect(withoutMeta(answer.result), tool).toEqual(answeredWith("M"));
		}
		// A client of the 2025 handshake is answered the same.
		const client = await connect({ edge, mode: "legacy" });
		const legacy = await client.callTool({
			name: "ask_question",
			arguments: openings(project)[0][2],
		});
		await client.close();
		expect(legacy.isError).toBe(true);
		expect(textOf(legacy)).toBe("M");
		expect(calls).toEqual([]);
		expect(await openedIn(project)).toBe(false);
	});

	it("answers a task-capable client's ask_question at once with its message, never as a task", async () => {
		const { edge, calls } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		for (const [tool, , input] of openings(project)) {
			const answer = await callTool(tool, input, { edge, declare: true });
			expect(answer.error, tool).toBeUndefined();
			expect(answer.result, tool).not.toHaveProperty("taskId");
			expect(withoutMeta(answer.result), tool).toEqual(answeredWith("M"));
		}
		expect(calls).toEqual([]);
		expect(await openedIn(project)).toBe(false);
	});

	it("lists the same tools, with the same schemas, as a caller let in", async () => {
		const { edge } = refusing(NEW_ASKS);
		const refused = await connect({ edge });
		const admitted = await connect();
		const [listed, expected] = await Promise.all([refused.listTools(), admitted.listTools()]);
		await Promise.all([refused.close(), admitted.close()]);
		expect(listed.tools).toEqual(expected.tools);
	});

	it("lets answer_follow_up, answer_briefing and create_image_upload through to the core", async () => {
		const { edge, calls } = refusing(NEW_ASKS);

		// A question the person asked something back on, before the wall.
		const askId = await question("Go on past the wall?");
		await reply(askId, { outcome: "follow_up", question: "Which wall?" });
		const answering = callTool("answer_follow_up", { askId, answer: "The free asks'." }, { edge });
		await opened((ask) => ask.id === askId && ask.status === "awaiting_human");
		await reply(askId, { outcome: "answered", selected: ["Yes"], text: "Go on" });
		expect((await answering).result).toMatchObject({
			structuredContent: { askId, reply: { outcome: "answered", selected: ["Yes"] } },
		});

		// A briefing the person replied on, point by point, before the wall.
		const briefing = await core().sendBriefing(OWNER, {
			title: "Past the wall",
			sections: [{ title: "One", points: [{ title: "First" }] }],
			project: "edge-test",
		});
		if (briefing.outcome !== "started") throw new Error(`The briefing was ${briefing.outcome}.`);
		await reply(briefing.askId, { outcome: "responded", points: [{ point: "1", text: "Why?" }] });
		const answeringBriefing = callTool(
			"answer_briefing",
			{ askId: briefing.askId, answers: [{ point: "1", answer: "Because." }] },
			{ edge },
		);
		await opened((ask) => ask.id === briefing.askId && ask.status === "awaiting_human");
		await reply(briefing.askId, { outcome: "responded", points: [{ point: "1", resolved: true }] });
		expect((await answeringBriefing).result).toMatchObject({
			structuredContent: {
				askId: briefing.askId,
				message: expect.stringContaining("every point is resolved"),
			},
		});

		const issued = await callTool("create_image_upload", { contentType: "image/png" }, { edge });
		expect(issued.result).toMatchObject({
			structuredContent: { uploadUrl: expect.stringContaining(`${ORIGIN}/api/v1/uploads/`) },
		});

		expect(calls).toEqual(
			expect.arrayContaining(["answerFollowUp", "answerBriefing", "createUpload"]),
		);
	});

	it("lets tasks/get follow a task opened before the refusal to the person's reply", async () => {
		const { edge, calls } = refusing(NEW_ASKS);
		const outcome = await core().askQuestion(OWNER, {
			question: "Opened before the wall?",
			project: "edge-test",
		});
		if (outcome.outcome !== "started") throw new Error(`The question was ${outcome.outcome}.`);
		const taskId = `ask_question:${outcome.taskId}`;

		const working = await rpc("tasks/get", { taskId }, { edge });
		expect(working.error).toBeUndefined();
		expect(working.result).toMatchObject({ taskId, status: "working" });

		await reply(outcome.askId, { outcome: "answered", selected: [], text: "Yes" });
		const done = await rpc("tasks/get", { taskId }, { edge });
		expect(done.error).toBeUndefined();
		expect(done.result).toMatchObject({ taskId, status: "completed" });
		const result = done.result?.["result"] as { readonly content?: unknown };
		expect(JSON.parse(textOf(result))).toMatchObject({
			askId: outcome.askId,
			reply: { outcome: "answered", text: "Yes" },
		});
		expect(calls.filter((call) => call === "followTask")).toHaveLength(2);
	});

	it("refuses no HTTP route but those that open an ask: a snapshot, a reply and an upload answer as unrefused", async () => {
		const { edge } = refusing(NEW_ASKS);

		const snapshot = await api("/snapshot", { edge });
		expect(snapshot.status).toBe(200);

		const askId = await question("Answered past the wall?");
		const replied = await api(`/asks/${askId}/reply`, {
			...json({ outcome: "answered", selected: ["Yes"] }),
			edge,
		});
		expect(replied.status).toBe(200);

		const issued = await core().createUpload(OWNER, "image/png");
		const stored = await fetchEdge(
			`${ORIGIN}${uploadPath({ workspace: "default", spaceId: issued.spaceId, token: issued.token })}`,
			{
				method: "PUT",
				body: PNG,
				// Sent straight to another deployment's `fetch`, a body carries no length of its own.
				headers: { "Content-Type": "image/png", "Content-Length": String(PNG.byteLength) },
			},
			edge,
		);
		expect(stored.status).toBe(201);

		const events = await api("/events", { ...UPGRADE, edge });
		expect(events.status).toBe(101);
		events.webSocket?.accept();
		events.webSocket?.close();

		// Every other route answers as it answers a caller let in.
		for (const [path, init] of OTHER_ROUTES) {
			const refused = await api(path, { ...init, edge });
			const admitted = await api(path, init);
			expect(refused.status, path).not.toBe(402);
			expect(refused.status, path).toBe(admitted.status);
		}
	});

	it("refuses the routes that open an ask with its problem, at its status, and opens no ask", async () => {
		const { edge, calls } = refusing(NEW_ASKS);
		const project = crypto.randomUUID();
		for (const [, path, input] of openings(project)) {
			const refused = await api(path, { ...json(input, "PUT"), edge });
			expect(refused.status, path).toBe(402);
			expect(await refused.json(), path).toEqual({ code: "plan.subscribe", message: "M" });
		}
		// An address spelled otherwise that reaches the same route is refused as that route.
		const [[, , input]] = openings(project);
		const escaped = await api("/agent/%71uestions", { ...json(input, "PUT"), edge });
		expect(escaped.status).toBe(402);
		expect(calls).toEqual([]);
		expect(await openedIn(project)).toBe(false);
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
					const answer = await callTool(tool, input, { edge, declare });
					expect(withoutMeta(answer.result), tool).toEqual(answeredWith(refusal.message));
				}
				for (const [tool, input] of OTHER_TOOLS) {
					const answer = await callTool(tool, input, { edge, declare });
					expect(withoutMeta(answer.result), tool).toEqual(answeredWith(refusal.message));
				}
			}
			const routes: readonly (readonly [string, RequestInit])[] = [
				...openings(project).map(([, path, input]) => [path, json(input, "PUT")] as const),
				...OTHER_ROUTES,
				["/events", UPGRADE],
			];
			for (const [path, init] of routes) {
				const refused = await api(path, { ...init, edge });
				expect(refused.status, path).toBe(refusal.status);
				expect(await refused.json(), path).toEqual({
					code: refusal.code,
					message: refusal.message,
				});
			}
			expect(calls).toEqual([]);
			expect(await openedIn(project)).toBe(false);
		},
	);
});
