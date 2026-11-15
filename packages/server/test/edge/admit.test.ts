import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../../src/edge/generated/mcp.gen.ts";
import type { Admit, Refusal } from "../../src/edge/index.ts";
import { rpcOf } from "./deployment.ts";
import {
	api,
	callTool,
	connect,
	core,
	counted,
	deploy,
	type Era,
	jwtDeployment,
	OWNER,
	rpc,
	textOf,
	withoutMeta,
} from "./helpers.ts";

/**
 * A deployment's admission turning a caller away, through the edge's real routes. Each surface
 * answers in its own terms: REST and the event socket with the refusal's problem at its status, and
 * MCP by serving the request and answering each tool call with the refusal's words, which the agent
 * reads and passes on to the person. No surface reaches the caller's core.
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
