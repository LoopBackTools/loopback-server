/**
 * COPIED from @loopbacktools/server 0.8.7: the waits of packages/server/src/edge/wait.ts, and
 * the task store and policy of packages/server/src/edge/mcp/tasks.ts. It stays a copy until the
 * plumbing both products share is extracted (docs/messages.md, "The order", step 4), which merges it
 * back. Change both or neither.
 *
 * Adapted from the server's: a wait task is `wait_for_messages`' alone, and its id is the core's own,
 * the board's name, a dot, and 43 base64url characters, since no other tool answers with a task to
 * tell it from. The core keeps the task in its board, with its times (`WaitTaskState`), so the edge
 * stores nothing. A task's cancel stops following it, and asks the board nothing (`taskStoreFor`).
 */
import { holdFor, waitFor } from "@loopbacktools/server/edge";
import { Result, Schema } from "effect";
import { Page } from "../contract/schema.ts";
import { pageShown, waitAnswer } from "../domain/text.ts";
import { DEPARTURES, StartedWait, WaitTaskState } from "../rpc.ts";
import type { Departed, Wait } from "../rpc.ts";
import { completed, toolResult } from "./generated/mcp-runtime.gen.ts";
import type {
	DetailedTask,
	TasksExtension,
	TaskStore,
	ToolTasks,
} from "./generated/mcp-runtime.gen.ts";
import type { ToolCall } from "./generated/mcp.gen.ts";
import { wait_for_messagesResponses } from "./generated/schemas.gen.ts";
import { settle, UndeclaredRefusal } from "./handlers.ts";
import type { MessagesCall } from "./handlers.ts";
import { refusalOf } from "./refusals.ts";

/** A way the edge hears that its caller has gone: a signal, and what its aborting means. */
export interface Departure {
	readonly signal: AbortSignal;
	/** What the signal's aborting means, which the core notes: one of `DEPARTURES`, nothing else. */
	readonly means: Departed;
}

/**
 * What a callback says once its caller has gone, to the core that called it: thrown, so the core
 * leaves what came for the caller's next wait. Its message is the fixed text of the departure heard
 * (`DEPARTURES`), which the core names, and nothing else: never why the signal says it aborted,
 * which could be anything.
 */
export class CallerGone extends Error {
	override readonly name = "CallerGone";
	constructor(departure: Departure) {
		super(DEPARTURES[departure.means]);
	}
}

/**
 * The wait the edge hands the core for one blocking call, on every surface: as long as the plan
 * allows and the caller's credential lasts, with a `progress` that says whether the caller is still
 * there.
 *
 * The edge hears that its client has gone from its request's `signal`, and from any other departure
 * the surface gives, as MCP gives the SDK's end of the call. A callback the core makes into a request
 * whose client has left may still answer, so its answering proves nothing: `progress` throws
 * `CallerGone` once any of the signals has aborted, the request's checked first. The core then stops
 * waiting, and what came is left where it was, the name's cursor unmoved, for the caller's next wait.
 * Until then `progress` tells the client the call is alive with `tell`, which a surface that says
 * nothing until it answers, as HTTP, leaves out.
 *
 * The runtime aborts the request's signal on a client's disconnect only with the
 * `enable_request_signal` compatibility flag, or a compatibility date of 2026-11-17 or later, so a
 * deployment needs one of them.
 *
 * A client that cancels the call without leaving, as a 2025-era MCP client does on a request of its
 * own, aborts neither signal: a surface that can hear that cancel names the call (`named`).
 */
export const waitOn = (
	call: Pick<MessagesCall, "signal" | "budgets" | "expiresAt">,
	tell: (step: number) => Promise<void> = async () => {},
	also: ReadonlyArray<Departure> = [],
	named?: string,
): Wait => {
	const departures: ReadonlyArray<Departure> = [{ signal: call.signal, means: "signal" }, ...also];

	const stillThere = () => {
		const gone = departures.find((departure) => departure.signal.aborted);

		if (gone !== undefined) {
			throw new CallerGone(gone);
		}
	};

	const wait: Wait = {
		budgetMs: waitFor(call.budgets, call.expiresAt),
		keepAliveMs: call.budgets.keepAliveMs,
		progress: async (step) => {
			stillThere();
			await tell(step);
		},
	};

	return named === undefined ? wait : { ...wait, call: named };
};

/**
 * The wait the edge hands the core for one check of a task (`tasks/get`), which the core holds while
 * the task works: for the plan's hold, cut short before the caller's credential runs out
 * (`holdFor`), with a `progress` that says whether the caller is still there, as a blocking call's
 * does (`waitOn`), from the request's signal and any other departure the surface gives (`also`). It
 * tells the client nothing: a task's check sends no progress.
 */
export const checkOn = (
	call: Pick<MessagesCall, "signal" | "budgets" | "expiresAt">,
	also: ReadonlyArray<Departure> = [],
): Wait => ({
	...waitOn(call, undefined, also),
	budgetMs: holdFor(call.budgets, call.expiresAt),
});

/**
 * How soon a client is asked to check a wait task again: a second. Each check is held while the
 * task works (`checkOn`), so one that heard nothing has waited already, and the next can follow at
 * once.
 */
export const AGAIN_POLL_MS = 1000;

/**
 * What a tool call's caller brings the task policy and the task store: the request's call, the Tasks
 * extension the request is served, and how a failure is answered, which throws what an agent reads:
 * what a setting or a core being updated means, or else only an incident to quote.
 */
export interface TaskCaller extends MessagesCall {
	readonly tasks: TasksExtension;
	readonly failed: (cause: unknown) => never;
}

const decodeState = Schema.decodeUnknownSync(Schema.NullOr(WaitTaskState));
const decodeStarted = Schema.decodeUnknownSync(StartedWait);
const decodePage = Schema.decodeUnknownSync(Page);

/**
 * The caller's wait task `taskId` as the core answers it, once its check, held as `wait` allows, is
 * done; `null` for no such task of the caller's person's. The core refuses a check nothing: one it
 * refused is a defect, as `UndeclaredRefusal`.
 */
const stateOf = async (call: MessagesCall, taskId: string, wait: Wait) =>
	Result.match(await settle(call, "checkWait", call.core.checkWait(call.caller, taskId, wait)), {
		onSuccess: decodeState,
		onFailure: (refusal) => {
			throw new UndeclaredRefusal("tasks/get", refusal._tag);
		},
	});

/**
 * What a completed wait task came to, as `wait_for_messages` answers a blocking call that came to
 * the same, with the `resultType` a blocking answer carries on the wire (`completed`): the entries
 * shown, then the move owed, a wait again (`waitAnswer`), or a refusal, as its claim's, when that has
 * ended. None for a task that is no longer there.
 */
const resultOf = async (call: MessagesCall, taskId: string) => {
	const answer = await settle(call, "waitResult", call.core.waitResult(call.caller, taskId));
	const declared = { arms: wait_for_messagesResponses, outputSchema: undefined };

	if (Result.isFailure(answer)) {
		const { status, code, message } = refusalOf(answer.failure);

		return completed(
			await toolResult(declared, "wait_for_messages", {
				status,
				contentType: "application/json",
				body: { code, message },
			}),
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
 * A store bound to one request's call: the core refuses a task its person's agents didn't start, as
 * one that isn't there.
 *
 * **A task is bound to the caller's person**, as the board keeps it: the store is made for each
 * request and calls the core as that request's caller, so it never reads a caller out of the
 * extension's principal, and a task of another person's is one the core doesn't find.
 *
 * A failure to reach the core, or of the core, is answered through the request's `failed`. `tasks/get`
 * hands the core the wait `check` makes as the check comes (`checkOn`), so the core holds a working
 * task's check until something it waits for comes, or the wait runs out, and a completed task is
 * answered with what it came to (`resultOf`). `tasks/update`, an acknowledgement, and `tasks/cancel`
 * are answered at once, each with a check that holds nothing: a cancel stops the client following
 * the task, and the board hands over nothing of it unless it is checked again, and forgets it a day
 * after it was started.
 */
export const taskStoreFor = ({
	call,
	failed,
	check,
}: {
	readonly call: MessagesCall;
	readonly failed: (cause: unknown) => never;
	readonly check: () => Wait;
}): TaskStore => {
	const onCore = async <A>(work: () => Promise<A>): Promise<A> => {
		try {
			return await work();
		} catch (error) {
			return failed(error);
		}
	};

	/** Whether the task is there, by a check that holds nothing. */
	const found = (taskId: string) =>
		onCore(async () => (await stateOf(call, taskId, { ...check(), budgetMs: 0 })) !== null);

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
				const state = await stateOf(call, taskId, check());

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

				if (state.status === "working") {
					return { ...task, status: "working" };
				}

				const result = await resultOf(call, taskId);

				return result === undefined ? undefined : { ...task, status: "completed", result };
			}),
		update: found,
		cancel: found,
	};
};

/** The wait `decide` started for each call, by the call, for `create` to make its task of. */
const STARTED = new WeakMap<ToolCall, StartedWait>();

/**
 * Which calls answer with a task, and how: `wait_for_messages` alone, built once per isolate, each
 * call bringing its caller.
 *
 * `decide` starts the wait as a task on its board. A wait the board refuses runs inline, where the
 * blocking handler is refused the same way, as a client without Tasks is answered. A failure is
 * answered through the call's `failed`, as the blocking call answers it.
 */
export const WAIT_TASKS: ToolTasks<TaskCaller, ToolCall> = {
	operations: ["wait_for_messages"],
	async decide(call, caller) {
		if (call.operationId !== "wait_for_messages") {
			return "inline";
		}

		try {
			const started = await settle(
				caller,
				"startWait",
				caller.core.startWait(caller.caller, call.input),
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
