import { z } from "zod";
import type { Admitted, McpPart, Mount, MountCall, MountCores } from "../../src/edge/index.ts";
import { declaresTasks } from "../../src/edge/generated/mcp-runtime.gen.ts";
import type { CreateTaskParams, Task } from "../../src/edge/generated/mcp-runtime.gen.ts";

/** A mount's part of the MCP server that adds nothing to it: no tools and no tasks. */
export const NO_MCP: McpPart = {
	register: () => undefined,
	owns: () => false,
	store: () => ({
		create: () => Promise.reject(new Error("The fixture mount makes no task.")),
		get: () => Promise.resolve(undefined),
		update: () => Promise.resolve(false),
		cancel: () => Promise.resolve(false),
	}),
};

/** The fixture part's one tool, which answers with a task to a client that declares Tasks. */
export const FIXTURE_TOOL = "fixture_wait";

/** What each progress notification of the fixture tool's wait says. */
export const FIXTURE_PROGRESS = "Waiting on the fixture";

/**
 * What the fixture's tool takes: what to say; a diagram's `syntax`, which the inbox's listing would
 * narrow to Mermaid; and whether to fail, as a tool whose core broke does.
 */
export const FixtureInput = z.strictObject({
	say: z.string(),
	syntax: z.string().optional(),
	fail: z.boolean().optional(),
});

/**
 * What the fixture's tool answers a call it doesn't make a task of: what it was told to say, and the
 * request it was handed, as the edge hands it, and the wait and check that request makes.
 */
export interface FixtureAnswer {
	readonly said: string;
	readonly requestId: string;
	/** Whether the wait carries a call's name (`Wait.call`), which only the inbox's waits do. */
	readonly named: boolean;
	readonly budgetMs: number;
	readonly keepAliveMs: number;
	/** How long one check of a task is held (`MountRequest.check`). */
	readonly holdMs: number;
	readonly expiresAt: number | null;
	/** What the program that called it calls itself (`MountRequest.client`). */
	readonly client: string | null;
}

/** A new task id of the fixture part's: its name, a dot, and a UUID. */
export const fixtureTaskId = (): string => `fixture.${crypto.randomUUID()}`;

/** The task ids the fixture part makes, and only those. */
const FIXTURE_TASK = /^fixture\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One thing the fixture part was asked of its tasks, by method. */
export type Heard =
	| {
			readonly method: "create";
			readonly context: CreateTaskParams["context"];
			readonly principal: string | undefined;
			readonly ttlMs: number | null;
			readonly pollIntervalMs: number | undefined;
	  }
	| {
			readonly method: "get" | "update" | "cancel";
			readonly taskId: string;
			readonly principal: string | undefined;
	  };

/** A task the fixture part holds, with the principal it was made for, and whether it was cancelled. */
interface Held {
	readonly task: Task;
	readonly principal: string | undefined;
	cancelled: boolean;
}

/**
 * A mount's part of the MCP server for the edge's tests: one tool, `fixture_wait`, which answers a
 * client that declares Tasks with a task, made through the part's `MountTasks`, and any other with
 * what it was told to say and the request it was handed (`FixtureAnswer`), after telling it one lap
 * of progress. A call told to `fail` is answered through the request's `failed`.
 *
 * Its store holds its tasks in memory for the isolate's life, each bound to the principal it was made
 * for, as a store must: a task asked for under another principal is answered as one that isn't
 * there. Everything the part is asked of its tasks is kept in `heard`, in order.
 */
export const fixturePart = () => {
	const heard: Array<Heard> = [];
	const tasks = new Map<string, Held>();

	/** The task `taskId`, when it is held for this principal. */
	const held = (taskId: string, principal: string | undefined): Held | undefined => {
		const found = tasks.get(taskId);

		return found?.principal === principal ? found : undefined;
	};

	const part: McpPart = {
		register: (server, made, request) => {
			server.registerTool(
				FIXTURE_TOOL,
				{ description: "Wait on the fixture.", inputSchema: FixtureInput },
				async ({ say, fail }, context) => {
					if (fail === true) {
						return request.failed(new Error("The fixture's tool broke."));
					}

					if (declaresTasks(context)) {
						return made.create(context, { context: { say } });
					}

					const wait = request.wait(context, FIXTURE_PROGRESS);
					await wait.progress(1);

					const answer: FixtureAnswer = {
						said: say,
						requestId: request.requestId,
						named: "call" in wait,
						budgetMs: wait.budgetMs,
						keepAliveMs: wait.keepAliveMs,
						holdMs: request.check().budgetMs,
						expiresAt: Number.isFinite(request.expiresAt) ? request.expiresAt : null,
						client: request.client(context) ?? null,
					};

					return { content: [{ type: "text", text: JSON.stringify(answer) }] };
				},
			);
		},
		owns: (taskId) => FIXTURE_TASK.test(taskId),
		store: () => ({
			create: async ({ context, principal, ttlMs, pollIntervalMs }) => {
				heard.push({ method: "create", context, principal, ttlMs, pollIntervalMs });
				const at = new Date().toISOString();

				const task: Task = {
					taskId: fixtureTaskId(),
					status: "working",
					createdAt: at,
					lastUpdatedAt: at,
					ttlMs,
					pollIntervalMs,
				};

				tasks.set(task.taskId, { task, principal, cancelled: false });

				return task;
			},
			get: async (taskId, access) => {
				heard.push({ method: "get", taskId, principal: access?.principal });
				const found = held(taskId, access?.principal);

				if (found === undefined) {
					return undefined;
				}

				return found.cancelled
					? { ...found.task, status: "cancelled" }
					: { ...found.task, status: "working" };
			},
			update: async (taskId, _responses, access) => {
				heard.push({ method: "update", taskId, principal: access?.principal });

				return held(taskId, access?.principal) !== undefined;
			},
			cancel: async (taskId, access) => {
				heard.push({ method: "cancel", taskId, principal: access?.principal });
				const found = held(taskId, access?.principal);

				if (found !== undefined) {
					found.cancelled = true;
				}

				return found !== undefined;
			},
		}),
	};

	return { part, heard };
};

/** What the fixture mount's paths answer by default: who it was served for, and the path asked. */
export interface Answered {
	readonly workspace: string;
	readonly actor: string;
	readonly path: string;
}

/** The fixture mount's core: it says what it is told. */
export interface FixtureCore {
	readonly say: (what: string) => Promise<string>;
}

/** A core of the fixture mount's, which keeps what it was told in `told`. */
export const fixtureCore = (told: Array<string> = []): FixtureCore => ({
	say: async (what) => {
		told.push(what);

		return what;
	},
});

/** The fixture mount's default answer: the caller it was served for, and the path asked. */
const answered = async (
	request: Request,
	{ admitted }: MountCall<FixtureCore>,
): Promise<Response> =>
	Response.json({
		workspace: admitted.access.workspace,
		actor: admitted.access.actor.id,
		path: new URL(request.url).pathname,
	} satisfies Answered);

/**
 * A mount for the edge's tests, `fixture`, on `/fixture/*`. It serves the callers `serves` says, every
 * one unless told, and answers each request to its paths as `answer` says, by default with the caller
 * it was served for and the path asked (`Answered`), with `mcp` as its part of the MCP server, which
 * adds nothing unless given, declaring the fixture part's one tool when given a part, and `cores` as
 * its cores, one that says what it is told unless given. Each caller the edge asks it about is kept in
 * `asked`, in order, and each call it was handed in `calls`.
 */
export const fixture = (
	serves: (admitted: Admitted) => boolean | Promise<boolean> = () => true,
	answer: (request: Request, call: MountCall<FixtureCore>) => Promise<Response> = answered,
	mcp: McpPart = NO_MCP,
	cores: (env: Env) => MountCores<FixtureCore> = () => () => fixtureCore(),
) => {
	const asked: Array<Admitted> = [];
	const calls: Array<MountCall<FixtureCore>> = [];

	const mount: Mount<Env, FixtureCore> = {
		name: "fixture",
		paths: ["/fixture/*"],
		headers: {},
		skills: {},
		tools: mcp === NO_MCP ? [] : [FIXTURE_TOOL],
		extensions: [],
		cores,
		serves: () => (admitted) => {
			asked.push(admitted);

			return serves(admitted);
		},
		serve: (call) => {
			calls.push(call);

			return { fetch: async (request) => answer(request, call), mcp };
		},
	};

	return { mount, asked, calls };
};
