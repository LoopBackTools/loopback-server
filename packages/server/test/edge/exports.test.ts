import { INBOX_ROUTES } from "@loopbacktools/contract";
import type { Ask } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { appOf } from "../../src/edge/http.ts";
import {
	ASKING_OPERATIONS,
	budgetsFor,
	createEdge,
	OPENING_OPERATIONS,
	TASK_OPERATIONS,
} from "../../src/edge/index.ts";
import type { Admit } from "../../src/edge/index.ts";
import { PORTS, TEST_BUDGETS } from "./deployment.ts";
import { fixture } from "./fixture-mount.ts";
import {
	api,
	BASE,
	callTool,
	core,
	deploy,
	fetchEdge,
	json,
	NO_DECISION,
	opened,
	OWNER,
	reply,
	TOKENS,
	withoutMeta,
} from "./helpers.ts";
import { ok } from "../core/answered.ts";
import { servedByDefault } from "../core/served.ts";
import manifest from "../../package.json" with { type: "json" };

/**
 * What the edge publishes for a deployment to build on, so none hand-codes it: the paths the edge
 * serves, as the static assets' `run_worker_first` patterns and as a predicate a router reads, each
 * the edge's own to say; which tools answer with a task, and which of those put something to the
 * person; what admission is handed; a hook's project, which its call names, as the agent names its
 * own asks'; and the rule its gate holds a display name to, which a login imports to refuse such a
 * name as it is saved.
 */

/** Every route the edge's app serves, ids as `:name`, its middleware's patterns left out. */
const SERVED = [
	...new Set(
		appOf(
			() => {
				throw new Error("Listing the routes serves no request.");
			},
			() => undefined,
			new Map(),
			{ oldest: REVISION, latest: REVISION },
		)
			.routes.map((route) => route.path)
			.filter((path) => !path.includes("*")),
	),
];

/** The edge as the test Worker exports it, with no mount: what its router serves is its own. */
const EDGE = createEdge(PORTS);

/** A route with each of its ids filled in, as a request to it names them. */
const filled = (route: string) => route.replaceAll(/:[^/]+/g, "x");

/**
 * Whether a `run_worker_first` pattern takes a path, as the platform reads the two forms: `/x/*`,
 * everything under `/x/`, and any other, that path alone.
 */
const takes = (pattern: string, path: string) =>
	pattern.endsWith("/*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern;

describe("the Worker a deployment exports", () => {
	// `export default createEdge(ports)`: an object whose `fetch` is a request, not a call, so a binding
	// to the deployment's default entrypoint reaches no call of the edge's (served.ts, SC-RPC-1).
	it("serves no call from its default export, with a mount or without", () => {
		expect(servedByDefault(createEdge(PORTS))).toEqual([]);
		expect(servedByDefault(createEdge(PORTS, [fixture().mount]))).toEqual([]);
	});
});

describe("the edge's paths", () => {
	it("take every route the edge serves, as the worker-first patterns and as isEdgePath read them", () => {
		expect(SERVED.length).toBeGreaterThan(30);

		for (const route of SERVED) {
			const path = filled(route);
			expect(EDGE.isEdgePath(path), route).toBe(true);
			expect(
				EDGE.workerFirst.some((pattern) => takes(pattern, path)),
				route,
			).toBe(true);
		}
	});

	it("are each a route the edge serves, or the routes under one, in a form the platform reads", () => {
		for (const pattern of EDGE.workerFirst) {
			expect(pattern.replace(/\/\*$/, ""), pattern).not.toContain("*");
			expect(
				SERVED.some((route) => takes(pattern, filled(route))),
				pattern,
			).toBe(true);
		}
	});

	it("leave the inbox's pages, and every other path, to the assets", () => {
		const others = [
			...Object.values(INBOX_ROUTES).map(filled),
			"/",
			"/sign-in",
			"/assets/index.js",
			"/mcpx",
			"/mcp/x",
			"/llms.txt/x",
			"/api/v10/asks",
			"/.well-known/jwks.json",
		];

		for (const path of others) {
			expect(EDGE.isEdgePath(path), path).toBe(false);
			expect(
				EDGE.workerFirst.some((pattern) => takes(pattern, path)),
				path,
			).toBe(false);
		}
	});

	it("are the edge's to say, with its mounts': the package exports no list of them that would leave those out", async () => {
		const exported = Object.keys(await import("../../src/edge/index.ts"));

		expect(exported).toContain("createEdge");
		expect(exported).not.toContain("isEdgePath");
		expect(exported).not.toContain("WORKER_FIRST");
	});
});

describe("which tools answer with a task", () => {
	it("are the tools that open an ask, send_update among them, update_ask, and read_ask, which waits on a hook's permission prompt", () => {
		expect(TASK_OPERATIONS).toContain("send_update");
		expect(OPENING_OPERATIONS).toContain("send_update");
		expect([...TASK_OPERATIONS].toSorted()).toEqual(
			[...OPENING_OPERATIONS, "update_ask", "read_ask"].toSorted(),
		);

		for (const hook of [
			"review_plan",
			"ask_permission",
			"terminal_answered",
			"permission_denied",
			"session_project",
		]) {
			expect(TASK_OPERATIONS).not.toContain(hook);
		}
	});

	it("put something to the person, but send_update, whose update asks nothing of them, and read_ask, which asks nothing itself", () => {
		expect([...ASKING_OPERATIONS].toSorted()).toEqual(
			TASK_OPERATIONS.filter(
				(operation) => operation !== "send_update" && operation !== "read_ask",
			).toSorted(),
		);
		// The plugin's Stop hook reads this list: it is the four tools that ask, as before.
		expect([...ASKING_OPERATIONS].toSorted()).toEqual([
			"ask_question",
			"request_action",
			"request_review",
			"update_ask",
		]);
	});
});

describe("the display-name rule", () => {
	it("is published at `/names`, holding the rule alone, so a login that imports it takes nothing else", async () => {
		expect(manifest.exports["./names"]).toBe("./src/names.ts");
		expect(manifest.publishConfig.exports["./names"]).toEqual({
			types: "./dist/src/names.d.ts",
			default: "./dist/src/names.js",
		});
		expect(Object.keys(await import("../../src/names.ts")).toSorted()).toEqual([
			"NAME_MAX",
			"nameProblem",
		]);
	});
});

describe("the reader of a request's body", () => {
	it("is published at `/body`, alone, so a Worker that imports it takes nothing else", async () => {
		expect(manifest.exports["./body"]).toBe("./src/body.ts");
		expect(manifest.publishConfig.exports["./body"]).toEqual({
			types: "./dist/src/body.d.ts",
			default: "./dist/src/body.js",
		});
		expect(Object.keys(await import("../../src/body.ts")).toSorted()).toEqual([
			"readBody",
			"withoutStrayBody",
		]);
	});
});

describe("where a store is made, and what it runs in", () => {
	it("is published at `/runtime`, alone, so a Durable Object that imports it takes nothing else", async () => {
		expect(manifest.exports["./runtime"]).toBe("./src/runtime.ts");
		expect(manifest.publishConfig.exports["./runtime"]).toEqual({
			types: "./dist/src/runtime.d.ts",
			default: "./dist/src/runtime.js",
		});
		expect(Object.keys(await import("../../src/runtime.ts")).toSorted()).toEqual([
			"LOCATION_RULE",
			"STORE_LOCATIONS",
			"STUCK_REASON",
			"StoreRuntime",
			"isStoreLocation",
			"locationOf",
			"storeStub",
		]);
	});
});

describe("how a socket's Close is answered", () => {
	it("is published at `/sockets`, alone, so a Durable Object that imports it takes nothing else", async () => {
		expect(manifest.exports["./sockets"]).toBe("./src/sockets.ts");
		expect(manifest.publishConfig.exports["./sockets"]).toEqual({
			types: "./dist/src/sockets.d.ts",
			default: "./dist/src/sockets.js",
		});
		expect(Object.keys(await import("../../src/sockets.ts")).toSorted()).toEqual(["answerClose"]);
	});
});

/** A deployment whose calls wait 300 ms for the person, so a hook's call answers soon. */
const impatient = () =>
	deploy({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }) });

/** Every open ask in the owner's space. */
const openAsks = async (): Promise<ReadonlyArray<Ask>> =>
	ok(await core().Snapshots_read(OWNER, {})).body.open;

describe("a hook's project", () => {
	it("is the last part of the cwd the hook's input carries, a worktree's folder for a worktree", async () => {
		const edge = impatient();
		const session = crypto.randomUUID();
		const title = `Plan ${crypto.randomUUID()}`;
		const command = `echo ${crypto.randomUUID()}`;
		const cwd = "/Users/ada/projects/loopback/.worktrees/loopback-r4";

		// The inputs as Claude Code fills them from the plugin's hooks.json: only what the hook's own
		// input carries, `cwd` among it and no project.
		const planned = await callTool(
			"review_plan",
			{ plan: `# ${title}\n\nOne step.`, planFile: "/p.md", session, agent: "", cwd },
			{ edge, declare: false },
		);

		expect(planned.result?.["isError"] ?? false).toBe(false);

		const permitted = await callTool(
			"ask_permission",
			{ tool: "Bash", input: JSON.stringify({ command }), session, agent: "", cwd },
			{ edge, declare: false },
		);

		expect(permitted.result?.["isError"] ?? false).toBe(false);

		const plan = await opened((ask) => ask.kind === "review" && ask.prompt.title === title);

		const prompt = await opened(
			(ask) => ask.kind === "question" && ask.prompt.questions[0]?.question === `Run "${command}"?`,
		);

		expect([plan.project, prompt.project]).toEqual(["loopback-r4", "loopback-r4"]);

		for (const ask of [plan, prompt]) {
			// oxlint-disable-next-line no-await-in-loop -- the person dismisses each in turn, leaving the space as the test found it
			expect((await reply(ask.id, { outcome: "dismissed" })).status).toBe(200);
		}
	});

	it("is refused when the call names no cwd, or names a project, with 400, and opens nothing", async () => {
		const edge = impatient();
		const session = crypto.randomUUID();
		const title = `Plan ${crypto.randomUUID()}`;
		const command = `echo ${crypto.randomUUID()}`;
		const cwd = "/Users/ada/projects/loopback";
		const plan = { plan: `# ${title}\n\nOne step.`, planFile: "/p.md", session, agent: "" };
		const permission = { tool: "Bash", input: JSON.stringify({ command }), session, agent: "" };

		for (const [path, input] of [
			["/agent/plans", plan],
			["/agent/permissions", permission],
			["/agent/plans", { ...plan, cwd, project: "loopback" }],
			["/agent/permissions", { ...permission, cwd, project: "loopback" }],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- each hook's route is called in turn, so a refusal names the route it came from
			const refused = await api(path, { ...json(input, "PUT"), edge });
			expect(refused.status, path).toBe(400);
			// oxlint-disable-next-line no-await-in-loop -- each refusal is read once its call has answered
			expect(await refused.json(), path).toMatchObject({ code: "request.invalid" });
		}

		const tool = await callTool("ask_permission", permission, { edge, declare: false });

		// The hook's call is never an error: it decides nothing, so the harness's own prompt does.
		expect(withoutMeta(tool.result)).toEqual(NO_DECISION);

		const named = await callTool(
			"ask_permission",
			{ ...permission, cwd, project: "loopback" },
			{ edge, declare: false },
		);

		expect(withoutMeta(named.result)).toEqual(NO_DECISION);

		const asks = await openAsks();
		expect(asks.filter((ask) => ask.kind === "review" && ask.prompt.title === title)).toEqual([]);
		expect(
			asks.filter(
				(ask) =>
					ask.kind === "question" && ask.prompt.questions[0]?.question === `Run "${command}"?`,
			),
		).toEqual([]);
	});
});

describe("admission", () => {
	it("is handed the request's scope: its id, and a waitUntil the request waits on", async () => {
		const seen: Array<string> = [];
		let recorded = false;

		const admit: Admit = async (_admitted, _request, scope) => {
			seen.push(scope.requestId);
			scope.waitUntil(
				Promise.resolve().then(() => {
					recorded = true;
				}),
			);

			return undefined;
		};

		const edge = deploy({ admit: () => admit });

		const response = await fetchEdge(
			`${BASE}/whoami`,
			{
				headers: {
					Authorization: `Bearer ${TOKENS.owner.inbox}`,
					"cf-ray": "0123456789abcdef-LHR",
				},
			},
			edge,
		);

		expect(response.status).toBe(200);
		expect(seen).toEqual(["0123456789abcdef-LHR"]);
		expect(recorded).toBe(true);
	});
});
