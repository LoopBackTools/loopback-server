import { budgetsFor, createEdge } from "@loopbacktools/server/edge";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEV_MESSAGES, DEV_PORTS } from "../../dev/edge.ts";
import type { DevEnv } from "../../dev/edge.ts";
import { messagesCoreOf, messagesMount } from "../../src/edge/index.ts";
import type { Operations } from "../../src/edge/generated/app.gen.ts";
import { TOOL_NAMES } from "../../src/edge/generated/mcp.gen.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import { closeMcp, mcpRequest, pause, rpc, TASKS, textOf } from "./mcp-calls.ts";
import type { Edge, JsonObject } from "./mcp-calls.ts";
import { BASE, closeAll, freshBoard, holderToken, pageOf, posted, TOKENS } from "./requests.ts";

/**
 * A call on a board acts for its caller only while the credential that let them in lasts, as the
 * inbox's calls do (the server's `test/edge/run-out.test.ts`): its end is looked at again once the
 * whole of the request is in, and each time the call goes to the board's core.
 */

afterEach(async () => {
	closeAll();
	await closeMcp();
});

/** What a caller is told whose credential has run out, as a JWT gate tells one who comes with it. */
const RUN_OUT = { code: "auth.unauthorized", message: "The token has expired." };

/**
 * The development edge with Messages mounted, whose gate lets each person in on a credential that
 * lasts `lastsMs` more. `reached` names each call that came to Messages' core, and `changed` stands
 * in for some of them.
 */
const lasting = (
	lastsMs: number,
	changed: (real: MessagesCoreRpc) => Partial<MessagesCoreRpc> = () => ({}),
) => {
	const ends: Array<number> = [];
	const reached: Array<string> = [];
	const gate = DEV_PORTS.gate(env);

	const recording = (real: MessagesCoreRpc): MessagesCoreRpc => {
		const own = changed(real);

		return new Proxy(real, {
			get: (target, name) => {
				if (Predicate.isString(name)) {
					reached.push(name);
				}

				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(Object.hasOwn(own, name) ? own : target, name);

				return value;
			},
		});
	};

	const worker = createEdge(
		{
			...DEV_PORTS,
			budgets: () => budgetsFor("free", { waitMs: 60_000, keepAliveMs: 300, holdMs: 30_000 }),
			gate: () => ({
				...gate,
				authenticate: (request) =>
					Effect.map(gate.authenticate(request), (admitted) => {
						const expiresAt = Date.now() + lastsMs;
						ends.push(expiresAt);

						return { ...admitted, expiresAt };
					}),
			}),
		},
		[
			messagesMount<DevEnv>({
				cores: (bound) => ({
					of: (workspace, access, requestId) =>
						recording(DEV_MESSAGES.cores(bound).of(workspace, access, requestId)),
				}),
			}),
		],
	);

	const edge: Edge = async (request) => worker.fetch(request, env, createExecutionContext());

	return {
		edge,
		ends,
		reached,
		letIn: (count: number) => vi.waitFor(() => expect(ends).toHaveLength(count), 10_000),
		/** Waits until every credential it let someone in on has run out. */
		over: async () => {
			while (Date.now() <= Math.max(...ends)) {
				// oxlint-disable-next-line no-await-in-loop -- a wait for a moment on the clock
				await pause(20);
			}
		},
	};
};

/** A request of Bo's agent to Messages' routes, sending `body` as JSON. */
const sent = (path: string, body: JsonObject): Request =>
	new Request(`${BASE}${path}`, {
		method: "POST",
		body: JSON.stringify(body),
		headers: {
			Authorization: `Bearer ${TOKENS.bo.agents}`,
			"Content-Type": "application/json",
		},
	});

const got = (path: string): Request =>
	new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${TOKENS.bo.agents}` } });

/**
 * Sends `request` with its head now and its body only once the test says so, as a client on a slow
 * line may, and answers what comes of it.
 */
const bodyLater = (edge: Edge, request: Request) => {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();

	const answer = edge(
		new Request(request.url, { method: request.method, headers: request.headers, body: readable }),
	);

	return async () => {
		const writer = writable.getWriter();
		await writer.write(new Uint8Array(await request.arrayBuffer()));
		await writer.close();
		const response = await answer;

		return { status: response.status, body: await response.json() };
	};
};

const removed = (person: string) =>
	messagesCoreOf(env.MESSAGES_CORE).removePerson("default", person);

/**
 * A request for every operation of the contract, each of which acts for the caller the gate let in.
 * Every operation is here, or this doesn't compile, so a new one is asked about before it ships.
 */
const REQUESTS = {
	claim: () => sent("/claim", { board: "plans", name: "bo-agent" }),
	release: () => sent("/release", { as: `plans.${"A".repeat(43)}` }),
	post_message: () => sent("/post", { as: `plans.${"A".repeat(43)}`, text: "Hello" }),
	read_messages: () => sent("/read", { board: "plans" }),
	wait_for_messages: () => sent("/wait", { as: `plans.${"A".repeat(43)}` }),
	Workspace_boards: () => got("/boards"),
	Board_entries: () => got("/boards/plans/entries"),
	Board_live: () => {
		const request = got("/boards/plans/live");
		request.headers.set("Upgrade", "websocket");

		return request;
	},
} satisfies { readonly [Operation in keyof Operations]: () => Request };

describe("a call whose credential has run out by the time its request is in", () => {
	it.each(Object.entries(REQUESTS))("%s: is refused, its core not reached", async (_, request) => {
		const { edge, reached } = lasting(-1);
		const answer = await edge(request());

		expect({ status: answer.status, body: await answer.json(), reached }).toEqual({
			status: 401,
			body: RUN_OUT,
			reached: [],
		});
	});

	it.each(TOOL_NAMES)(
		"over MCP, %s: is refused at the request, its core not reached",
		async (name) => {
			const { edge, reached } = lasting(-1);

			const answer = await edge(
				mcpRequest(
					"tools/call",
					{ name, arguments: { board: "plans" } },
					{ token: TOKENS.bo.agents },
				),
			);

			expect({ status: answer.status, body: await answer.json(), reached }).toEqual({
				status: 401,
				body: RUN_OUT,
				reached: [],
			});
		},
	);
});

describe("a request whose body comes after its head", () => {
	it("is refused once the credential has run out meanwhile, and tells and changes nothing", async () => {
		const board = freshBoard();
		const ada = await holderToken(TOKENS.ada.agents, board, "ada-agent");
		const { edge, letIn, over } = lasting(400);

		const sends = [
			bodyLater(edge, sent("/read", { board })),
			bodyLater(edge, sent("/read", {})),
			bodyLater(edge, sent("/claim", { board, name: "bo-agent" })),
			bodyLater(edge, sent("/claim", { board: freshBoard(), name: "bo-agent" })),
			bodyLater(
				edge,
				mcpRequest(
					"tools/call",
					{ name: "read_messages", arguments: { board } },
					{ token: TOKENS.bo.agents },
				),
			),
		];

		await letIn(sends.length);
		await over();
		await removed("bo");
		await posted(TOKENS.ada.agents, { as: ada, text: "Said since." });

		for (const send of sends) {
			// oxlint-disable-next-line no-await-in-loop -- one request after another
			expect(await send()).toEqual({ status: 401, body: RUN_OUT });
		}
	}, 30_000);

	it("is served while the credential lasts, however late the body comes", async () => {
		const board = freshBoard();
		await holderToken(TOKENS.ada.agents, board, "ada-agent");
		const { edge, letIn } = lasting(60_000);
		const send = bodyLater(edge, sent("/read", { board }));
		await letIn(1);
		await pause(400);
		expect((await send()).status).toBe(200);
	});
});

/** A board Ada's agent holds a name on, where Bo's holds one too. */
const meeting = async () => {
	const board = freshBoard();

	return {
		board,
		ada: await holderToken(TOKENS.ada.agents, board, "ada-agent"),
		bo: await holderToken(TOKENS.bo.agents, board, "bo-agent"),
	};
};

/** A core that takes `ms` to say its revision, as one being updated does, which the edge waits for. */
const slowToReach = (ms: number) => (real: MessagesCoreRpc) => ({
	revision: async () => {
		await pause(ms);

		return real.revision();
	},
});

/** A task `wait_for_messages` started as the name `as` holds, by a client that declares the extension. */
const startedWait = async (as: string): Promise<string> => {
	const started = await rpc(
		"tools/call",
		{ name: "wait_for_messages", arguments: { as } },
		{ declare: [TASKS], token: TOKENS.bo.agents },
	);

	const taskId = started.result?.["taskId"];

	if (!Predicate.isString(taskId)) {
		throw new Error(`No task in: ${JSON.stringify(started)}`);
	}

	return taskId;
};

describe("a wait for messages", () => {
	it("brings nothing posted after its credential has run out, however long its core took to reach", async () => {
		const { board, ada, bo } = await meeting();
		const { edge, over, letIn } = lasting(4000, slowToReach(2000));
		const waiting = edge(sent("/wait", { as: bo }));
		await letIn(1);
		await over();
		await posted(TOKENS.ada.agents, { as: ada, to: ["bo-agent"], text: "Said since." });
		const answer = await waiting;
		const text = await answer.text();
		expect(text).not.toContain("Said since.");
		expect(JSON.stringify(await pageOf(TOKENS.ada.agents, { board }))).toContain("Said since.");
	}, 30_000);

	it("brings nothing posted after its credential has run out to a task's check", async () => {
		const { ada, bo } = await meeting();
		const { edge, over, letIn } = lasting(4000, slowToReach(2000));

		const taskId = await startedWait(bo);

		const checking = rpc(
			"tasks/get",
			{ taskId },
			{ declare: [TASKS], token: TOKENS.bo.agents, edge },
		);

		await letIn(1);
		await over();
		await posted(TOKENS.ada.agents, { as: ada, to: ["bo-agent"], text: "Said since." });
		expect(JSON.stringify(await checking)).not.toContain("Said since.");

		// Nothing is lost: a check on a credential that lasts is handed it.
		const again = await rpc(
			"tasks/get",
			{ taskId },
			{ declare: [TASKS], token: TOKENS.bo.agents, edge: lasting(60_000).edge },
		);

		expect(again.result).toMatchObject({ status: "completed" });
		expect(JSON.stringify(again)).toContain("Said since.");
	}, 30_000);

	it("holds a task's check for what is left of its credential as it reaches the core, not as its request came", async () => {
		const { bo } = await meeting();
		const left: Array<{ readonly budgetMs: number; readonly at: number }> = [];

		const { edge, ends } = lasting(10_000, (real) => ({
			...slowToReach(4000)(real),
			checkWait: async (caller, taskId, wait) => {
				left.push({ budgetMs: wait.budgetMs, at: Date.now() });

				return real.checkWait(caller, taskId, { ...wait, budgetMs: 0 });
			},
		}));

		await rpc(
			"tasks/get",
			{ taskId: await startedWait(bo) },
			{ declare: [TASKS], token: TOKENS.bo.agents, edge },
		);

		expect(left).toHaveLength(1);
		const [{ budgetMs, at } = { budgetMs: 0, at: 0 }] = left;
		expect(budgetMs).toBeGreaterThan(0);
		expect(at + budgetMs).toBeLessThanOrEqual((ends[0] ?? 0) + 3000);
	}, 20_000);

	it("brings nothing posted after its person was removed, though its credential lasts", async () => {
		const { ada, bo } = await meeting();
		const { edge, letIn } = lasting(60_000);
		const waiting = edge(sent("/wait", { as: bo }));
		await letIn(1);
		await pause(500);
		await removed("bo");
		await posted(TOKENS.ada.agents, { as: ada, to: ["bo-agent"], text: "Said since." });
		const answer = await waiting;
		const text = await answer.text();
		expect({ status: answer.status, text }).toEqual({
			status: 409,
			text: expect.stringContaining("name.not_held"),
		});
	}, 30_000);
});

describe("a call that goes to its core after its credential has run out", () => {
	it("is refused over MCP as an agent reads a refusal, and no line calls it a failure", async () => {
		const { edge } = lasting(400, (real) => ({
			revision: async () => {
				await pause(800);

				return real.revision();
			},
		}));

		const errors = vi.spyOn(console, "error").mockImplementation(() => {});

		const answer = await rpc(
			"tools/call",
			{ name: "read_messages", arguments: { board: "plans" } },
			{ edge, token: TOKENS.bo.agents },
		);

		expect(JSON.parse(textOf(answer.result))).toMatchObject(RUN_OUT);
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();
	});
});
