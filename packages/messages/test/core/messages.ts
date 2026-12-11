import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import type {
	ClaimInput,
	Person,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "../../src/contract/index.ts";
import { Boards, Claimed, Page, Posted, REVISION } from "../../src/contract/schema.ts";
import type { CallingAs } from "@loopbacktools/server/rpc";
import { messagesCoreOf } from "../../src/edge/index.ts";
import { messagesCalls, StartedWait, WaitTaskState } from "../../src/rpc/index.ts";
import type { MessagesCoreAdapter } from "../../src/rpc/index.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import type { MessagesCaller, Wait } from "../../src/rpc/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { ADA, everyRowIn } from "./board.ts";
import type { MessagesCore } from "./worker.ts";

/**
 * The tests as a caller of Messages' core, for the lines its adapter writes as it reads a failure: a
 * caller of their own, so no line of theirs is taken for the mount's.
 */
export const TEST_CALLER: CallingAs = {
	service: { name: "loopback-messages-test" },
	event: "test.core_failed",
};

/**
 * Messages' core's binding as it carries the calls, `rpc` and the answer's envelope included: what
 * the core answers a caller that reads the wire itself, or names no `rpc`.
 */
export const rawCore = (): MessagesCoreRpc => messagesCoreOf(env.MESSAGES_CORE);

/**
 * Messages' core as an edge reaches it: `MESSAGES_CORE`, a service binding to this Worker's own
 * `MessagesCore` entrypoint, so every call crosses a real binding into the core, and another into
 * each store it reaches, read through the adapter every caller reads the core through
 * (`messagesCalls`), which names `rpc`, reads the answer, and raises what the core answered it failed
 * with as `CallFailed`.
 */
export const core = (): MessagesCoreAdapter => messagesCalls(rawCore(), TEST_CALLER);

/** The core's binding typed as the entrypoint it binds, for a test of what the runtime makes of it. */
// SAFETY: the test project binds MESSAGES_CORE to this Worker's own MessagesCore entrypoint.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
export const coreService = () => env.MESSAGES_CORE as Service<MessagesCore>;

/** A workspace no test has touched. */
export const freshSpace = () => `space-${crypto.randomUUID()}`;

/**
 * `person` in the workspace `space`, as the edge's gate let them in: the core hears no more, as the
 * edge decides what only one of their agents may do before it calls.
 */
export const callerIn = (space: string, person: Person = ADA): MessagesCaller => ({
	space,
	person,
	revision: REVISION,
});

/** An answer of the core's, as a test reads it: its status, and its body. */
export interface Answered {
	readonly status: number;
	readonly body: unknown;
}

/**
 * What a call to the core answered: its body at 200, decoded by `schema`, never cast, or any other
 * answer as it came, its status and its body, as a refusal's (`refusalOf`); a call that died, as it
 * rejected.
 */
export const answered = <A>(call: PromiseLike<Answered>, schema: Schema.Codec<A, unknown>) =>
	Effect.promise(async (): Promise<Answered> => {
		const { status, body } = await call;

		return { status, body };
	}).pipe(
		Effect.flatMap(({ status, body }) =>
			status === 200
				? Schema.decodeUnknownEffect(schema)(body).pipe(Effect.orDie)
				: Effect.fail({ status, body }),
		),
	);

/** Takes `name` on `board`, or claims a thread with `as`, through the core. */
export const claimVia = (caller: MessagesCaller, input: ClaimInput) =>
	answered(core().claim(caller, input), Claimed);

/** Takes `name` on `board` through the core, and answers the token alone. */
export const tokenVia = (caller: MessagesCaller, board: string, name: string) =>
	Effect.map(claimVia(caller, { board, name }), ({ token }) => token);

/** A post or a reply through the core. */
export const postVia = (caller: MessagesCaller, input: PostInput) =>
	answered(core().post(caller, input), Posted);

/** A release through the core, answering what it answered as JSON. */
export const releaseVia = (caller: MessagesCaller, input: ReleaseInput) =>
	answered(core().release(caller, input), Schema.Json);

/** A read of a board through the core. */
export const readVia = (caller: MessagesCaller, input: ReadInput) =>
	answered(core().read(caller, input), Page);

/** The workspace's boards that have opened, through the core. */
export const boardsVia = (caller: MessagesCaller) => answered(core().boards(caller), Boards);

/**
 * A wait as an edge passes it, which writes down each lap the core tells its caller, by its count,
 * each time it asks whether the caller is still there. Once `leave` is called, the caller has gone,
 * as an edge's client goes: the next `progress` rejects. Its keep-alive is long, so a test sees only
 * the laps a wake brings.
 */
export const recording = (budgetMs = 30_000, keepAliveMs = 20_000) => {
	const laps: Array<number> = [];
	let left = false;

	const told: Wait = {
		budgetMs,
		keepAliveMs,
		progress: async (step) => {
			laps.push(step);

			if (left) {
				throw new Error("The agent's client went away.");
			}
		},
	};

	const wait: Wait = told;

	return {
		wait,
		laps: () => [...laps],
		leave: () => {
			left = true;
		},
	};
};

/** Waits until `ready` holds, trying every 10 ms for at most five seconds. */
export const until = (ready: () => boolean, what: string) =>
	Effect.gen(function* () {
		for (let tries = 0; tries < 500; tries++) {
			if (ready()) {
				return;
			}

			yield* Effect.sleep(10);
		}

		return yield* Effect.die(new Error(`Never ${what}.`));
	});

/**
 * A wait held through the core, begun now and answered later: the call, and its caller's laps. Its
 * socket is open on the board once `open` has run, as the core tells its caller the first lap only
 * once it is. Named `named`, when given, as an edge names a 2025-era client's call.
 */
export const holding = (caller: MessagesCaller, input: WaitInput) => {
	const recorded = recording();
	const call = core().wait(caller, input, recorded.wait);

	return {
		call,
		...recorded,
		open: until(() => recorded.laps().length > 0, "told the caller the first lap"),
	};
};

/** What a held wait through the core answered, once it has: the page it woke with, or none. */
export const waited = (call: PromiseLike<Answered>) => answered(call, Page);

/** A wait held through the core, for as long as `wait` allows. */
export const waitVia = (caller: MessagesCaller, input: WaitInput, wait: Wait) =>
	waited(core().wait(caller, input, wait));

/** A wait started as a task through the core: its task's id. */
export const startWaitVia = (caller: MessagesCaller, input: WaitInput) =>
	Effect.map(startedVia(caller, input), ({ taskId }) => taskId);

/** A wait started as a task through the core, as the core answers it: its id and its times. */
export const startedVia = (caller: MessagesCaller, input: WaitInput) =>
	answered(core().startWait(caller, input), StartedWait);

/**
 * One check of a wait task through the core, held as long as `wait` allows: its status, `working` or
 * `completed`, or none for no such task.
 */
export const checkWaitVia = (caller: MessagesCaller, taskId: string, wait: Wait) =>
	Effect.map(stateVia(caller, taskId, wait), (state) => state?.status ?? null);

/** One check of a wait task through the core, answered as the task stands, or none for no such task. */
export const stateVia = (caller: MessagesCaller, taskId: string, wait: Wait) =>
	answered(core().checkWait(caller, taskId, wait), Schema.NullOr(WaitTaskState));

/** A follower's read through the core, answering its page. */
export const followVia = (caller: MessagesCaller, input: ReadInput) =>
	answered(core().follow(caller, input), Page);

/** A completed wait task's page through the core: none for no such task, or one not completed. */
export const waitResultVia = (caller: MessagesCaller, taskId: string) =>
	answered(core().waitResult(caller, taskId), Schema.NullOr(Page));

/** The board `board` of the workspace `space`, as a test reaches inside it (`rowsOf`, `stubOf`). */
export const boardIn = (space: string, board: string): BoardEnvelope => ({
	space,
	board,
	person: ADA,
	revision: REVISION,
	reads: REVISION,
});

/** Every row of every table the workspace `space`'s directory keeps, by table, read inside it. */
export const everyDirectoryRow = (space: string) =>
	Effect.promise(() =>
		runInDurableObject(exports.Directory.getByName(space), (_directory, state) =>
			everyRowIn(state),
		),
	);

/** Every row of `table` in the workspace `space`'s directory, read inside its object. */
export const directoryRows = (space: string, table: string) =>
	Effect.promise(() =>
		runInDurableObject(exports.Directory.getByName(space), (_directory, state) =>
			state.storage.sql.exec(`SELECT * FROM ${table}`).toArray(),
		),
	);
