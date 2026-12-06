import type { MountRequest, MountTasks } from "@loopbacktools/server/edge";
import { Result, Schema } from "effect";
import { Name, Page } from "../contract/schema.ts";
import { pageShown, waitAnswer } from "../domain/text.ts";
import { StartedWait, WaitTaskState } from "../rpc.ts";
import type { Wait } from "../rpc.ts";
import { completed, toolResult } from "./generated/mcp-runtime.gen.ts";
import type { DetailedTask, TaskStore, ToolTasks } from "./generated/mcp-runtime.gen.ts";
import type { ToolCall } from "./generated/mcp.gen.ts";
import { wait_for_messagesResponses } from "./generated/schemas.gen.ts";
import { asName, settle, UndeclaredRefusal, unnamedWait, waitRefused } from "./handlers.ts";
import type { MessagesCall, Served } from "./handlers.ts";

/**
 * `wait_for_messages` as a task (docs/messages.md, "Waking"), under the edge's one Tasks extension,
 * as a mount's part serves its tasks (`McpPart`): the policy that answers a call with one, and the
 * store that holds them. The core keeps each task in its board, with its times (`WaitTaskState`), so
 * the edge stores nothing; its id is the core's own, the board's name, a dot, and 43 base64url
 * characters (`isWaitTask`). A check, and a call, are held as the edge holds the inbox's, with the
 * waits it hands every part (`MountRequest.check`, `MountRequest.wait`).
 */

/**
 * How soon a client is asked to check a wait task again: a second. Each check is held while the
 * task works (`MountRequest.check`), so one that heard nothing has waited already, and the next can
 * follow at once.
 */
export const AGAIN_POLL_MS = 1000;

/** Whether text is a board's name, as the contract has it. */
const isBoard = Schema.is(Name);

/** What follows the board's name in a wait task's id (`newToken` in src/core/board/names.ts). */
const TASK_TAIL = /^[A-Za-z0-9_-]{43}$/u;

/**
 * Whether a task id is a wait task's: the board's name, a dot, and 43 base64url characters. A board's
 * name holds no dot, so the first is the one after it. No id of the inbox's is one, as each of its
 * holds a colon, which no board's name or base64url does.
 */
export const isWaitTask = (taskId: string): boolean => {
	const dot = taskId.indexOf(".");

	return dot > 0 && isBoard(taskId.slice(0, dot)) && TASK_TAIL.test(taskId.slice(dot + 1));
};

/**
 * What a tool call's caller brings the task policy: the request's call, the request's one Tasks
 * extension, as the part makes its tasks through it (`MountTasks`), and how a failure is answered,
 * which throws what an agent reads: what a setting or a core being updated means, or else only an
 * incident to quote (`MountRequest.failed`).
 */
export interface TaskCaller extends MessagesCall {
	readonly tasks: MountTasks;
	readonly failed: (cause: unknown) => never;
}

/** A wait task's caller, on the one surface a task is answered on. */
const ON_MCP = { surface: "mcp" } as const;

const decodeState = Schema.decodeUnknownSync(Schema.NullOr(WaitTaskState));
const decodeStarted = Schema.decodeUnknownSync(StartedWait);
const decodePage = Schema.decodeUnknownSync(Page);

/**
 * The caller's wait task `taskId` as the core answers it, once its check, held as `wait` allows, is
 * done; `null` for no such task of the caller's person's. The core refuses a check nothing: one it
 * refused is a defect, as `UndeclaredRefusal`.
 */
const stateOf = async (call: Served, taskId: string, wait: Wait) =>
	Result.match(await settle(call, (core) => core.checkWait(call.caller, taskId, wait)), {
		onSuccess: decodeState,
		onFailure: (refusal) => {
			throw new UndeclaredRefusal("tasks/get", refusal._tag);
		},
	});

/**
 * What a completed wait task came to, as `wait_for_messages` answers a blocking call that came to
 * the same, with the `resultType` a blocking answer carries on the wire (`completed`): the entries
 * shown, then the move owed, a wait again (`waitAnswer`), or a refusal, as its claim's, when that has
 * ended, as the agent refusal an agent reads (`waitRefused`). None for a task that is no longer there.
 */
const resultOf = async (call: Served, taskId: string) => {
	const answer = await settle(call, (core) => core.waitResult(call.caller, taskId));
	const declared = { arms: wait_for_messagesResponses, outputSchema: undefined };

	if (Result.isFailure(answer)) {
		return completed(
			await toolResult(declared, "wait_for_messages", waitRefused(ON_MCP)(answer.failure)),
		);
	}

	if (answer.success === null) {
		return undefined;
	}

	const page = decodePage(answer.success);

	return completed(
		await toolResult(declared, "wait_for_messages", {
			status: 200,
			contentType: "text/plain",
			body: waitAnswer(pageShown(page), page),
		}),
	);
};

/**
 * The store of the caller's wait tasks, for one request: the core refuses a task its person's agents
 * didn't start, as one that isn't there.
 *
 * **A task is bound to the caller's person**, as the board keeps it: the store is made for each
 * request and calls the core as that request's caller, so it never reads a caller out of the
 * extension's principal, and a task of another person's is one the core doesn't find.
 *
 * A failure to reach the core, or of the core, is answered through the request's `failed`. `tasks/get`
 * hands the core the wait the request's `check` makes as the check comes, so the core holds a working
 * task's check until something it waits for comes, the task is cancelled, or the wait runs out, and a
 * completed task is answered with what it came to (`resultOf`). `tasks/update`, an acknowledgement,
 * is answered at once, with a check that holds nothing. `tasks/cancel` cancels the task on its board
 * (`MessagesCoreRpc.cancelWait`), which wakes a check held on it, so it answers cancelled, and every
 * check after it does: the board hands over nothing of it, and forgets it a day after it was started.
 */
export const taskStoreFor = (call: Served, request: MountRequest): TaskStore => {
	const onCore = async <A>(work: () => Promise<A>): Promise<A> => {
		try {
			return await work();
		} catch (error) {
			return request.failed(error);
		}
	};

	return {
		/** The task of the wait the policy started: the core holds it before this resolves. */
		create: async (params) => {
			const started = decodeStarted(params.context?.["started"]);

			return {
				taskId: started.taskId,
				status: "working",
				createdAt: started.createdAt,
				lastUpdatedAt: started.createdAt,
				ttlMs: started.ttlMs,
				pollIntervalMs: params.pollIntervalMs ?? AGAIN_POLL_MS,
			};
		},
		get: (taskId) =>
			onCore(async (): Promise<DetailedTask | undefined> => {
				const state = await stateOf(call, taskId, request.check());

				if (state === null) {
					return undefined;
				}

				const task = {
					taskId,
					createdAt: state.createdAt,
					lastUpdatedAt: state.lastUpdatedAt,
					ttlMs: state.ttlMs,
					pollIntervalMs: AGAIN_POLL_MS,
				};

				switch (state.status) {
					case "working":
						return { ...task, status: "working" };
					case "cancelled":
						return { ...task, status: "cancelled" };
					case "completed": {
						const result = await resultOf(call, taskId);

						return result === undefined ? undefined : { ...task, status: "completed", result };
					}
				}
			}),
		/** An acknowledgement: a wait task asks the client nothing, so it holds nothing. */
		update: (taskId) =>
			onCore(
				async () => (await stateOf(call, taskId, { ...request.check(), budgetMs: 0 })) !== null,
			),
		cancel: (taskId) =>
			onCore(async () =>
				Result.match(await settle(call, (core) => core.cancelWait(call.caller, taskId)), {
					onSuccess: (state) => decodeState(state) !== null,
					onFailure: (refusal) => {
						throw new UndeclaredRefusal("tasks/cancel", refusal._tag);
					},
				}),
			),
	};
};

/** The wait `decide` started for each call, by the call, for `create` to make its task of. */
const STARTED = new WeakMap<ToolCall, StartedWait>();

/**
 * Which calls answer with a task, and how: `wait_for_messages` alone, built once per isolate, each
 * call bringing its caller.
 *
 * `decide` starts the wait as a task on its board, as a call for a name is, an agent's alone
 * (`asName`). A wait refused, before the core as one that names no token is (`unnamedWait`), or by
 * it, runs inline, where the blocking handler is refused the same way, as a client without Tasks is
 * answered. A failure is answered through the call's `failed`, as the blocking call answers it.
 */
export const WAIT_TASKS: ToolTasks<TaskCaller, ToolCall> = {
	operations: ["wait_for_messages"],
	async decide(call, caller) {
		if (call.operationId !== "wait_for_messages") {
			return "inline";
		}

		if (unnamedWait(call.input) !== undefined) {
			return "inline";
		}

		try {
			const input = call.input;

			const started = await (input.as === undefined ? settle : asName)(caller, (core) =>
				core.startWait(caller.caller, input),
			);

			if (Result.isFailure(started)) {
				return "inline";
			}

			STARTED.set(call, decodeStarted(started.success));

			return "task";
		} catch (error) {
			return caller.failed(error);
		}
	},
	async create(call, caller, context) {
		try {
			const started = STARTED.get(call);

			if (started === undefined) {
				throw new Error(`No wait was started for this ${call.operationId} call.`);
			}

			return await caller.tasks.create(context, {
				ttlMs: started.ttlMs,
				pollIntervalMs: AGAIN_POLL_MS,
				context: { started },
			});
		} catch (error) {
			return caller.failed(error);
		}
	},
};
