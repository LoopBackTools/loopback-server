import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Predicate } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { newId } from "../../src/core/domain/ids.ts";
import type { Caller } from "../../src/rpc/index.ts";
import {
	agentRefusal,
	CallerGone,
	checkOn,
	createEdge,
	NotConfigured,
	rpcOf,
	waitOn,
} from "../../src/edge/index.ts";
import type { McpPart, Mount, Refusal } from "../../src/edge/index.ts";
import { TASKS_EXTENSION_ID } from "../../src/edge/generated/mcp-runtime.gen.ts";
import { callName } from "../../src/edge/mcp/cancel.ts";
import { inboxOwns, TASK_OPERATIONS, taskIdOf } from "../../src/edge/mcp/tasks.ts";
import { PORTS, TEST_BUDGETS } from "./deployment.ts";
import {
	FIXTURE_PROGRESS,
	FIXTURE_TOOL,
	fixture,
	fixturePart,
	fixtureTaskId,
	FixtureInput,
	NO_MCP,
} from "./fixture-mount.ts";
import type { FixtureAnswer, Heard } from "./fixture-mount.ts";
import {
	callTool,
	connect,
	deploy,
	fetchEdge,
	ORIGIN,
	refusedIn,
	rpc,
	textOf,
	TOKENS,
	withoutMeta,
} from "./helpers.ts";
import type { Edge } from "./helpers.ts";
import type { JsonObject } from "../json.ts";

/**
 * A deployment's mount serves its part of the MCP server on the edge's one `/mcp`, beside the inbox's
 * tools: its tools after the inbox's, for a caller it serves, with every tool's layer the edge gives
 * and none of the inbox's own; its tasks under the request's one Tasks extension, each part keeping
 * its own; and a 2025-era client's cancels, which reach the inbox's core alone. Through the test
 * Worker's real `/mcp`, with the fixture mount's one task-making tool.
 */

/** The fixture mount, with the fixture part, serving `serves`: every caller unless told. */
const mounted = (serves: (actor: string) => boolean = () => true) => {
	const { part, heard } = fixturePart();
	const { mount } = fixture(({ access }) => serves(access.actor.id), undefined, part);

	return { mount, part, heard, edge: deploy({}, [mount]) };
};

/** The names of the tools a caller is listed, in order: the owner, unless told. */
const toolsOf = async (
	edge: Edge,
	token: string = TOKENS.owner.agents,
): Promise<ReadonlyArray<string>> => {
	const answer = await rpc("tools/list", {}, { edge, token });

	expect(answer.error).toBeUndefined();
	const tools = answer.result?.["tools"];

	return Array.isArray(tools)
		? tools.map((tool) => (Predicate.isObject(tool) ? String(tool["name"]) : ""))
		: [];
};

/** One tool's listing, as `tools/list` gives it. */
const listingOf = async (name: string, edge: Edge): Promise<JsonObject | undefined> => {
	const tools = (await rpc("tools/list", {}, { edge })).result?.["tools"];

	const listed = Array.isArray(tools)
		? tools.find((tool) => Predicate.isObject(tool) && tool["name"] === name)
		: undefined;

	// SAFETY: a tool's listing is a JSON object, as the protocol has it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the listing is read as it came, and each test says what it holds
	return listed as JsonObject | undefined;
};

/** What the fixture's tool answered a call it made no task of. */
const answerIn = (result: { readonly content?: unknown } | undefined): FixtureAnswer => {
	// SAFETY: the fixture's tool answers in one block, its `FixtureAnswer` as JSON.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as the fixture wrote it: text that isn't JSON fails here
	return JSON.parse(textOf(result ?? {})) as FixtureAnswer;
};

/** The task a call answered with, by its id. */
const taskIdIn = (result: JsonObject | undefined): string => {
	expect(result).toMatchObject({ resultType: "task", status: "working" });
	const taskId = result?.["taskId"];

	return Predicate.isString(taskId) ? taskId : "";
};

/** The principal the edge binds a caller's tasks to: the caller as the gate let them in. */
const principalOf = (actor: string) => JSON.stringify(["default", "default", actor]);

/** A task that was never made, as every part answers one. */
const NOT_FOUND = { code: -32_602, message: "Task not found" };

/** A caller the deployment refused everything, as one past a hard limit is. */
const REFUSED_ALL: Refusal = { status: 402, code: "plan.subscribe", message: "Subscribe." };

/** The lines a console method was handed, each its first argument. */
const lines = (method: MockInstance): Array<JsonObject> =>
	method.mock.calls.map((args) => {
		const first: JsonObject | undefined = args[0];

		return Predicate.isObjectOrArray(first) ? first : {};
	});

/** A 2025-era MCP request, sent straight to `edge`, naming `session`, as the owner's agents. */
const post2025 = async (edge: Edge, body: JsonObject, session: string) => {
	const ctx = createExecutionContext();

	const response = await edge.fetch(
		new Request(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKENS.owner.agents}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"Mcp-Session-Id": session,
			},
			body: JSON.stringify({ jsonrpc: "2.0", ...body }),
		}),
		env,
		ctx,
	);

	await response.text();
	await waitOnExecutionContext(ctx);

	return response;
};

/** A 2025-era client's cancel of its request `requestId`, as it sends it. */
const cancelOf = (requestId: string | number) => ({
	method: "notifications/cancelled",
	params: { requestId, reason: "AbortError: This operation was aborted" },
});

describe("a mount's tools on the edge's /mcp", () => {
	it("lists the inbox's tools then the mount's, for a caller the mount serves, and only the inbox's otherwise", async () => {
		const inbox = await toolsOf(deploy({}));
		const { edge } = mounted((actor) => actor === "owner");

		expect(inbox.length).toBeGreaterThan(0);
		expect(inbox).not.toContain(FIXTURE_TOOL);
		expect(await toolsOf(edge, TOKENS.owner.agents)).toEqual([...inbox, FIXTURE_TOOL]);
		expect(await toolsOf(edge, TOKENS.ada.agents)).toEqual(inbox);
	});

	it("lists and answers the mount's tools and skills only to a caller it says later that it serves, whoever came before", async () => {
		const skills = {
			"fixing/SKILL.md": "---\nname: fixing\ndescription: Fix it.\n---\n\nFix it.\n",
		};

		const { part, heard } = fixturePart();

		const { mount } = fixture(
			async ({ access }) => {
				await scheduler.wait(1);

				return access.actor.id === "owner";
			},
			undefined,
			part,
		);

		const edge = deploy({}, [{ ...mount, skills }]);
		const inbox = await toolsOf(deploy({}));

		const skillsOf = async (token: string) =>
			JSON.stringify((await rpc("skills/list", {}, { edge, token })).result);

		for (const [token, isServed] of [
			[TOKENS.ada.agents, false],
			[TOKENS.owner.agents, true],
			[TOKENS.ada.agents, false],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one caller after another, on one edge
			expect(await toolsOf(edge, token)).toEqual(isServed ? [...inbox, FIXTURE_TOOL] : inbox);
			// oxlint-disable-next-line no-await-in-loop -- one caller after another, on one edge
			expect((await skillsOf(token)).includes("fixing")).toBe(isServed);
		}

		const before = JSON.stringify(heard);

		const { error, result } = await rpc(
			"tools/call",
			{ name: FIXTURE_TOOL, arguments: {} },
			{ edge, token: TOKENS.ada.agents },
		);

		expect(error !== undefined || result?.["isError"] === true).toBe(true);
		expect(JSON.stringify(heard)).toBe(before);
	});

	it("asks whom the mount serves only of a caller it offers its tools, and once for a request", async () => {
		const { part } = fixturePart();
		const { mount, asked } = fixture(async () => true, undefined, part);

		const edge = deploy({}, [
			{
				...mount,
				offers:
					() =>
					({ access }) =>
						access.actor.id === "owner",
			},
		]);

		await toolsOf(edge, TOKENS.ada.agents);
		expect(asked).toEqual([]);
		await toolsOf(edge, TOKENS.owner.agents);
		expect(asked.map(({ access }) => access.actor.id)).toEqual(["owner"]);
	});

	it("asks no mount for a call of the inbox's tools or of another mount's, so one that never answers holds up neither", async () => {
		const { part } = fixturePart();
		const other = fixture(undefined, undefined, part);

		// One whose switch never answers, with a tool and a skill of its own.
		const silent = fixture(async () => await new Promise<boolean>(() => {}));

		const edge = deploy({}, [
			other.mount,
			{
				...silent.mount,
				name: "silent",
				paths: ["/silent/*"],
				headers: {},
				tools: ["silent_tool"],
				skills: { "silent/SKILL.md": "---\nname: silent\ndescription: Wait.\n---\n\nWait.\n" },
			},
		]);

		const called = await callTool("search_asks", {}, { edge });
		expect(called.error).toBeUndefined();
		expect(called.result?.["isError"] ?? false).toBe(false);

		const { result } = await rpc(
			"tools/call",
			{ name: FIXTURE_TOOL, arguments: { say: "hello" } },
			{ edge },
		);

		const taskId = taskIdIn(result);

		for (const [method, params] of [
			["tasks/get", { taskId }],
			["tasks/get", { taskId: taskIdOf(TASK_OPERATIONS[0], newId()) }],
			["resources/read", { uri: "skill://loopback/SKILL.md" }],
			["server/discover", {}],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, so that a hang names its method
			await rpc(method, params, { edge });
		}

		expect(silent.asked).toEqual([]);
	});

	it("asks a mount for a list, and for its own tool, skill and task, each once", async () => {
		const { part } = fixturePart();
		const { mount, asked } = fixture(undefined, undefined, part);

		const edge = deploy({}, [
			{
				...mount,
				skills: { "fixing/SKILL.md": "---\nname: fixing\ndescription: Fix it.\n---\n\nFix it.\n" },
			},
		]);

		for (const [method, params] of [
			["tools/list", {}],
			["skills/list", {}],
			["resources/list", {}],
			["tools/call", { name: FIXTURE_TOOL, arguments: { say: "hello" } }],
			["resources/read", { uri: "skill://fixing/SKILL.md" }],
			["tasks/get", { taskId: fixtureTaskId() }],
		] as const) {
			asked.length = 0;
			// oxlint-disable-next-line no-await-in-loop -- one after another, so that each count is one method's
			await rpc(method, params, { edge });
			expect(asked, method).toHaveLength(1);
		}
	});

	it("leaves out the part of a mount that can't say whom it serves, logged once, and serves the rest", async () => {
		const inbox = await toolsOf(deploy({}));
		const { part } = fixturePart();
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const { mount } = fixture(
			async () => {
				throw new Error("The switch can't be read.");
			},
			undefined,
			part,
		);

		expect(await toolsOf(deploy({}, [mount]))).toEqual(inbox);
		expect(lines(errors)).toHaveLength(1);
		errors.mockRestore();
	});

	it("lists none of the mount's tools or skills to a caller it serves and doesn't offer them, whose paths it goes on serving", async () => {
		const skills = {
			"fixing/SKILL.md": "---\nname: fixing\ndescription: Fix it.\n---\n\nFix it.\n",
		};

		const { mount } = mounted();
		const read = { times: 0 };

		const edge = deploy({}, [
			{
				...mount,
				skills,
				offers: () => {
					read.times += 1;

					return ({ access }) => access.actor.id === "owner";
				},
			},
		]);

		const inbox = await toolsOf(deploy({}));

		const skillsOf = async (token: string) =>
			JSON.stringify((await rpc("skills/list", {}, { edge, token })).result);

		expect(await toolsOf(edge, TOKENS.owner.agents)).toEqual([...inbox, FIXTURE_TOOL]);
		expect(await skillsOf(TOKENS.owner.agents)).toContain("fixing");

		expect(await toolsOf(edge, TOKENS.ada.agents)).toEqual(inbox);
		expect(await skillsOf(TOKENS.ada.agents)).not.toContain("fixing");
		expect(read.times).toBe(1);

		// A call to it is answered as one to a tool there is none of, word for word but for its name.
		const called = async (name: string) => {
			const { error, result } = await rpc(
				"tools/call",
				{ name, arguments: {} },
				{ edge, token: TOKENS.ada.agents },
			);

			return JSON.stringify({ error, result }).replaceAll(name, "it");
		};

		expect(await called(FIXTURE_TOOL)).toBe(await called("no_such_tool"));

		const hello = await fetchEdge(
			`${ORIGIN}/fixture/hello`,
			{ headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } },
			edge,
		);

		expect(hello.status).toBe(200);
	});

	it("serves a mount's tool as registered: no ui.visibility, and listed as given", async () => {
		const { edge } = mounted();

		// The inbox's own layer hides a tool only its settings hooks call, and narrows a diagram's syntax.
		const hidden = await listingOf("permission_denied", edge);
		expect(hidden?.["_meta"]).toMatchObject({ ui: { visibility: ["app"] } });

		const listed = await listingOf(FIXTURE_TOOL, edge);
		expect(listed).toBeDefined();
		expect(listed).not.toHaveProperty(["_meta", "ui"]);
		expect(listed?.["inputSchema"]).toEqual(
			FixtureInput["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
		);
		expect(listed).toHaveProperty(["inputSchema", "properties", "syntax"], { type: "string" });
	});

	it("serves a mount's tool with every tool's layer: arguments it refuses are refused as an agent reads them, in the SDK's words", async () => {
		const { edge } = mounted();

		const refused = await callTool(FIXTURE_TOOL, { said: "No say" }, { edge, declare: false });

		expect(refusedIn(refused.result)).toEqual({
			v: 1,
			code: "request.invalid",
			message: expect.stringMatching(
				/^Input validation error: Invalid arguments for tool fixture_wait: .*say/,
			),
			retryAfter: null,
			next: "Correct the call as the message says, then make it again.",
		});
	});

	it("serves a mount's tools under the deployment's refusal of all: `refused` set on the inbox's tools", async () => {
		const { part } = fixturePart();
		const { mount } = fixture(() => true, undefined, part);
		const edge = deploy({ admit: () => async () => REFUSED_ALL }, [mount]);

		const asked = await callTool(
			"ask_question",
			{ questions: [{ question: "Refused?" }], project: "edge-test" },
			{ edge },
		);

		expect(refusedIn(asked.result)).toMatchObject({
			code: "plan.subscribe",
			message: "Subscribe.",
		});

		const said = await callTool(FIXTURE_TOOL, { say: "Served" }, { edge, declare: false });
		expect(said.result?.["isError"]).toBeUndefined();
		expect(answerIn(said.result).said).toBe("Served");
	});
});

describe("a mount's part, handed the request", () => {
	let errors: MockInstance;

	beforeEach(() => {
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("waits as the inbox's tools do, the deployment's budgets and the caller's credential, its call named for no cancel, a 2025-era client's included", async () => {
		const { edge } = mounted();
		// A 2025-era client names the session the edge gave it on every request after its first.
		const agent = await connect({ mode: "legacy", edge });
		const answer = answerIn(await agent.callTool({ name: FIXTURE_TOOL, arguments: { say: "Hi" } }));
		await agent.close();

		expect(answer).toMatchObject({
			said: "Hi",
			named: false,
			budgetMs: TEST_BUDGETS.waitMs,
			keepAliveMs: TEST_BUDGETS.keepAliveMs,
			holdMs: TEST_BUDGETS.holdMs,
			// The token gate's tokens never run out.
			expiresAt: null,
		});
		expect(answer.requestId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("is told what the program that calls it calls itself, as that says it, and nothing where it says nothing", async () => {
		const { edge } = mounted();
		const agent = await connect({ mode: "legacy", edge });
		const unsaid = answerIn(await agent.callTool({ name: FIXTURE_TOOL, arguments: { say: "Hi" } }));
		await agent.close();

		// A client of the 2025 era names itself only as it connects.
		expect(unsaid.client).toBeNull();

		const said = await callTool(FIXTURE_TOOL, { say: "Hi" }, { edge, declare: false });

		expect(answerIn(said.result).client).toBe("tasks-test 1.0.0");
	});

	it("tells a client that asked for progress what the part says its wait is for", async () => {
		const { edge } = mounted();

		const called = await callTool(
			FIXTURE_TOOL,
			{ say: "Progress" },
			{ edge, declare: false, progressToken: 7 },
		);

		expect(called.streamed).toContainEqual(
			expect.objectContaining({
				method: "notifications/progress",
				params: expect.objectContaining({
					progressToken: 7,
					progress: 1,
					message: FIXTURE_PROGRESS,
				}),
			}),
		);
	});

	it("answers a call that failed as the inbox's are: logged once under the request's id, and an incident to quote", async () => {
		const { edge } = mounted();

		const failed = await callTool(
			FIXTURE_TOOL,
			{ say: "Break", fail: true },
			{ edge, declare: false },
		);

		const refusal = refusedIn(failed.result);
		expect(refusal).toMatchObject({ v: 1, code: "server.defect" });

		const message = refusal["message"];

		const incident = Predicate.isString(message)
			? /Incident (\S+)\.$/.exec(message)?.[1]
			: undefined;

		expect(incident).toBeDefined();
		expect(lines(errors)).toEqual([
			expect.objectContaining({ event: "edge.request_died", "loopback.request.id": incident }),
		]);
	});

	it("is the edge's own waits and refusal, for a mount to use", () => {
		const held = {
			signal: new AbortController().signal,
			budgets: TEST_BUDGETS,
			expiresAt: Infinity,
		};

		const gone = new AbortController();
		gone.abort();

		expect(waitOn(held).budgetMs).toBe(TEST_BUDGETS.waitMs);
		expect(checkOn(held).budgetMs).toBe(TEST_BUDGETS.holdMs);
		expect(new CallerGone({ signal: gone.signal, means: "stream" }).message).toBe(
			"The caller has gone: its response stream was cancelled.",
		);
		expect(JSON.parse(agentRefusal({ code: "x.y", message: "No.", next: "Stop." }))).toEqual({
			v: 1,
			code: "x.y",
			message: "No.",
			retryAfter: null,
			next: "Stop.",
		});
	});
});

describe("the tasks of the inbox and its mounts, under the request's one Tasks extension", () => {
	it("sends tasks/get, update and cancel to the part that owns the id", async () => {
		const { edge, heard, part } = mounted();

		const taskId = taskIdIn((await callTool(FIXTURE_TOOL, { say: "Follow me" }, { edge })).result);
		expect(part.owns(taskId)).toBe(true);

		expect((await rpc("tasks/get", { taskId }, { edge })).result).toMatchObject({
			taskId,
			status: "working",
		});
		expect(
			withoutMeta((await rpc("tasks/update", { taskId, inputResponses: {} }, { edge })).result),
		).toEqual({ resultType: "complete" });
		expect(withoutMeta((await rpc("tasks/cancel", { taskId }, { edge })).result)).toEqual({
			resultType: "complete",
		});
		expect((await rpc("tasks/get", { taskId }, { edge })).result).toMatchObject({
			taskId,
			status: "cancelled",
		});

		const principal = principalOf("owner");

		expect(heard).toEqual([
			// The part's own context, and nothing of the edge's: the edge says which part made it apart.
			{
				method: "create",
				context: { say: "Follow me" },
				principal,
				ttlMs: null,
				pollIntervalMs: 5000,
			},
			{ method: "get", taskId, principal },
			{ method: "update", taskId, principal },
			{ method: "cancel", taskId, principal },
			{ method: "get", taskId, principal },
		] satisfies Array<Heard>);

		const [created] = heard;
		expect(
			created?.method === "create" ? Object.getOwnPropertySymbols(created.context ?? {}) : null,
		).toEqual([]);

		// The inbox's task beside it is the inbox's: its core follows it, and the part hears nothing of it.
		const asked = taskIdIn(
			(
				await callTool(
					"ask_question",
					{ questions: [{ question: "Beside a mount's task?" }], project: "edge-test" },
					{ edge },
				)
			).result,
		);

		expect(asked).toMatch(/^ask_question:/);
		expect((await rpc("tasks/get", { taskId: asked }, { edge })).result).toMatchObject({
			taskId: asked,
			status: "working",
		});
		expect(withoutMeta((await rpc("tasks/cancel", { taskId: asked }, { edge })).result)).toEqual({
			resultType: "complete",
		});
		expect(heard).toHaveLength(5);
	});

	it("answers not-found for an id no part owns, or one owned under another principal", async () => {
		const { edge, heard } = mounted();

		for (const [method, params] of [
			["tasks/get", { taskId: "nobody's-task" }],
			["tasks/update", { taskId: "nobody's-task", inputResponses: {} }],
			["tasks/cancel", { taskId: "nobody's-task" }],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one method after another, so a failure names the one it came from
			expect((await rpc(method, params, { edge })).error, method).toEqual(NOT_FOUND);
		}

		// No part owns it, so none was asked.
		expect(heard).toEqual([]);

		const taskId = taskIdIn((await callTool(FIXTURE_TOOL, { say: "Mine" }, { edge })).result);

		for (const [method, params] of [
			["tasks/get", { taskId }],
			["tasks/update", { taskId, inputResponses: {} }],
			["tasks/cancel", { taskId }],
		] as const) {
			// Ada shares the owner's workspace and space: only her own principal tells her apart.
			// oxlint-disable-next-line no-await-in-loop -- one method after another, so a failure names the one it came from
			const refused = await rpc(method, params, { edge, token: TOKENS.ada.agents });
			expect(refused.error, method).toEqual(NOT_FOUND);
		}

		expect(heard.slice(1)).toEqual([
			{ method: "get", taskId, principal: principalOf("ada") },
			{ method: "update", taskId, principal: principalOf("ada") },
			{ method: "cancel", taskId, principal: principalOf("ada") },
		] satisfies Array<Heard>);

		// Ada's cancel did nothing to the owner's task.
		expect((await rpc("tasks/get", { taskId }, { edge })).result).toMatchObject({
			status: "working",
		});
	});

	it("holds the parts' id shapes apart: 1,000 of each part's generated ids, each owned by exactly one part", () => {
		const { part } = fixturePart();
		const parts = [inboxOwns, (taskId: string) => part.owns(taskId)];

		const inbox = Array.from({ length: 1000 }, (_, index) =>
			taskIdOf(
				TASK_OPERATIONS[index % TASK_OPERATIONS.length] ?? "ask_question",
				`${newId()}:${index % 7}`,
			),
		);

		const mount = Array.from({ length: 1000 }, fixtureTaskId);

		const owners = (ids: ReadonlyArray<string>) =>
			new Set(ids.map((id) => JSON.stringify(parts.map((owns) => owns(id)))));

		expect(owners(inbox)).toEqual(new Set([JSON.stringify([true, false])]));
		expect(owners(mount)).toEqual(new Set([JSON.stringify([false, true])]));
	});
});

describe("a 2025-era client's cancel", () => {
	it("sends a 2025-era cancel to the inbox's core, a mount served beside it", async () => {
		const cancelled: Array<string> = [];

		const edge = deploy(
			{
				cores: (bound) => ({
					of: () =>
						new Proxy(rpcOf(bound.CORE), {
							get(target, name) {
								if (name === "cancelCall") {
									return async (_caller: Caller, call: string) => {
										cancelled.push(call);
									};
								}

								// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
								const value: unknown = Reflect.get(target, name);

								return value;
							},
						}),
				}),
			},
			[fixture(() => true, undefined, fixturePart().part).mount],
		);

		const response = await post2025(edge, cancelOf(3), "session-1");
		expect(response.ok).toBe(true);

		expect(cancelled).toEqual([callName("session-1", 3)]);
	});
});

/** The MCP Events extension, which Messages' part serves. */
const EVENTS = "io.modelcontextprotocol/events";

/**
 * The fixture mount as `name`, on `/<name>/*`, declaring the tools and extensions it is told, none
 * unless told, with `mcp` as its part.
 */
const declaring = (
	name: string,
	declared: Partial<Pick<Mount<Env>, "tools" | "extensions">> = {},
	mcp: McpPart = NO_MCP,
): Mount<Env> => ({
	...fixture(() => true, undefined, mcp).mount,
	name,
	paths: [`/${name}/*`],
	tools: declared.tools ?? [],
	extensions: declared.extensions ?? [],
});

/** A part that serves one extension, `id`, with no handler: as a part attaching it does first. */
const serving = (id: string): McpPart => ({
	...NO_MCP,
	register: (server) => {
		server.server.registerCapabilities({ extensions: { [id]: {} } });
	},
});

/** A part that registers one tool, `name`. */
const registering = (name: string): McpPart => ({
	...NO_MCP,
	register: (server) => {
		server.registerTool(name, { description: "A mount's tool." }, async () => ({
			content: [{ type: "text", text: "A mount's." }],
		}));
	},
});

/** What `edge` answers a `tools/list` with, its error if any, and the lines it logged as errors. */
const listedOn = async (edge: Edge) => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});

	try {
		const listed = await rpc("tools/list", {}, { edge });

		return { error: listed.error, logged: lines(errors) };
	} finally {
		errors.mockRestore();
	}
};

/**
 * How the edge answers `/mcp` with a server it couldn't build: as the SDK answers one, a JSON-RPC
 * internal error, having logged it once, as a deployment set up wrong, under the request's id.
 */
const UNBUILT = {
	error: { code: -32_603, message: "Internal server error" },
	logged: [
		expect.objectContaining({
			event: "edge.not_configured",
			"loopback.request.id": expect.any(String),
		}),
	],
};

describe("what a mount's part serves, as its mount declares it", () => {
	it("declares its extensions as the edge is made: each by one mount, and never one the edge serves itself", () => {
		expect(() =>
			createEdge(PORTS, [
				declaring("a", { extensions: [EVENTS] }),
				declaring("b", { extensions: [EVENTS] }),
			]),
		).toThrow(NotConfigured);
		expect(() => createEdge(PORTS, [declaring("a", { extensions: [TASKS_EXTENSION_ID] })])).toThrow(
			NotConfigured,
		);
		expect(() =>
			createEdge(PORTS, [declaring("a", { extensions: ["io.modelcontextprotocol/skills"] })]),
		).toThrow(NotConfigured);
		expect(() => createEdge(PORTS, [declaring("a", { extensions: [EVENTS, EVENTS] })])).toThrow(
			NotConfigured,
		);
		expect(() =>
			createEdge(PORTS, [declaring("a", { extensions: [EVENTS] }), declaring("b")]),
		).not.toThrow();
	});

	it("declares its tools as the edge is made: none the inbox has, one some callers are withheld included, none another mount declares, and none twice", () => {
		// submit_feedback is withheld where the deployment has no feedback sink, and terminal_answered
		// from a website: neither is a mount's to take.
		for (const name of ["ask_question", "submit_feedback", "terminal_answered"]) {
			expect(() => createEdge(PORTS, [declaring("a", { tools: [name] })]), name).toThrow(
				new RegExp(`"a" declares the tool ${name}, which the inbox has`),
			);
		}

		expect(() =>
			createEdge(PORTS, [
				declaring("a", { tools: ["shared"] }),
				declaring("b", { tools: ["shared"] }),
			]),
		).toThrow(NotConfigured);
		expect(() => createEdge(PORTS, [declaring("a", { tools: ["twice", "twice"] })])).toThrow(
			NotConfigured,
		);
		expect(() =>
			createEdge(PORTS, [declaring("a", { tools: ["one"] }), declaring("b", { tools: ["two"] })]),
		).not.toThrow();
	});

	it("serves the tools and extensions a part's mount declares", async () => {
		const tooled = deploy({}, [declaring("a", { tools: ["declared"] }, registering("declared"))]);
		expect(await toolsOf(tooled)).toContain("declared");

		const extended = deploy({}, [declaring("a", { extensions: [EVENTS] }, serving(EVENTS))]);
		const discovered = await rpc("server/discover", {}, { edge: extended });
		expect(discovered.result?.["capabilities"]).toHaveProperty(["extensions", EVENTS]);
	});

	it("refuses, as a deployment set up wrong, a part that serves what its mount doesn't declare: logged, and answered as the SDK answers a server it couldn't build", async () => {
		const tool = await listedOn(deploy({}, [declaring("a", {}, registering("undeclared"))]));
		expect(tool, "a tool").toEqual(UNBUILT);

		const inbox = await listedOn(deploy({}, [declaring("a", {}, registering("ask_question"))]));
		expect(inbox, "the inbox's tool").toEqual(UNBUILT);

		const another = await listedOn(
			deploy({}, [
				declaring("a", { tools: ["mine"] }, registering("mine")),
				declaring("b", {}, registering("mine")),
			]),
		);

		expect(another, "another mount's tool").toEqual(UNBUILT);

		const extension = await listedOn(deploy({}, [declaring("a", {}, serving(EVENTS))]));
		expect(extension, "an extension").toEqual(UNBUILT);
	});

	it("refuses, as a deployment set up wrong, a part that registers again an extension the server serves already: the edge's own, or another mount's", async () => {
		const tasks = await listedOn(deploy({}, [declaring("a", {}, serving(TASKS_EXTENSION_ID))]));
		expect(tasks, "Tasks").toEqual(UNBUILT);

		const another = await listedOn(
			deploy({}, [
				declaring("a", { extensions: [EVENTS] }, serving(EVENTS)),
				declaring("b", {}, serving(EVENTS)),
			]),
		);

		expect(another, "another mount's extension").toEqual(UNBUILT);
	});
});
