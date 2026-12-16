import {
	CODE_TEXT,
	EVENTS as LOG_EVENTS,
	legacyAnswer,
	legacyCancelled,
	LegacyStoreUnreachable,
	log,
	loggerLayer,
	MESSAGES_CODES,
	newIncident,
	resultAt,
	RPC_REVISION,
	SafeMessage,
} from "@loopbacktools/server/log";
import type { Legacy, MessagesError, ServiceResult } from "@loopbacktools/server/log";
import { buildOf, Outdated, OUTDATED_RETRY } from "@loopbacktools/server/restart";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
	Cause,
	Context,
	Data,
	Effect,
	Exit,
	ManagedRuntime,
	Option,
	Predicate,
	Result,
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
import {
	Boards as BoardsR1,
	Claimed as ClaimedR1,
	Page as PageR1,
	Posted as PostedR1,
	Released as ReleasedR1,
	ThreadClaimed as ThreadClaimedR1,
} from "../contract/generated/schemas.r1.gen.ts";
import { NameNotHeld } from "../domain/errors.ts";
import type { BoardInvalid } from "../domain/errors.ts";
import type { Refusal } from "../domain/errors.ts";
import { refusalOf } from "../domain/refusals.ts";
import { WAIT_TASK_KEEP_MS } from "../domain/limits.ts";
import { checkBoard } from "../domain/rules.ts";
import { EVENTS, MESSAGES_CORE } from "../log/index.ts";
import { Lapses, LIVE_PATH, liveOpeningOf, StartedWait, WaitTaskState } from "../rpc/types.ts";
import type {
	Answer,
	LiveOpening,
	MessagesCaller,
	MessagesCoreCall,
	PauseWord,
	Wait,
	PagedAnswer,
} from "../rpc/types.ts";
import type { MessagesCoreRpc, MessagesWireCaller } from "../rpc/wire.ts";
import type { Board } from "./board/object.ts";
import { KEY_UNSET, masterOf } from "./board/keys.ts";
import type { Directory, DirectoryArguments, DirectoryOperation } from "./directory.ts";
import { boardName, decodeExit, handedOn, RESTARTING_STATUS, StoreUnanswered } from "./rpc.ts";
import type { BoardEnvelope, BoardOperation } from "./rpc.ts";
import { callBoard, callDirectory, reach } from "./stores.ts";
import { answers, holdCheck, holdWait, openWait, WaitFor } from "./waiting.ts";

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
 * What a call that died threw, before the core answered its failures, and what the core throws a
 * caller that names no `rpc` still, for one release (`PERSON_LEGACY`, `HOST_LEGACY`): fixed text,
 * whatever died. The line after `BARE_ANSWERS_LAST` deletes it with the server's `log/legacy.ts`.
 */
class LegacyCallDied extends Error {
	static readonly [SafeMessage] = "A call to Messages' core died. The core logged why.";
	override readonly name = "CallDied";
	constructor() {
		super(LegacyCallDied[SafeMessage]);
	}
}

/**
 * A call from a caller that reads a later revision of Messages' contract than this core: refused
 * before anything runs, answered `CoreBehind` (`resultAt`), which the edge serves as
 * `core.retry_later`.
 */
class CoreBehind extends Data.TaggedError("CoreBehind") {}

/**
 * How the core answered a person's or an agent's call from a caller that names no `rpc` before it
 * answered its failures, by code: it threw `StoreUnreachable` for a store that never answered and
 * `CallDied` for a defect, and answered a deployment that can't run it 500 `server.not_configured`,
 * and a core behind its caller 503 `CoreBehind`, as values.
 */
const PERSON_LEGACY: Legacy<MessagesError> = {
	StoreUnreachable: () => new LegacyStoreUnreachable(),
	CallDied: () => new LegacyCallDied(),
	NotConfigured: (error) => ({
		bare: { status: 500, body: { code: "server.not_configured", message: error.message } },
	}),
	CoreBehind: (error) => ({
		bare: { status: 503, body: { code: "CoreBehind", message: error.message } },
	}),
};

/**
 * How the core answered a host's call from a caller that names no `rpc`, by code: it threw
 * `StoreUnreachable` for a store that never answered, as for a board that refuses to start without
 * its key, and `CallDied` for a defect. A host's call names no revision of the contract, so it is
 * never behind.
 */
const HOST_LEGACY: Legacy<MessagesError> = {
	StoreUnreachable: () => new LegacyStoreUnreachable(),
	CallDied: () => new LegacyCallDied(),
	NotConfigured: () => new LegacyStoreUnreachable(),
	CoreBehind: () => new LegacyStoreUnreachable(),
};

/** How long a live socket refused for a store that didn't answer asks its caller to wait, in seconds. */
const RETRY_AFTER_SECONDS = 5;

/** The revision a caller names, read as the core reads anything a caller says of itself: a number, or none. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a caller's revision is whatever crossed the binding, read for a number alone
const revisionOf = (rpc: unknown): number | undefined =>
	Predicate.isNumber(rpc) ? rpc : undefined;

/** The revision of the answer a caller names in itself (`MessagesWireCaller.rpc`). */
const namedBy = (caller: MessagesWireCaller): number | undefined =>
	Predicate.isObject(caller) ? revisionOf(caller.rpc) : undefined;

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
 * The answer a board gives the live socket's upgrade `send` makes: the socket, or its refusal. A live
 * socket follows the board, moving no name's cursor, so an upgrade the board never answered is safe
 * to hand over again (`reach`). A board on older code than the core's refuses every upgrade while it
 * restarts onto the new code (`RESTARTING_STATUS`), so the upgrade is made again, as a call it
 * refused `Outdated` is (`OUTDATED_RETRY`); one still refused once the tries are spent was never
 * answered on its merits, and dies as one that never answered (`StoreUnanswered`). `send` reaches the
 * board on a fresh stub each time it runs.
 */
export const boardSocket = (send: () => Promise<Response>): Effect.Effect<Response> =>
	reach(send, true).pipe(
		Effect.flatMap((answer) =>
			answer.status === RESTARTING_STATUS
				? Effect.andThen(
						reach(async () => answer.text(), false),
						Effect.fail(new Outdated()),
					)
				: Effect.succeed(answer),
		),
		Effect.retry(OUTDATED_RETRY),
		Effect.catchTag("Outdated", (outdated) => Effect.die(new StoreUnanswered({ cause: outdated }))),
	);

/**
 * Runs `operation` on `args` on the board `board`, in the caller's workspace, as the caller, and
 * answers as the board did (`callBoard`). The call names the revision and the build of the code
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
			reads: readsOf(caller),
		};

		return yield* callBoard(() => stores.board(caller.space, board), envelope, operation, args);
	});

/**
 * Runs `operation` on `args` in the workspace `space`'s directory, and answers as the directory did
 * (`callDirectory`). The call names the revision and the build of the code making it, which a
 * directory on older code refuses, as a board does.
 */
const inDirectory = <O extends DirectoryOperation>(
	space: string,
	operation: O,
	args: DirectoryArguments<O>,
) =>
	Effect.flatMap(Stores, (stores) =>
		callDirectory(
			() => stores.directory(space),
			{ revision: REVISION, build: stores.build },
			operation,
			args,
		),
	);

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

/** The revision of Messages' contract a caller reads: the one it names, or 1 for a 0.9.1 edge's. */
const readsOf = (caller: MessagesCaller): number => caller.revision ?? 1;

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
			defined({
				token: input.as,
				thread: input.thread,
				text: input.text,
				leave: input.leave,
				ack: input.ack,
			}),
		),
	);

/** A post or a reply on the board the token `as` names. */
const post = (caller: MessagesCaller, input: PostInput) =>
	Effect.flatMap(boardOf(input.as), (board) => onBoard(caller, board, "post", defined(input)));

/** The workspace's boards that have opened, from its directory. */
const boards = (caller: MessagesCaller) => inDirectory(caller.space, "boards", undefined);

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
const Waited = Schema.Struct({
	waitFor: WaitFor,
	page: Schema.Struct({ ...Page.fields, lapses: Schema.optionalKey(Lapses) }),
});

/** Reads what a board knew of the lapses on the page it answered, beside the page. */
const decodeLapses = Schema.decodeUnknownOption(Schema.Struct({ lapses: Lapses }));

/** The flags a held wait's first look sets, which the page it answers carries, whichever look forms it. */
const firstFlags = (page: Page): Partial<Page> => {
	const unknown: Partial<Page> = page.ackUnknown === true ? { ackUnknown: true } : {};

	return page.afterIgnored === true ? { ...unknown, afterIgnored: true } : unknown;
};

/**
 * What a held wait's look asks its board: the call's input, and on every look after the first, the
 * call it is and its form, which the board keeps the wait's answer by.
 */
type Looking = Partial<WaitInput> & Pick<WaitFor, "openCall" | "passedAck">;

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
 * Kept one release for a 0.9.1 edge, which still cancels a 2025-era client's call: it touches no
 * store and answers `null`, as 0.9.1's own did once it was done (`legacyCancelled`). The line after
 * `BARE_ANSWERS_LAST` deletes it with the server's `log/legacy.ts`.
 */
const cancelCall = Effect.fn("MessagesCore.cancelCall")(function* () {
	return yield* Effect.succeed(null);
});

/**
 * Waits on a board, as a blocking call held until the edge's `until`, timed from the call's arrival,
 * and never more than 50 s (`holdWait`): the board looks first, acknowledging the call's `ack` and
 * replacing the holder's older wait, and answers at once what it has to show, a replacement or a
 * report; otherwise the wait opens a socket on the board, and every look after it carries the call's
 * id and form, which the board keeps the wait's answer by. The first look's notices, an unknown
 * `ack` and an ignored `after`, are carried onto whichever page it answers. A wait as a name the
 * board ends is told why its claim did; a wait as no name ends only with its person's removal, and is
 * `NameNotHeld`, as their calls are.
 */
const waitHeld = Effect.fn("MessagesCore.wait")(function* (
	caller: MessagesCaller,
	input: WaitInput,
	wait: Wait,
) {
	const board = yield* waitBoard(input);

	const look = (given: Looking) =>
		Effect.flatMap(onBoard(caller, board, "waited", given), decoded(Waited));

	const first = yield* look(defined(input));

	if (answers(first.page)) {
		return first.page;
	}

	const { waitFor } = first;
	const flags = firstFlags(first.page);

	const { ack: _acked, ...unacked } = input;
	const asked: Looking = defined(unacked);
	const placed: Looking = waitFor.everything ? { ...asked, after: waitFor.after } : asked;

	const opened: Looking =
		waitFor.openCall === undefined ? placed : { ...placed, openCall: waitFor.openCall };

	const later: Looking =
		waitFor.passedAck === undefined ? opened : { ...opened, passedAck: waitFor.passedAck };

	const again = Effect.map(look(later), ({ page }) => ({ ...page, ...flags }));

	return yield* holdWait(wait, {
		open: openWait(yield* boardFetch(caller, board), waitFor),
		look: again,
		ended: waitFor.name === null ? Effect.fail(new NameNotHeld()) : again,
		after: waitFor.after,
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

	const exit = decodeExit(yield* reach(() => answer.json(), false));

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
		const known = yield* inDirectory(space, "beginRemoval", { person });

		yield* everyOf(known, (board) =>
			onBoard({ space, person: HOST }, board, "removePerson", { person }),
		);

		yield* inDirectory(space, "endRemoval", { person });
	});

/**
 * Keeps the host's words `said` on the workspace `space`'s people, of the revision `revision`
 * (docs/messages.md, "Counting and pausing"): in the workspace's directory first, then on every board
 * it knew as it kept them. A board it didn't hears the word on a person as it tells of them. Running it
 * again, as after a board that didn't answer, says the same again.
 */
const pause = (space: string, said: ReadonlyArray<PauseWord>, revision: number) =>
	Effect.gen(function* () {
		const known = yield* inDirectory(space, "keepWords", { said, revision });

		yield* everyOf(known, (board) =>
			onBoard({ space, person: HOST }, board, "keepWords", { said, revision }),
		);
	});

/**
 * Erases the workspace `space` (docs/messages.md, "The history"): every board its directory knows,
 * then the directory, so one that stopped half way still knows the boards it has left to erase.
 */
const erase = (space: string) =>
	Effect.gen(function* () {
		const stores = yield* Stores;
		const known = yield* inDirectory(space, "known", undefined);

		yield* everyOf(known, (board) => reach(() => stores.board(space, board).erase(), true));
		yield* reach(() => stores.directory(space).erase(), true);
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
 * The boundary every call runs at, named `call` (`resultAt`): what it came to, answered as a value at
 * revision 2, never a throw. A refusal is an answer already, in its data; a call from a caller newer
 * than the core is `CoreBehind`, logged by no one; a call that died only of stores that never answered
 * (`unreachable`) is logged here, once, as a warning, `messages.store_unreachable`, and answered
 * `StoreUnreachable`; anything else is logged as an error, `boundary.call_failed`, naming a fresh
 * incident, which the answer, `CallDied`, carries.
 */
const atBoundary = (call: MessagesCoreCall) =>
	resultAt(call, {
		codes: MESSAGES_CODES,
		failures: { CoreBehind: "CoreBehind" },
		texts: { CoreBehind: CODE_TEXT.CoreBehind },
		unreachable,
		unreachableLine: {
			event: EVENTS.storeUnreachable,
			message: "A store didn't answer a call to Messages' core",
		},
	});

/**
 * What a call whose run was interrupted before its boundary answered is answered: `CallDied`, naming
 * a fresh incident, which one error names, as the server's core writes `core.call_died`.
 */
export const diedUnanswered = (
	call: MessagesCoreCall,
	space: string,
): ServiceResult<never, MessagesError> => {
	const incident = newIncident();

	log(MESSAGES_CORE).error(
		LOG_EVENTS.callFailed,
		"A call to Messages' core died before it was answered",
		{
			"loopback.call": call,
			"loopback.space.id": space,
			"loopback.incident.id": incident,
		},
	);

	return {
		rpc: RPC_REVISION,
		ok: false,
		error: { code: "CallDied", message: CODE_TEXT.CallDied, incident },
	};
};

/** What a claim answers: a name taken, or with a holder token, a thread claimed for it. */
const CLAIMED = Schema.Union([Claimed, ThreadClaimed]);

/** What a read answers: a page of a board's, or with no board and no token, the workspace's boards. */
const READ = Schema.Union([Page, Boards]);

/** A wait task as it stands, or none. */
const TASK_STATE = Schema.NullOr(WaitTaskState);

/** A completed wait task's page, or none. */
const RESULT = Schema.NullOr(Page);

/** What a claim answers an r1 caller, encoded through revision 1's own schemas. */
const CLAIMED_R1 = Schema.Union([ClaimedR1, ThreadClaimedR1]);

/** What a read answers an r1 caller. */
const READ_R1 = Schema.Union([PageR1, BoardsR1]);

/**
 * The schema an answer is encoded through for `caller`: revision 1's for a caller that reads 1, so
 * no field revision 2 added reaches an edge whose strict schemas would refuse it.
 */
const at = <S extends Schema.Decoder<unknown>, T extends Schema.Decoder<S["Type"]>>(
	caller: MessagesCaller,
	latest: S,
	first: T,
): S | T => (readsOf(caller) < 2 ? first : latest);

/**
 * A call from a caller that reads a later revision of Messages' contract than this core: refused
 * before anything runs, as `CoreBehind`, which the edge serves as `core.retry_later`.
 */
const behind = (caller: MessagesCaller): Effect.Effect<void, CoreBehind> =>
	readsOf(caller) > REVISION ? Effect.fail(new CoreBehind()) : Effect.void;

/**
 * Whether the workspace `space`'s directory answers, and the Worker has bound its boards' class, so
 * the core can reach its stores (`MessagesCoreRpc.ready`). The directory is only read, so it records
 * no one, and no board is made.
 */
const readied = (space: string) =>
	Effect.andThen(
		Effect.flatMap(Stores, (stores) => reach(async () => stores.boardsBound(), false)),
		inDirectory(space, "boards", undefined),
	);

/**
 * Messages' core as its callers reach it: every workspace's boards and directories, served over RPC
 * to an edge, which established who is calling, and to a host. It routes each call to its store: a
 * call with a holder token to the board the token names, one that names a board to that board, one
 * with a wait task's id to the board the id names, and a list to the workspace's directory. A wait it
 * holds on a socket to its board (src/core/waiting.ts).
 *
 * Every call runs at its boundary (`atBoundary`), and answers what it came to as a value, the
 * `ServiceResult` treaty at revision 2, never a throw, as the server's core answers: a refusal is an
 * answer, typed as the contract declares it (`CoreAnswer`), and a host's call answers nothing; what
 * died is logged there, once, with the call's name and workspace, and answered `CallDied`, naming the
 * incident its line names; a call whose store never answered is answered `StoreUnreachable`, logged
 * as a warning. A caller naming no `rpc`, as every 0.10.0 caller does, is answered as before, for one
 * release (`legacyAnswer`). A live socket is opened through `fetch`, which answers with the board's
 * socket, or with its refusal, or failure, at its status. Every call to a board or a directory names
 * the revision and the build of the code making it,
 * and is made as the server's core makes a call to a store (`callBoard`, `callDirectory`): one a
 * store on older code refuses as `Outdated` is made again until it is on the new code, and one it
 * never answered is made again where its operation is safe to run twice.
 *
 * A Worker with no `MESSAGES_KEY` it can use, which every board needs to start (`masterOf`), answers
 * every call, and every live socket, that it isn't configured (`NotConfigured`), reaching no board:
 * the edge answers it as a deployment that isn't configured, and pages for it, so nothing is logged
 * here.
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
	 * What every call answers while the Worker has no `MESSAGES_KEY` it can use (`NotConfigured`),
	 * saying what it must be, never what it is; none once it has.
	 */
	#unconfigured(): ServiceResult<never, MessagesError> | undefined {
		try {
			masterOf(this.env);

			return undefined;
		} catch {
			return { rpc: RPC_REVISION, ok: false, error: { code: "NotConfigured", message: KEY_UNSET } };
		}
	}

	/**
	 * Runs a call at its boundary (`atBoundary`), in the workspace `space`, with the Worker's stores,
	 * and answers what it came to; a Worker that can't run any call answers `NotConfigured` first,
	 * reaching no store.
	 */
	async #result<A>(
		call: MessagesCoreCall,
		space: string,
		effect: Effect.Effect<A, CoreBehind, Stores>,
	): Promise<ServiceResult<A, MessagesError>> {
		const unconfigured = this.#unconfigured();

		if (unconfigured !== undefined) {
			return unconfigured;
		}

		const exit = await runtime.runPromiseExit(
			effect.pipe(
				atBoundary(call),
				Effect.annotateLogs({ "loopback.space.id": space }),
				Effect.provideService(Stores, this.#stores()),
			),
		);

		if (Exit.isSuccess(exit)) {
			return exit.value;
		}

		// Only an interrupt of the run itself reaches here, as `resultAt` answers every other end.
		return diedUnanswered(call, space);
	}

	/**
	 * Runs a person's or an agent's call, and answers what it came to, at the highest revision the core
	 * has at or below the caller's (`legacyAnswer`): what it answered, decoded by `schema`, at 200, or
	 * the refusal it failed with, at its status (`refusalOf`), as data; a call that came to no answer
	 * of its own as its failure. What a board knew of the lapses on a page it answered goes beside the
	 * body, which `schema` holds to the contract (`PagedAnswer`). A caller naming no `rpc` is answered as
	 * before (`PERSON_LEGACY`).
	 */
	async #answer<S extends Schema.Decoder<unknown>>(
		call: MessagesCoreCall,
		caller: MessagesWireCaller,
		effect: Effect.Effect<unknown, Refusal, Stores>,
		schema: S,
	): Promise<ServiceResult<PagedAnswer<S["Type"]>, MessagesError>> {
		const answered = Effect.andThen(
			behind(caller),
			effect.pipe(
				Effect.flatMap((value) =>
					Effect.map(
						Effect.orDie(Schema.decodeUnknownEffect(schema)(value)),
						(body): PagedAnswer<S["Type"]> => ({
							status: 200,
							body,
							...Option.getOrUndefined(decodeLapses(value)),
						}),
					),
				),
				Effect.result,
				Effect.map((result) =>
					Result.match(result, {
						onSuccess: (answer) => answer,
						onFailure: refusalOf,
					}),
				),
			),
		);

		return legacyAnswer<MessagesError>(
			namedBy(caller),
			PERSON_LEGACY,
		)(await this.#result(call, caller.space, answered));
	}

	/**
	 * Runs a call of a person's or an agent's that the board refuses nothing, as a task's check: a
	 * refusal is a defect of the call's, logged as one. It answers what it came to, at 200.
	 */
	async #unrefused<S extends Schema.Decoder<unknown>>(
		call: MessagesCoreCall,
		caller: MessagesWireCaller,
		effect: Effect.Effect<unknown, Refusal, Stores>,
		schema: S,
	): Promise<ServiceResult<Answer<200, S["Type"]>, MessagesError>> {
		const answered = Effect.andThen(
			behind(caller),
			Effect.orDie(effect).pipe(
				Effect.flatMap((value) => Effect.orDie(Schema.decodeUnknownEffect(schema)(value))),
				Effect.map((body): Answer<200, S["Type"]> => ({ status: 200, body })),
			),
		);

		return legacyAnswer<MessagesError>(
			namedBy(caller),
			PERSON_LEGACY,
		)(await this.#result(call, caller.space, answered));
	}

	/**
	 * Runs a host's call, which answers nothing but what it came to. A board refuses a host's call
	 * nothing, so a refusal here is a defect of the call's, logged as one. A caller naming no `rpc` is
	 * answered as before (`HOST_LEGACY`).
	 */
	async #host(
		call: MessagesCoreCall,
		space: string,
		rpc: number | undefined,
		effect: Effect.Effect<void, Refusal, Stores>,
	): Promise<ServiceResult<void, MessagesError>> {
		return legacyAnswer<MessagesError>(
			rpc,
			HOST_LEGACY,
		)(await this.#result(call, space, Effect.asVoid(Effect.orDie(effect))));
	}

	claim(caller: MessagesWireCaller, input: ClaimInput) {
		return this.#answer("claim", caller, claim(caller, input), at(caller, CLAIMED, CLAIMED_R1));
	}

	release(caller: MessagesWireCaller, input: ReleaseInput) {
		return this.#answer(
			"release",
			caller,
			release(caller, input),
			at(caller, Released, ReleasedR1),
		);
	}

	post(caller: MessagesWireCaller, input: PostInput) {
		return this.#answer("post", caller, post(caller, input), at(caller, Posted, PostedR1));
	}

	read(caller: MessagesWireCaller, input: ReadInput) {
		return this.#answer("read", caller, read(caller, input), at(caller, READ, READ_R1));
	}

	follow(caller: MessagesWireCaller, input: ReadInput) {
		return this.#answer("follow", caller, follow(caller, input), at(caller, Page, PageR1));
	}

	boards(caller: MessagesWireCaller) {
		return this.#answer("boards", caller, boards(caller), Boards);
	}

	removeEntry(caller: MessagesWireCaller, board: string, seq: number) {
		return this.#answer("removeEntry", caller, removeEntry(caller, board, seq), Schema.Null);
	}

	wait(caller: MessagesWireCaller, input: WaitInput, wait: Wait) {
		return this.#answer("wait", caller, waitHeld(caller, input, wait), at(caller, Page, PageR1));
	}

	/**
	 * Kept for a 0.9.1 edge that still cancels a 2025-era client's call: it touches no store and
	 * answers `null`, bare, to every caller, whatever it names (`legacyCancelled`). It is no call of the
	 * core's RPC (`MessagesCoreRpc`), and the line after `BARE_ANSWERS_LAST` deletes it with the
	 * server's `log/legacy.ts`.
	 */
	async cancelCall(_caller: MessagesCaller, _call: string): Promise<Answer<200, null>> {
		await runtime.runPromise(cancelCall());

		return legacyCancelled();
	}

	startWait(caller: MessagesWireCaller, input: WaitInput) {
		return this.#answer("startWait", caller, startWait(caller, input), StartedWait);
	}

	checkWait(caller: MessagesWireCaller, taskId: string, wait: Wait) {
		return this.#unrefused("checkWait", caller, checkWait(caller, taskId, wait), TASK_STATE);
	}

	waitResult(caller: MessagesWireCaller, taskId: string) {
		return this.#answer(
			"waitResult",
			caller,
			waitResult(caller, taskId),
			at(caller, RESULT, Schema.NullOr(PageR1)),
		);
	}

	cancelWait(caller: MessagesWireCaller, taskId: string) {
		return this.#unrefused("cancelWait", caller, cancelWait(caller, taskId), TASK_STATE);
	}

	/**
	 * Opens a board's live socket, as `liveUpgrade` asks for one, answered as a `Response` to every
	 * caller, at its boundary as every call is: the board's 101, or the refusal of a socket it doesn't
	 * open, at its status, as JSON. A board that never answered is 503 `core.retry_later`, a Worker that
	 * can't run any call 500 `server.not_configured`, saying what its setting must be, and a defect 500
	 * `server.defect`, naming the incident its line names. A request that isn't an upgrade is answered
	 * 426, another path 404, and an upgrade that names no opening 400, each read by no one but the edge.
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

		const result = await this.#result(
			"fetch",
			opening.value.caller.space,
			Effect.result(live(opening.value, request)),
		);

		if (result.ok) {
			if (Result.isSuccess(result.data)) {
				return result.data.success;
			}

			const { status, body } = refusalOf(result.data.failure);

			return Response.json(body, { status });
		}

		const { error } = result;

		switch (error.code) {
			case "StoreUnreachable":
			case "CoreBehind":
				return Response.json(
					{ code: "core.retry_later", message: "A store didn't answer. Try again." },
					{ status: 503, headers: { "Retry-After": String(RETRY_AFTER_SECONDS) } },
				);
			case "NotConfigured":
				return Response.json(
					{ code: "server.not_configured", message: error.message },
					{ status: 500 },
				);
			case "CallDied":
				return Response.json(
					{
						code: "server.defect",
						message: `Something went wrong in Loopback. Incident ${error.incident ?? newIncident()}.`,
					},
					{ status: 500 },
				);
		}
	}

	erase(space: string, rpc?: number) {
		return this.#host("erase", space, revisionOf(rpc), erase(space));
	}

	removePerson(space: string, person: string, rpc?: number) {
		return this.#host("removePerson", space, revisionOf(rpc), removePerson(space, person));
	}

	pause(space: string, said: ReadonlyArray<PauseWord>, revision: number, rpc?: number) {
		return this.#host("pause", space, revisionOf(rpc), pause(space, said, revision));
	}

	async revision(): Promise<number> {
		return REVISION;
	}

	ready(space: string, rpc?: number) {
		return this.#host("ready", space, revisionOf(rpc), readied(space));
	}
}
