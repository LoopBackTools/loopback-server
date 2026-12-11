import { Predicate } from "effect";
import type { AskOutcome, AskRead, CoreCalls, TaskView, Wait } from "../../rpc/types.ts";
import type { AgentCaller } from "../agent.ts";
import type { ToolCall } from "../generated/mcp.gen.ts";
import { completed, TasksExtension, toolResult } from "../generated/mcp-runtime.gen.ts";
import type {
	CreateTaskOptions,
	DetailedTask,
	ResponseArm,
	TasksExtensionOptions,
	TaskStore,
	ToolTasks,
} from "../generated/mcp-runtime.gen.ts";
import type { MountTasks } from "../mount.ts";
import {
	ask_questionResponses,
	read_askResponses,
	request_actionResponses,
	request_reviewResponses,
	send_updateResponses,
	update_askResponses,
} from "../generated/schemas.gen.ts";

/**
 * An agent's asks as MCP tasks. A tool call whose request declares the Tasks extension opens its ask
 * and answers at once with a task, which the agent's client polls until the person replies; a call
 * whose request doesn't blocks for the reply as ever. So does an agent's move that hands an ask back
 * to the person. The core keeps the task: it is the ask, and the agent's turn on it, so the edge
 * stores nothing.
 */

/**
 * The tools that open an ask and bring the person's reply. `send_update` brings one only when they
 * ask something about the update, so a client without Tasks is answered at once, and one with Tasks
 * follows it as a task, which completes with their first reply: read, a question back, or dismissed.
 */
export const OPENING_OPERATIONS = [
	"ask_question",
	"request_review",
	"request_action",
	"send_update",
] as const;

/**
 * The tools that answer with a task: the ones that open an ask, `update_ask`, whose move may hand
 * the ask back to the person and wait for their reply, and `read_ask`, which waits for the person's
 * decision on a permission prompt a hook put to them. A move that doesn't hand the ask back, and any
 * other read, is answered inline.
 *
 * Never the hooks' `review_plan` and `ask_permission`: a hook reads its decision from the call's own
 * text, so each answers inline, even to a client declaring Tasks. Nor `permission_denied`, which
 * waits for nothing: it answers inline at once, saying it sent its update.
 */
export const TASK_OPERATIONS = [...OPENING_OPERATIONS, "update_ask", "read_ask"] as const;

type TaskOperation = (typeof TASK_OPERATIONS)[number];

/**
 * The tools whose task means the agent has asked the person something, and waits on their answer:
 * every one that answers with a task but `send_update`, whose update asks nothing of them, though a
 * task follows it, and `read_ask`, which asks nothing itself: the prompt it waits on is a hook's. A
 * turn that ends on a question while one of these is followed in the background has asked it
 * already, as the Loopback plugin's Stop hook reads a background task.
 */
export const ASKING_OPERATIONS: ReadonlyArray<Exclude<TaskOperation, "send_update" | "read_ask">> =
	TASK_OPERATIONS.filter(
		(operation): operation is Exclude<TaskOperation, "send_update" | "read_ask"> =>
			operation !== "send_update" && operation !== "read_ask",
	);

const isTaskOperation = (operationId: string): operationId is TaskOperation =>
	TASK_OPERATIONS.some((listed) => listed === operationId);

/** What each task tool answers, as the contract declares it: what its blocking call is answered by. */
const ARMS: Readonly<Record<TaskOperation, ReadonlyArray<ResponseArm>>> = {
	ask_question: ask_questionResponses,
	request_review: request_reviewResponses,
	request_action: request_actionResponses,
	send_update: send_updateResponses,
	update_ask: update_askResponses,
	read_ask: read_askResponses,
};

/**
 * `<operationId>:<askId>:<turn>`, the core's task id behind the operation's name. It reaches only the
 * caller's own space, whose every ask the caller may already read.
 */
export const taskIdOf = (operationId: TaskOperation, coreTaskId: string): string =>
	`${operationId}:${coreTaskId}`;

/** The operation and the core's task a task id names, or nothing for an id no task tool made. */
export const taskOf = (
	taskId: string,
): { operationId: TaskOperation; coreTaskId: string } | undefined => {
	const split = taskId.indexOf(":");

	if (split < 0) {
		return undefined;
	}

	const operationId = taskId.slice(0, split);
	const coreTaskId = taskId.slice(split + 1);

	return isTaskOperation(operationId) && coreTaskId !== ""
		? { operationId, coreTaskId }
		: undefined;
};

/**
 * Whether a task id is the inbox's: one a task tool made (`taskIdOf`), its operation's name and a
 * colon first. No mount's task id may be one.
 */
export const inboxOwns = (taskId: string): boolean => taskOf(taskId) !== undefined;

/**
 * A task's state as the Tasks extension serves it, from the core's view of it.
 *
 * Its retention is unlimited, `ttlMs: null`: the core keeps an ask until its space is erased, and
 * the task with it. Its completed result is what the blocking call answers on MCP for the same
 * reply, the text alone, through the operation's own declared responses, with the `resultType` a
 * blocking answer carries on the wire.
 */
const detailed = async (
	taskId: string,
	operationId: TaskOperation,
	view: TaskView,
): Promise<DetailedTask> => {
	const task = {
		taskId,
		createdAt: view.createdAt,
		lastUpdatedAt: view.lastUpdatedAt,
		ttlMs: null,
		pollIntervalMs: view.pollIntervalMs,
	};

	switch (view.status) {
		case "working":
			return { ...task, status: "working", statusMessage: view.message };
		case "cancelled":
			return { ...task, status: "cancelled" };
		case "completed": {
			const answer = await toolResult(
				{ arms: ARMS[operationId], outputSchema: undefined },
				operationId,
				{ status: 200, contentType: "text/plain", body: view.message },
			);

			return { ...task, status: "completed", result: completed(answer) };
		}
	}
};

/**
 * A store bound to one request's caller and core: the core refuses a task its space doesn't hold.
 *
 * **A task is bound to the caller's space**, the unit a token opens: every actor in a space already
 * reads every ask in it. The store is made for each request and calls the core as that request's
 * caller, so it never reads a caller out of the extension's principal. A task of another space is one
 * the core doesn't find in the caller's, and is answered as a task that never was. That is what
 * refuses another principal, so `access` is not consulted.
 *
 * The core is the request's own, reached the first time a method needs it. A failure to reach it, or
 * of the core, is answered as the blocking call answers it, through the request's `failed`: what a
 * setting or a core being updated means, or else only an incident to quote.
 *
 * `tasks/get` hands the core the wait `check` makes as the check comes (`checkOn`), so the core holds
 * a working task's check until there is news, or the wait runs out. `tasks/update`, an
 * acknowledgement, is answered at once.
 */
export const taskStoreFor = (
	agent: Pick<AgentCaller, "caller" | "core" | "failed"> & { readonly check: () => Wait },
): TaskStore => {
	const onCore = async <A>(work: (core: CoreCalls) => Promise<A>): Promise<A> => {
		try {
			return await work(await agent.core());
		} catch (error) {
			return agent.failed(error);
		}
	};

	/** One call on a task the id names, `null` for one the caller's space does not hold. */
	const onTask = async <A>(
		taskId: string,
		work: (core: CoreCalls, task: NonNullable<ReturnType<typeof taskOf>>) => Promise<A | null>,
	): Promise<A | null> => {
		const task = taskOf(taskId);

		return task === undefined ? null : onCore((core) => work(core, task));
	};

	return {
		/** The task of the ask the policy opened: the core holds it before this resolves. */
		create: async (params) => {
			const taskId = params.context?.["taskId"];
			const at = params.context?.["at"];

			if (!Predicate.isString(taskId) || !Predicate.isString(at)) {
				throw new Error("A task was created without the ask the core opened for it.");
			}

			return params.pollIntervalMs === undefined
				? { taskId, status: "working", createdAt: at, lastUpdatedAt: at, ttlMs: null }
				: {
						taskId,
						status: "working",
						createdAt: at,
						lastUpdatedAt: at,
						ttlMs: null,
						pollIntervalMs: params.pollIntervalMs,
					};
		},
		get: async (taskId) =>
			(await onTask(taskId, async (core, { operationId, coreTaskId }) => {
				const view = await core.followTask(agent.caller, coreTaskId, undefined, agent.check());

				return view === null ? null : detailed(taskId, operationId, view);
			})) ?? undefined,
		/**
		 * An acknowledgement: these tasks never ask the client for input. It is no check, so it holds
		 * nothing and shows no agent following the task: a wait with no time to hold.
		 */
		update: async (taskId) =>
			(await onTask(taskId, (core, { coreTaskId }) =>
				core.followTask(agent.caller, coreTaskId, undefined, { ...agent.check(), budgetMs: 0 }),
			)) !== null,
		/** Stops following the reply. The ask stays open, and the person can still answer it. */
		cancel: async (taskId) =>
			(await onTask(taskId, (core, { coreTaskId }) =>
				core.cancelTask(agent.caller, coreTaskId),
			)) !== null,
	};
};

/**
 * A tool call's caller, with the request's one Tasks extension, as the inbox's part of the server
 * makes its tasks through it (`MountTasks`).
 */
type TaskCaller = AgentCaller & { readonly tasks: MountTasks };

type Started = Extract<AskOutcome, { readonly outcome: "started" }>;

/** The ask `decide` opened for each call, by the call, for `create` to make its task of. */
const STARTED = new WeakMap<ToolCall, Started>();

/**
 * Opens the call's ask, or makes its move, without a wait, which the core answers with the task that
 * follows it. For a caller refused new asks, the core is asked only to continue one already open.
 */
const open = (
	core: CoreCalls,
	agent: AgentCaller,
	call: ToolCall,
): Promise<AskOutcome | AskRead> => {
	const mode = agent.refuseNewAsk === undefined ? undefined : "continue";

	switch (call.operationId) {
		case "ask_question":
			return core.askQuestion(agent.caller, call.input, agent.client, undefined, mode);
		case "request_review":
			return core.requestReview(agent.caller, call.input, agent.client, undefined, mode);
		case "request_action":
			return core.requestAction(agent.caller, call.input, agent.client, undefined, mode);
		case "send_update":
			return core.sendUpdate(agent.caller, call.input, agent.client, undefined, mode);
		case "update_ask":
			return core.updateAsk(agent.caller, call.input, undefined);
		case "read_ask":
			return core.readAsk(agent.caller, call.input, undefined);
		default:
			throw new Error(`${call.operationId} does not answer with a task.`);
	}
};

/**
 * Which calls answer with a task, and how: built once per isolate, each call bringing its caller.
 *
 * `decide` opens the ask, or makes the move. An ask the space refuses runs inline, where the blocking
 * handler is refused the same way and answers the declared 422, as a client without tasks is
 * answered. So does a move that hands nothing back, which the blocking handler makes again: a retry
 * of a move rejoins it, so it answers what the move did, and changes nothing. A call that would open
 * a new ask for a caller refused them opens nothing and runs inline too, where its handler answers
 * the refusal, and so does every call of a caller refused all, which reaches no core. A failure is
 * answered through the call's `failed`, as the blocking call answers it.
 */
export const TASK_POLICY: ToolTasks<TaskCaller, ToolCall> = {
	operations: TASK_OPERATIONS,
	async decide(call, agent) {
		if (agent.refusedAll === true) {
			return "inline";
		}

		try {
			const outcome = await open(await agent.core(), agent, call);

			switch (outcome.outcome) {
				case "refused":
				case "paused":
				case "not_opened":
				case "done":
				case "read":
					return "inline";
				case "started":
					STARTED.set(call, outcome);

					return "task";
				default:
					throw new Error(`The core answered "${outcome.outcome}" to a call made without a wait.`);
			}
		} catch (error) {
			return agent.failed(error);
		}
	},
	async create(call, agent, context) {
		try {
			const started = STARTED.get(call);

			if (started === undefined || !isTaskOperation(call.operationId)) {
				throw new Error(`No ask was opened for this ${call.operationId} call.`);
			}

			return await agent.tasks.create(context, {
				context: { taskId: taskIdOf(call.operationId, started.taskId), at: started.at },
			});
		} catch (error) {
			return agent.failed(error);
		}
	},
};

/** One part of the MCP server's tasks, the inbox's or a mount's: the ids it owns, and its store. */
export interface TaskPart {
	/** Who it is, as a defect names it: `the inbox`, or a mount's name. */
	readonly name: string;
	readonly owns: (taskId: string) => boolean;
	readonly store: TaskStore;
}

/**
 * The part a task is being made for, and the context it was made with, by the object that stands for
 * that context in the one Tasks extension's `create`: the extension hands its store the context it
 * was given, as it is.
 */
const MAKING = new WeakMap<
	object,
	{ readonly part: TaskPart; readonly context: CreateTaskOptions["context"] }
>();

/** The request's one Tasks extension, and how each part of its server makes its tasks through it. */
export interface PartsTasks {
	readonly extension: TasksExtension;
	readonly tasksFor: (part: TaskPart) => MountTasks;
}

/**
 * The request's one Tasks extension, over every part of its server: the inbox's, and each served
 * mount's. A server serves one, as the MCP SDK attaches one, so the parts' tasks share its
 * `tasks/get`, `tasks/update` and `tasks/cancel`, each sent to the part that owns the task's id
 * (`TaskPart.owns`), with the `access` the extension names, and an id no part owns answered as a task
 * that never was. Two parts that own one id are a defect, answered through `failed`.
 *
 * Each part makes its tasks through the `MountTasks` `tasksFor` hands it, whose `create` is the
 * extension's own, bound to the caller (`options.principal`), and reaches that part's store with the
 * context the part gave it. A task whose id isn't the part's alone is refused as it is made: no later
 * check could reach it.
 */
export const partsTasks = (
	parts: ReadonlyArray<TaskPart>,
	failed: (cause: unknown) => never,
	options: TasksExtensionOptions,
): PartsTasks => {
	/** The parts that own a task id. */
	const owning = (taskId: string) => parts.filter((part) => part.owns(taskId));

	/** The one part that owns a task id, if one does: two are a defect. */
	const owner = (taskId: string): TaskPart | undefined => {
		const found = owning(taskId);

		return found.length > 1
			? failed(
					new Error(
						`The task id ${taskId} is owned by ${found.map(({ name }) => name).join(" and ")}.`,
					),
				)
			: found[0];
	};

	const store: TaskStore = {
		create: async ({ context: standing, ...params }) => {
			const making = standing === undefined ? undefined : MAKING.get(standing);

			if (making === undefined) {
				throw new Error("A task was made through no part of the server.");
			}

			const { part, context } = making;

			const task = await part.store.create(context === undefined ? params : { ...params, context });

			const found = owning(task.taskId);

			if (found.length !== 1 || found[0] !== part) {
				throw new Error(`${part.name} made the task ${task.taskId}, whose id isn't its own alone.`);
			}

			return task;
		},
		get: async (taskId, access) => owner(taskId)?.store.get(taskId, access),
		update: async (taskId, inputResponses, access) =>
			(await owner(taskId)?.store.update(taskId, inputResponses, access)) ?? false,
		cancel: async (taskId, access) => (await owner(taskId)?.store.cancel(taskId, access)) ?? false,
	};

	const extension = new TasksExtension(store, options);

	return {
		extension,
		tasksFor: (part) => ({
			create: async (context, made?: CreateTaskOptions) => {
				const standing = Object.freeze({});
				MAKING.set(standing, { part, context: made?.context });

				return extension.create(context, { ...made, context: standing });
			},
		}),
	};
};
