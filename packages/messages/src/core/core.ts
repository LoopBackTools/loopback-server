import { answeredAt, loggerLayer, SafeMessage } from "@loopbacktools/server/log";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
	Cause,
	Context,
	Effect,
	Exit,
	ManagedRuntime,
	Option,
	Predicate,
	Result,
	Schedule,
	Schema,
} from "effect";
import type {
	ClaimInput,
	Person,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "../contract/index.ts";
import {
	Boards,
	Claimed,
	Page,
	Posted,
	Released,
	REVISION,
	ThreadClaimed,
} from "../contract/schema.ts";
import { NameNotHeld } from "../domain/errors.ts";
import type { BoardInvalid } from "../domain/errors.ts";
import type { Refusal } from "../domain/errors.ts";
import { refusalOf } from "../domain/refusals.ts";
import { WAIT_TASK_KEEP_MS } from "../domain/limits.ts";
import { checkBoard } from "../domain/rules.ts";
import { EVENTS, MESSAGES_CORE } from "../log/index.ts";
import {
	boardName,
	buildOf,
	decodeExit,
	handedOn,
	LIVE_PATH,
	liveOpeningOf,
	Outdated,
	RESTART_REASON,
	RESTARTING_STATUS,
	StartedWait,
	StoreUnreachable,
	WaitTaskState,
} from "../rpc.ts";
import type {
	Answer,
	BoardEnvelope,
	BoardOperation,
	CoreAnswer,
	ExitJson,
	LiveOpening,
	MessagesCaller,
	MessagesCoreRpc,
	NotConfigured,
	Wait,
} from "../rpc.ts";
import type { Board } from "./board/object.ts";
import { KEY_UNSET, masterOf } from "./board/keys.ts";
import type { Directory } from "./directory.ts";
import { marksOf } from "./storage.ts";
import { cancelledBefore, holdCheck, holdWait, openWait, WaitFor } from "./waiting.ts";

/**
 * What a Worker serving Messages' core is given beside its own classes, which it reaches through
 * its exports, by name: a board by its workspace's and its own (`boardName`), a directory by its
 * workspace's.
 */
export interface MessagesBindings {
	/**
	 * How long a name's lease runs, in ms, a whole number of at least 1,000: set only by a test's or
	 * an end-to-end run's config, to see a lease run out in seconds. Unset, as in every deployment, it
	 * is the plan's two minutes (`NAME_LEASE_MS`). The boards read it (`leaseOf` in
	 * src/core/board/object.ts).
	 */
	readonly MESSAGES_NAME_LEASE_MS?: string;
	/**
	 * The master key every board wraps its people's keys under: the base64 of 32 random bytes, a
	 * secret every deployment sets, such as `openssl rand -base64 32` makes. A board refuses to start
	 * without one (`masterOf` in src/core/board/keys.ts), so the core reaches none until it is set,
	 * and answers every call that it isn't configured (`CoreNotConfigured`). Changing it leaves every
	 * key a board holds unopenable.
	 */
	readonly MESSAGES_KEY: string;
}

/**
 * What a call to the core dies of across RPC: fixed text, whatever died, so nothing a store's error
 * quoted leaves the core, in the call's answer or in what the runtime records of it. The core logged
 * what died, once, where it happened (`answeredAt`). A call that died of a store that never answered
 * fails with `StoreUnreachable` instead.
 */
export class CallDied extends Error {
	static readonly [SafeMessage] = "A call to Messages' core died. The core logged why.";
	override readonly name = "CallDied";
	constructor() {
		super(CallDied[SafeMessage]);
	}
}

/**
 * A call to one of the core's stores, a board or a directory, that rejected with no mark of the
 * platform's, as when its storage failed: a defect of the core's call. The store logged nothing of
 * it, so it is the core's own, for its boundary to log, never one passed on as `remote`. What the
 * store rejected with, `cause`, is logged by its type alone. One the platform marked never answered,
 * and is `StoreUnanswered`.
 */
export class StoreCallFailed extends Schema.TaggedError<StoreCallFailed>()("StoreCallFailed", {
	cause: Schema.Unknown,
}) {
	static readonly [SafeMessage] = "A call to one of Messages' stores failed.";

	override get message(): string {
		return StoreCallFailed[SafeMessage];
	}
}

/**
 * A call to one of the core's stores that never answered, as the server's `SpaceUnreachable` is one
 * to a space: the platform rejected it marked as one it may make again, to an object it reset, or to
 * one overloaded (`marksOf`), or the Worker hasn't bound its stores' classes yet, as one created
 * seconds ago. It passes, and isn't the operator's to fix, so the core's boundary logs it as a
 * warning, and the call fails as `StoreUnreachable` (`answered`). What the platform rejected with,
 * `cause`, is logged by its type alone.
 */
export class StoreUnanswered extends Schema.TaggedError<StoreUnanswered>()("StoreUnanswered", {
	cause: Schema.Defect(),
}) {
	static readonly [SafeMessage] = "A store didn't answer.";

	override get message(): string {
		return StoreUnanswered[SafeMessage];
	}
}

/**
 * Whether the platform marked what it rejected a call to a store with, `cause`, as never answered, or
 * the call met a board's own restart onto newer code, which rejects it with `RESTART_REASON` as its
 * message, unmarked, as the server's client tells one (`Refused` in
 * packages/server/src/core/space/rpc.ts).
 */
const unanswered = (cause: unknown) => {
	const { retryable, durableObjectReset, overloaded } = marksOf(cause);

	return (
		retryable ||
		durableObjectReset ||
		overloaded ||
		(Predicate.hasProperty(cause, "message") && cause.message === RESTART_REASON)
	);
};

/**
 * The stores a call reaches: a board, by its workspace's name and its own, and a workspace's
 * directory, by the workspace's name, each a stub from the Worker's own exports.
 */
class Stores extends Context.Service<
	Stores,
	{
		readonly board: (space: string, board: string) => DurableObjectStub<Board>;
		readonly directory: (space: string) => DurableObjectStub<Directory>;
		/** Throws as a store's call does while the Worker hasn't bound its boards' class (`bound`). */
		readonly boardsBound: () => void;
		/** The build of the code calling them, from the Worker's version metadata, where it has one. */
		readonly build: string | undefined;
	}
>()("loopback/messages/Stores") {}

/**
 * Calls a store, as `call` does, so that what it rejects with is a defect of the core's call, named
 * for what it was: a store that never answered (`StoreUnanswered`), as the platform marked it, or as
 * a store's class not yet bound threw it, or one that failed (`StoreCallFailed`).
 */
const reach = <A>(call: () => Promise<A>): Effect.Effect<A> =>
	Effect.promise(async () => {
		try {
			return await call();
		} catch (error) {
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances, as `bound` throws them
			if (error instanceof StoreUnanswered) {
				throw error;
			}

			throw unanswered(error)
				? new StoreUnanswered({ cause: error })
				: new StoreCallFailed({ cause: error });
		}
	});

/**
 * A board restarting onto new code takes a moment, and refuses as `Outdated` until it has; the
 * retries outlast that, as the server's do (`OUTDATED_RETRY` in packages/server/src/core/space/rpc.ts).
 */
const OUTDATED_RETRY = {
	schedule: Schedule.exponential("50 millis").pipe(Schedule.jittered),
	times: 6,
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	while: (failure: unknown): failure is Outdated => failure instanceof Outdated,
};

/**
 * What a board answered a call `send` makes, decoded: what it answered, the refusal it failed with,
 * or what it died of. A call it refused as `Outdated`, from newer code than its own, ran nothing, so
 * it is made again, whatever it is, until the board is on the new code (`OUTDATED_RETRY`); one it
 * still refuses so once the tries are spent was never answered on its merits, and dies as one that
 * never answered (`StoreUnanswered`). `send` reaches the board on a fresh stub each time it runs, as
 * one is no use once its object has restarted.
 */
export const boardAnswer = (send: () => Promise<ExitJson>): Effect.Effect<Schema.Json, Refusal> =>
	reach(send).pipe(
		Effect.flatMap((answer) => decodeExit(answer)),
		Effect.retry(OUTDATED_RETRY),
		Effect.catchIf(
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
			(failure) => failure instanceof Outdated,
			(outdated) => Effect.die(new StoreUnanswered({ cause: outdated })),
		),
	);

/**
 * The answer a board gives the socket's upgrade `send` makes: the socket, or its refusal. A board on
 * older code than the core's refuses every upgrade while it restarts onto the new code
 * (`RESTARTING_STATUS`), so the upgrade is made again, as a call it refused `Outdated` is
 * (`OUTDATED_RETRY`); one still refused once the tries are spent was never answered on its merits,
 * and dies as one that never answered (`StoreUnanswered`). `send` reaches the board on a fresh stub
 * each time it runs.
 */
export const boardSocket = (send: () => Promise<Response>): Effect.Effect<Response> =>
	reach(send).pipe(
		Effect.flatMap((answer) =>
			answer.status === RESTARTING_STATUS
				? Effect.andThen(
						reach(async () => answer.text()),
						Effect.fail(new Outdated()),
					)
				: Effect.succeed(answer),
		),
		Effect.retry(OUTDATED_RETRY),
		Effect.catchTag("Outdated", (outdated) => Effect.die(new StoreUnanswered({ cause: outdated }))),
	);

/**
 * Runs `operation` on `args` on the board `board`, in the caller's workspace, as the caller, and
 * answers as the board did (`boardAnswer`). The call names the revision and the build of the code
 * making it, which a board on older code refuses (`BoardEnvelope`).
 */
const onBoard = (
	caller: MessagesCaller,
	board: string,
	operation: BoardOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an operation's arguments cross the binding as they came, for the board to decode by the operation's own schema
	args: unknown,
) =>
	Effect.gen(function* () {
		const stores = yield* Stores;

		const envelope: BoardEnvelope = {
			space: caller.space,
			board,
			person: caller.person,
			revision: REVISION,
			build: stores.build,
		};

		// What the board answers arrives as an RPC result, which carries a disposer for the board's call.
		// Handed on as it is, the core's own answer would hold that call until the garbage collector took
		// it, which the runtime warns of, so this keeps a copy of the JSON alone.
		return yield* boardAnswer(async () =>
			structuredClone(await stores.board(caller.space, board).call(envelope, operation, args)),
		);
	});

/**
 * The board a holder token names: what comes before its first dot (`newToken` in
 * src/core/board/names.ts). A token that names none holds no name anywhere, and is `NameNotHeld`.
 */
const boardOf = (token: string) => {
	const dot = token.indexOf(".");

	return checkBoard(dot < 0 ? "" : token.slice(0, dot)).pipe(
		Effect.catchTag("BoardInvalid", () => Effect.fail(new NameNotHeld())),
	);
};

/** `input` without the keys it leaves undefined, as JSON would carry it. */
const defined = <A extends object>(input: A): Partial<A> =>
	// SAFETY: every key kept is one of A's, with the value A gave it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.fromEntries types its keys as any string, though they are A's own
	Object.fromEntries(
		Object.entries(input).filter(([, value]) => value !== undefined),
	) as Partial<A>;

/**
 * Takes a name on a board, or with `as`, a holder token, claims a thread for the name it holds, on
 * the board it names. A board, name or thread left out is refused as the domain refuses an empty one.
 */
const claim = (caller: MessagesCaller, input: ClaimInput) =>
	input.as === undefined
		? Effect.flatMap(checkBoard(input.board ?? ""), (board) =>
				onBoard(caller, board, "claimName", defined({ name: input.name ?? "", take: input.take })),
			)
		: Effect.flatMap(boardOf(input.as), (board) =>
				onBoard(caller, board, "claimThread", { token: input.as, thread: input.thread ?? "" }),
			);

/** Lets go of the name the token `as` holds, or a thread, on the board it names. */
const release = (caller: MessagesCaller, input: ReleaseInput) =>
	Effect.flatMap(boardOf(input.as), (board) =>
		onBoard(
			caller,
			board,
			"release",
			defined({ token: input.as, thread: input.thread, text: input.text }),
		),
	);

/** A post or a reply on the board the token `as` names. */
const post = (caller: MessagesCaller, input: PostInput) =>
	Effect.flatMap(boardOf(input.as), (board) => onBoard(caller, board, "post", defined(input)));

/** The workspace's boards that have opened, from its directory. */
const boards = (caller: MessagesCaller) =>
	Effect.flatMap(Stores, (stores) =>
		reach(async () => structuredClone(await stores.directory(caller.space).boards())),
	);

/**
 * A read of `board`, or with `for` alone, of the board the token names; with neither, the
 * workspace's boards, as `read_messages` answers with no board and no token.
 */
const read = (caller: MessagesCaller, input: ReadInput) => {
	if (input.board !== undefined) {
		return Effect.flatMap(checkBoard(input.board), (board) =>
			onBoard(caller, board, "read", defined(input)),
		);
	}

	if (input.for !== undefined) {
		return Effect.flatMap(boardOf(input.for), (board) =>
			onBoard(caller, board, "read", defined(input)),
		);
	}

	return boards(caller);
};

/**
 * A follower's read of `board`, or with `for` alone, of the board the token names, which watches:
 * it moves no cursor and keeps no name live. One that names neither follows no board, and is
 * `BoardInvalid`, as a board named wrong is.
 */
const follow = (caller: MessagesCaller, input: ReadInput) => {
	const board: Effect.Effect<string, BoardInvalid | NameNotHeld> =
		input.board === undefined && input.for !== undefined
			? boardOf(input.for)
			: checkBoard(input.board ?? "");

	return Effect.flatMap(board, (named) => onBoard(caller, named, "follow", defined(input)));
};

/**
 * What a board answered, decoded by `schema`: an answer it can't read is a defect of the board's, as
 * the board and the core are one deployment's code.
 */
const decoded =
	<S extends Schema.Decoder<unknown>>(schema: S) =>
	(answer: Schema.Json): Effect.Effect<S["Type"]> =>
		Effect.orDie(Schema.decodeUnknownEffect(schema)(answer));

/** What a board's look for a held wait answers (`waited` in src/core/board/waits.ts). */
const Waited = Schema.Struct({ waitFor: WaitFor, page: Page });

/** What a board's check of a wait task answers (`checkWait` in src/core/board/waits.ts). */
const Checked = Schema.NullOr(
	Schema.Union([
		Schema.Struct({
			status: Schema.Literal("completed"),
			createdAt: Schema.Number,
			completedAt: Schema.Number,
		}),
		Schema.Struct({
			status: Schema.Literal("cancelled"),
			createdAt: Schema.Number,
			cancelledAt: Schema.Number,
		}),
		Schema.Struct({
			status: Schema.Literal("working"),
			waitFor: WaitFor,
			createdAt: Schema.Number,
		}),
	]),
);

/** What a board answers a wait task started with (`startWait` in src/core/board/waits.ts). */
const Started = Schema.Struct({ taskId: Schema.String, createdAt: Schema.Number });

/** A moment, in ms since the epoch, as ISO 8601. */
const iso = (at: number) => new Date(at).toISOString();

/** The board a wait is on: the one its token names, or with none, the one it names. */
const waitBoard = (input: WaitInput): Effect.Effect<string, BoardInvalid | NameNotHeld> =>
	input.as === undefined ? checkBoard(input.board ?? "") : boardOf(input.as);

/**
 * The board's object, for the socket a wait opens on it, its upgrade naming the code that opens it
 * (`handedOn`). A board on older code refuses it while it restarts, and the wait opens it again, as it
 * does a socket that dropped.
 */
const boardFetch = (caller: MessagesCaller, board: string) =>
	Effect.map(
		Stores,
		(stores) => (request: Request) =>
			stores
				.board(caller.space, board)
				.fetch(handedOn(request, { revision: REVISION, build: stores.build })),
	);

/**
 * The key a call its caller may cancel on another request is kept under, in the workspace's
 * directory: the hex SHA-256 of who called and the name the edge gave the call, as the server keys
 * its own (`callKeyOf` in packages/server/src/core/agent.ts), so one person's cancel never reaches
 * another's call of the same name.
 */
const callKey = (caller: MessagesCaller, call: string): Effect.Effect<string> =>
	Effect.promise(async () =>
		[
			...new Uint8Array(
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(JSON.stringify([caller.person.id, call])),
				),
			),
		]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join(""),
	);

/**
 * The caller cancelled the call its edge named `call` on another request, as a 2025-era MCP client
 * does: kept in the workspace's directory, where a wait held for the call, on whichever board, hears
 * it at its next lap, and before it hands over what came. A wait the call opens after the cancel
 * answers nothing at once. Each board the call waited on, as the directory names them, hears it too,
 * and takes back what it handed the call in the 30 s before (`takeBack` in
 * src/core/board/handovers.ts), as the client drops what the call answers.
 */
const cancelCall = Effect.fn("MessagesCore.cancelCall")(function* (
	caller: MessagesCaller,
	call: string,
) {
	const key = yield* callKey(caller, call);
	const stores = yield* Stores;

	// A copy, as the boards' list arrives as an RPC result, which carries a disposer (`onBoard`).
	const waitedOn = yield* reach(async () =>
		structuredClone(await stores.directory(caller.space).cancelCall(key)),
	);

	yield* Effect.forEach(waitedOn, (board) => onBoard(caller, board, "takeBack", { call: key }), {
		discard: true,
	});

	return null;
});

/**
 * Waits on a board, as a blocking call held for as long as `wait` allows (`holdWait`): the board
 * looks first, and answers at once what already waits after the cursor; otherwise the wait opens a
 * socket on the board, and every look after it gives the cursor the first answered with, so it stays
 * where the wait began. A wait as a name the board ends is told why its claim did; a wait as no name
 * ends only with its person's removal, and is `NameNotHeld`, as their calls are.
 *
 * A wait its edge named (`Wait.call`) tells the workspace's directory which board it waits on first,
 * so a cancel of its call reaches the board from then on; then asks whether its caller cancelled it,
 * before it looks, at every lap, and before it hands anything over; and each look names the call to
 * the board, which keeps what it hands the call for a cancel to take back (`cancelCall`).
 */
const waitHeld = Effect.fn("MessagesCore.wait")(function* (
	caller: MessagesCaller,
	input: WaitInput,
	wait: Wait,
) {
	const board = yield* waitBoard(input);
	const stores = yield* Stores;
	const named = wait.call === undefined ? undefined : yield* callKey(caller, wait.call);

	if (named !== undefined) {
		yield* reach(() => stores.directory(caller.space).waitingOn(named, board));
	}

	const cancelled =
		named === undefined
			? Effect.succeed(false)
			: reach(() => stores.directory(caller.space).cancelled(named));

	if (yield* cancelled) {
		return yield* cancelledBefore(input.after ?? 0);
	}

	const look = (given: WaitInput) =>
		Effect.flatMap(
			onBoard(
				caller,
				board,
				"waited",
				named === undefined ? defined(given) : { ...defined(given), call: named },
			),
			decoded(Waited),
		);

	const first = yield* look(input);

	if (first.page.entries.length > 0) {
		return first.page;
	}

	const { waitFor } = first;
	const again = Effect.map(look({ ...input, after: waitFor.after }), ({ page }) => page);

	return yield* holdWait(wait, {
		open: openWait(yield* boardFetch(caller, board), waitFor),
		look: again,
		ended: waitFor.name === null ? Effect.fail(new NameNotHeld()) : again,
		after: waitFor.after,
		cancelled,
	});
});

/**
 * Starts a wait on a board as a task, and answers it (`StartedWait`): its id, when it was started,
 * and how long its board keeps it, a day.
 */
const startWait = Effect.fn("MessagesCore.startWait")(function* (
	caller: MessagesCaller,
	input: WaitInput,
) {
	const board = yield* waitBoard(input);

	const started = yield* Effect.flatMap(
		onBoard(caller, board, "startWait", defined(input)),
		decoded(Started),
	);

	const answer: StartedWait = {
		taskId: started.taskId,
		createdAt: iso(started.createdAt),
		ttlMs: WAIT_TASK_KEEP_MS,
	};

	return answer;
});

/**
 * The board a wait task is on: what comes before its id's first dot, as a holder token's
 * (`boardOf`); none for an id that names none, which is no task.
 */
const taskBoard = (taskId: string) => {
	const dot = taskId.indexOf(".");

	return Effect.option(checkBoard(dot < 0 ? "" : taskId.slice(0, dot)));
};

/**
 * A wait task as the core answers it (`WaitTaskState`), from the board's check of it: its times as
 * ISO 8601, last changed as it was started while it works on, as it completed once it has, and as it
 * was cancelled once it was; and how long its board keeps it, a day from when it was started. None
 * for no such task.
 */
const stateOf = (checked: typeof Checked.Type): WaitTaskState | null => {
	if (checked === null) {
		return null;
	}

	const createdAt = iso(checked.createdAt);

	switch (checked.status) {
		case "completed":
			return {
				status: "completed",
				createdAt,
				lastUpdatedAt: iso(checked.completedAt),
				ttlMs: WAIT_TASK_KEEP_MS,
			};
		case "cancelled":
			return {
				status: "cancelled",
				createdAt,
				lastUpdatedAt: iso(checked.cancelledAt),
				ttlMs: WAIT_TASK_KEEP_MS,
			};
		case "working":
			return { status: "working", createdAt, lastUpdatedAt: createdAt, ttlMs: WAIT_TASK_KEEP_MS };
	}
};

/**
 * One check of a wait task, held while it works on for as long as `wait` allows (`holdCheck`), and
 * answered as it stands (`stateOf`): the board checks it first, and answers at once a task that has
 * completed or was cancelled, or none for no such task of the caller's person's; otherwise the check
 * waits on a socket for what the task waits for, and the board checks it again once anything comes,
 * as when the task is cancelled meanwhile (`cancelWait`).
 */
const checkWait = Effect.fn("MessagesCore.checkWait")(function* (
	caller: MessagesCaller,
	taskId: string,
	wait: Wait,
) {
	const board = yield* taskBoard(taskId);

	if (Option.isNone(board)) {
		return null;
	}

	const check = Effect.flatMap(
		onBoard(caller, board.value, "checkWait", { taskId }),
		decoded(Checked),
	);

	const first = yield* check;

	if (first === null || first.status !== "working") {
		return stateOf(first);
	}

	return stateOf(
		yield* holdCheck(
			wait,
			openWait(yield* boardFetch(caller, board.value), first.waitFor),
			check,
			first,
		),
	);
});

/**
 * The caller stops following their wait task `taskId`, on the board its id names, which cancels one
 * still working and wakes a check held on it (`cancelWait` in src/core/board/waits.ts): answered as it
 * then stands (`stateOf`), and none for no such task.
 */
const cancelWait = Effect.fn("MessagesCore.cancelWait")(function* (
	caller: MessagesCaller,
	taskId: string,
) {
	const board = yield* taskBoard(taskId);

	if (Option.isNone(board)) {
		return null;
	}

	return stateOf(
		yield* Effect.flatMap(onBoard(caller, board.value, "cancelWait", { taskId }), decoded(Checked)),
	);
});

/**
 * What a completed wait task came to, from its board; none for no such task, or one working or
 * cancelled.
 */
const waitResult = (caller: MessagesCaller, taskId: string) =>
	Effect.flatMap(taskBoard(taskId), (board) =>
		Option.isNone(board)
			? Effect.succeed(null)
			: onBoard(caller, board.value, "waitResult", { taskId }),
	);

/**
 * Opens the live socket `opening` asks for, on its board, with the upgrade `request`, which carries
 * it on to the board: the board's 101, with the socket, or the refusal it answered with, or what it
 * died of. The board answers a socket it doesn't open with its Exit, as JSON.
 */
const live = Effect.fn("MessagesCore.live")(function* (
	{ caller, input }: LiveOpening,
	request: Request,
) {
	const board = yield* checkBoard(input.board);
	const stores = yield* Stores;

	const answer = yield* boardSocket(() =>
		stores
			.board(caller.space, board)
			.fetch(handedOn(request, { revision: REVISION, build: stores.build })),
	);

	if (answer.status === 101) {
		return answer;
	}

	const exit = decodeExit(yield* reach(() => answer.json()));

	if (Exit.isSuccess(exit)) {
		return yield* Effect.die(new Error("A board answered a live socket with no socket."));
	}

	// A board on older code refuses a socket with its status, not `Outdated` (`boardSocket`), so a
	// socket's answer never holds one: one that did would be a board's fault.
	return yield* Effect.failCause(exit.cause).pipe(
		Effect.catchTag("Outdated", (outdated) => Effect.die(new StoreUnanswered({ cause: outdated }))),
	);
});

/** Removes the post or the reply at `seq` on `board`, for its poster's person, as themselves alone. */
const removeEntry = (caller: MessagesCaller, board: string, seq: number) =>
	Effect.flatMap(checkBoard(board), (checked) => onBoard(caller, checked, "removeEntry", { seq }));

/**
 * How many boards a host's call visits at once: enough that a workspace of many boards is done in
 * a few rounds, few enough that its calls stay well within what one invocation may have open.
 */
const VISITING = 8;

/**
 * Runs `visit` on every board in `names`, VISITING at a time, each whatever came of the others, and
 * fails as the first that failed did, once all have run, so one board that fails leaves the rest
 * done, and a run again finds only what is left.
 */
const everyOf = <E, R>(
	names: ReadonlyArray<string>,
	visit: (board: string) => Effect.Effect<unknown, E, R>,
) =>
	Effect.gen(function* () {
		const exits = yield* Effect.forEach(names, (board) => Effect.exit(visit(board)), {
			concurrency: VISITING,
		});

		const failed = exits.find(Exit.isFailure);

		if (failed !== undefined) {
			return yield* failed;
		}
	});

/** What a host's call to a board says of its caller: no person, as no person makes it. */
const HOST: Person = { id: "" };

/**
 * Removes the person `person` from the workspace `space`'s boards (docs/messages.md, "When someone
 * leaves"): marks the removal as under way in the workspace's directory, so no board takes a name for
 * them meanwhile, removes them from every board it knows, and lets the mark go once every board has.
 * Each board keeps that it removed them a while after (`REMOVED_KEEP_MS`), so a claim the directory
 * let before the mark, still on its way to the board, is refused there. A run that stopped half way
 * leaves the mark, and running it again removes them from what is left.
 */
const removePerson = (space: string, person: string) =>
	Effect.gen(function* () {
		const stores = yield* Stores;
		const directory = () => stores.directory(space);
		const known = yield* reach(async () => structuredClone(await directory().beginRemoval(person)));

		yield* everyOf(known, (board) =>
			onBoard({ space, person: HOST }, board, "removePerson", { person }),
		);

		yield* reach(() => directory().endRemoval(person));
	});

/**
 * Erases the workspace `space` (docs/messages.md, "The history"): every board its directory knows,
 * then the directory, so one that stopped half way still knows the boards it has left to erase.
 */
const erase = (space: string) =>
	Effect.gen(function* () {
		const stores = yield* Stores;
		const known = yield* reach(async () => structuredClone(await stores.directory(space).known()));

		yield* everyOf(known, (board) => reach(() => stores.board(space, board).erase()));
		yield* reach(() => stores.directory(space).erase());
	});

/**
 * The core's one runtime, for its lines alone: what a call reaches it reaches through `Stores`,
 * provided per call, so nothing one call leaves pending is waited on by another.
 */
const runtime = ManagedRuntime.make(loggerLayer(MESSAGES_CORE));

/**
 * The Worker's own `Board` and `Directory` classes, as the runtime binds every Durable Object class
 * a Worker exports: no binding names them, so a core deployed under any name reaches its own. Read
 * at every call: on a Worker created seconds ago they can be undefined at first.
 */
interface StoreClasses {
	readonly Board?: DurableObjectNamespace<Board>;
	readonly Directory?: DurableObjectNamespace<Directory>;
}

/**
 * A store class the Worker exports, once the runtime has bound it. Until then no store of it can be
 * reached, which is `StoreUnanswered`, as for a call to one that never answered, as the server's
 * stores are (`bound` in packages/server/src/core/spaces.ts): read inside a call to a store, which
 * fails so.
 */
const bound = <A>(namespace: A | undefined): A => {
	if (namespace === undefined) {
		throw new StoreUnanswered({ cause: "The store's class isn't bound yet." });
	}

	return namespace;
};

/**
 * Whether a call died only of stores that never answered (`StoreUnanswered`), rather than of a
 * defect: every failure its Cause holds, beside the interrupts of what it ran alongside, is such a
 * death, and there is one, as the server's core tells one (`unreachable` in
 * packages/server/src/core/core.ts). A defect of any other kind beside one is a defect of the call's.
 */
const unreachable = (cause: Cause.Cause<unknown>) => {
	const failures = cause.reasons.filter((reason) => !Cause.isInterruptReason(reason));

	return (
		failures.length > 0 &&
		failures.every(
			(reason) =>
				Cause.isDieReason(reason) &&
				// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
				reason.defect instanceof StoreUnanswered,
		)
	);
};

/**
 * The boundary every call runs at, named `call`: a call that died only of stores that never answered
 * (`unreachable`) is logged here, once, as a warning, `messages.store_unreachable`, and dies with
 * `StoreUnreachable`, which its caller tells by name; anything else is answered as `answeredAt`
 * answers it, logged as an error, `boundary.call_failed`, and dying with `CallDied`.
 */
const answered =
	(call: keyof MessagesCoreRpc) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> =>
		Effect.catchCause(effect, (cause) =>
			unreachable(cause)
				? Effect.logWarning("A store didn't answer a call to Messages' core", cause).pipe(
						Effect.annotateLogs({ event: EVENTS.storeUnreachable, "loopback.call": call }),
						Effect.andThen(Effect.die(new StoreUnreachable())),
					)
				: answeredAt(call, CallDied)(Effect.failCause(cause)),
		);

/** Whether a call died of a store that never answered, as its boundary answered it (`answered`). */
const diedUnreached = (exit: Exit.Exit<unknown, unknown>) =>
	Exit.isFailure(exit) &&
	exit.cause.reasons.some(
		(reason) =>
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances, which the boundary died with
			Cause.isDieReason(reason) && reason.defect instanceof StoreUnreachable,
	);

/** What a claim answers: a name taken, or with a holder token, a thread claimed for it. */
const CLAIMED = Schema.Union([Claimed, ThreadClaimed]);

/** What a read answers: a page of a board's, or with no board and no token, the workspace's boards. */
const READ = Schema.Union([Page, Boards]);

/** A wait task as it stands, or none. */
const TASK_STATE = Schema.NullOr(WaitTaskState);

/** A completed wait task's page, or none. */
const RESULT = Schema.NullOr(Page);

/**
 * Whether the workspace `space`'s directory answers, and the Worker has bound its boards' class, so
 * the core can reach its stores (`MessagesCoreRpc.ready`). The directory is only read, so it records
 * no one, and no board is made.
 */
const readied = (space: string) =>
	Effect.flatMap(Stores, (stores) =>
		reach(async () => {
			stores.boardsBound();
			await stores.directory(space).boards();
		}),
	);

/**
 * Messages' core as its callers reach it: every workspace's boards and directories, served over RPC
 * to an edge, which established who is calling, and to a host. It routes each call to its store: a
 * call with a holder token to the board the token names, one that names a board to that board, one
 * with a wait task's id to the board the id names, and a list to the workspace's directory. A wait it
 * holds on a socket to its board (src/core/waiting.ts).
 *
 * Every call runs at its boundary (`answered`): a refusal is an answer, and what died is logged
 * there, once, with the call's name and workspace, and rejects with fixed text (`CallDied`). A
 * person's or an agent's call answers what it came to, typed as the contract declares it
 * (`CoreAnswer`); a host's call answers nothing. A live socket is opened through `fetch`, which
 * answers with the board's socket, or with its refusal at its status. A call of any kind whose store
 * never answered rejects with `StoreUnreachable`, logged as a warning, as the server's core rejects
 * one. Every call to a board names the revision and the build of the code making it, and one a
 * board on older code refuses as `Outdated` is made again until it is on the new code (`boardAnswer`).
 *
 * A Worker with no `MESSAGES_KEY` it can use, which every board needs to start (`masterOf`), answers
 * every person's or agent's call, and every live socket, that it isn't configured (`NotConfigured`),
 * reaching no board: the edge answers it as a deployment that isn't configured, which it logs, so
 * nothing is logged here.
 */
export class MessagesCore extends WorkerEntrypoint<MessagesBindings> implements MessagesCoreRpc {
	/** The stores, from the Worker's own exports, called by code of the Worker's build. */
	#stores() {
		// SAFETY: a Worker serving Messages' core exports its stores' classes as Board and Directory,
		// which the runtime binds in `exports`, each undefined until it is bound.
		const classes = this.ctx.exports as StoreClasses;

		return Stores.of({
			board: (space, board) => bound(classes.Board).getByName(boardName(space, board)),
			directory: (space) => bound(classes.Directory).getByName(space),
			boardsBound: () => {
				bound(classes.Board);
			},
			build: buildOf(this.env),
		});
	}

	/**
	 * What every person's or agent's call answers while the Worker has no `MESSAGES_KEY` it can use
	 * (`NotConfigured`), saying what it must be; none once it has.
	 */
	#unconfigured(): NotConfigured | undefined {
		try {
			masterOf(this.env);

			return undefined;
		} catch {
			return { status: 500, body: { code: "server.not_configured", message: KEY_UNSET } };
		}
	}

	/**
	 * Runs a person's or an agent's call, and answers what it came to: what it answered, decoded by
	 * `schema`, at 200, or the refusal it failed with, at its status (`refusalOf`). One that died
	 * rejects with fixed text, logged at its boundary (`answered`).
	 */
	async #answer<S extends Schema.Decoder<unknown>>(
		call: keyof MessagesCoreRpc,
		space: string,
		effect: Effect.Effect<unknown, Refusal, Stores>,
		schema: S,
	): Promise<CoreAnswer<S["Type"]>> {
		const unconfigured = this.#unconfigured();

		if (unconfigured !== undefined) {
			return unconfigured;
		}

		const exit = await runtime.runPromiseExit(
			effect.pipe(
				Effect.flatMap((value) => Effect.orDie(Schema.decodeUnknownEffect(schema)(value))),
				Effect.result,
				answered(call),
				Effect.annotateLogs({ "loopback.space.id": space }),
				Effect.provideService(Stores, this.#stores()),
			),
		);

		if (Exit.isFailure(exit)) {
			throw diedUnreached(exit) ? new StoreUnreachable() : new CallDied();
		}

		return Result.match(exit.value, {
			onSuccess: (body): Answer<200, S["Type"]> => ({ status: 200, body }),
			onFailure: refusalOf,
		});
	}

	/**
	 * Runs a call of a person's or an agent's that the board refuses nothing, as a task's check: a
	 * refusal is a defect of the call's, logged as one. It answers what it came to, or that the
	 * deployment isn't configured.
	 */
	async #unrefused<S extends Schema.Decoder<unknown>>(
		call: keyof MessagesCoreRpc,
		space: string,
		effect: Effect.Effect<unknown, Refusal, Stores>,
		schema: S,
	): Promise<Answer<200, S["Type"]> | NotConfigured> {
		const answer = await this.#answer(call, space, Effect.orDie(effect), schema);

		if (answer.status === 200 || answer.status === 500) {
			return answer;
		}

		// A refusal died at the boundary, as the effect fails with none: this is never reached.
		throw new CallDied();
	}

	/**
	 * Runs a host's call, which rejects with fixed text when it fails. A board refuses a host's call
	 * nothing, so a refusal here is a defect of the call's, logged as one.
	 */
	async #host(
		call: keyof MessagesCoreRpc,
		space: string,
		effect: Effect.Effect<void, Refusal, Stores>,
	): Promise<void> {
		const exit = await runtime.runPromiseExit(
			effect.pipe(
				answered(call),
				Effect.annotateLogs({ "loopback.space.id": space }),
				Effect.provideService(Stores, this.#stores()),
			),
		);

		if (Exit.isFailure(exit)) {
			throw diedUnreached(exit) ? new StoreUnreachable() : new CallDied();
		}
	}

	claim(caller: MessagesCaller, input: ClaimInput): Promise<CoreAnswer<Claimed | ThreadClaimed>> {
		return this.#answer("claim", caller.space, claim(caller, input), CLAIMED);
	}

	release(caller: MessagesCaller, input: ReleaseInput): Promise<CoreAnswer<Released>> {
		return this.#answer("release", caller.space, release(caller, input), Released);
	}

	post(caller: MessagesCaller, input: PostInput): Promise<CoreAnswer<Posted>> {
		return this.#answer("post", caller.space, post(caller, input), Posted);
	}

	read(caller: MessagesCaller, input: ReadInput): Promise<CoreAnswer<Page | Boards>> {
		return this.#answer("read", caller.space, read(caller, input), READ);
	}

	follow(caller: MessagesCaller, input: ReadInput): Promise<CoreAnswer<Page>> {
		return this.#answer("follow", caller.space, follow(caller, input), Page);
	}

	boards(caller: MessagesCaller): Promise<CoreAnswer<Boards>> {
		return this.#answer("boards", caller.space, boards(caller), Boards);
	}

	removeEntry(caller: MessagesCaller, board: string, seq: number): Promise<CoreAnswer<null>> {
		return this.#answer("removeEntry", caller.space, removeEntry(caller, board, seq), Schema.Null);
	}

	wait(caller: MessagesCaller, input: WaitInput, wait: Wait): Promise<CoreAnswer<Page>> {
		return this.#answer("wait", caller.space, waitHeld(caller, input, wait), Page);
	}

	cancelCall(caller: MessagesCaller, call: string): Promise<Answer<200, null> | NotConfigured> {
		return this.#unrefused("cancelCall", caller.space, cancelCall(caller, call), Schema.Null);
	}

	startWait(caller: MessagesCaller, input: WaitInput): Promise<CoreAnswer<StartedWait>> {
		return this.#answer("startWait", caller.space, startWait(caller, input), StartedWait);
	}

	checkWait(
		caller: MessagesCaller,
		taskId: string,
		wait: Wait,
	): Promise<Answer<200, WaitTaskState | null> | NotConfigured> {
		return this.#unrefused("checkWait", caller.space, checkWait(caller, taskId, wait), TASK_STATE);
	}

	waitResult(caller: MessagesCaller, taskId: string): Promise<CoreAnswer<Page | null>> {
		return this.#answer("waitResult", caller.space, waitResult(caller, taskId), RESULT);
	}

	cancelWait(
		caller: MessagesCaller,
		taskId: string,
	): Promise<Answer<200, WaitTaskState | null> | NotConfigured> {
		return this.#unrefused("cancelWait", caller.space, cancelWait(caller, taskId), TASK_STATE);
	}

	/**
	 * Opens a board's live socket, as `liveUpgrade` asks for one: the board's 101, or the Exit of a
	 * socket it doesn't open, encoded, as JSON, at its boundary as every call is. A request that isn't
	 * an upgrade is answered 426, another path 404, and an upgrade that names no opening 400, each read
	 * by no one but the edge.
	 */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade.", { status: 426 });
		}

		if (new URL(request.url).pathname !== LIVE_PATH) {
			return new Response("No such socket.", { status: 404 });
		}

		const opening = liveOpeningOf(request);

		if (Option.isNone(opening)) {
			return new Response("The live socket's opening can't be read.", { status: 400 });
		}

		const unconfigured = this.#unconfigured();

		if (unconfigured !== undefined) {
			return Response.json(unconfigured.body, { status: unconfigured.status });
		}

		const exit = await runtime.runPromiseExit(
			live(opening.value, request).pipe(
				Effect.result,
				answered("fetch"),
				Effect.annotateLogs({ "loopback.space.id": opening.value.caller.space }),
				Effect.provideService(Stores, this.#stores()),
			),
		);

		if (Exit.isFailure(exit)) {
			throw diedUnreached(exit) ? new StoreUnreachable() : new CallDied();
		}

		if (Result.isSuccess(exit.value)) {
			return exit.value.success;
		}

		const { status, body } = refusalOf(exit.value.failure);

		return Response.json(body, { status });
	}

	erase(space: string): Promise<void> {
		return this.#host("erase", space, erase(space));
	}

	removePerson(space: string, person: string): Promise<void> {
		return this.#host("removePerson", space, removePerson(space, person));
	}

	async revision(): Promise<number> {
		return REVISION;
	}

	ready(space: string): Promise<void> {
		return this.#host("ready", space, readied(space));
	}
}
