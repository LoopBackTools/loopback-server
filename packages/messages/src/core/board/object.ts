import { SqliteClient } from "@effect/sql-sqlite-do";
import { log, loggerLayer, SafeMessage } from "@loopbacktools/server/log";
import { buildOf, Outdated, restarter } from "@loopbacktools/server/restart";
import type { Calling, Running } from "@loopbacktools/server/restart";
import { DurableObject } from "cloudflare:workers";
import {
	Cause,
	Clock,
	Effect,
	Exit,
	Layer,
	ManagedRuntime,
	Option,
	Predicate,
	Result,
	Schema,
} from "effect";
import { REVISION } from "../../contract/schema.ts";
import { NAME_LEASE_MS } from "../../domain/limits.ts";
import { EVENTS, MESSAGES_CORE } from "../../log/index.ts";
import { LIVE_PATH, liveOpeningOf } from "../../rpc/types.ts";
import type { Directory } from "../directory.ts";
import { encodeExit, handedBy, RESTART_REASON, RESTARTING_STATUS } from "../rpc.ts";
import type { BoardEnvelope, BoardFailure, BoardOperation, ExitJson, StoreStub } from "../rpc.ts";
import { storedCall, Transactions } from "../storage.ts";
import { callDirectory } from "../stores.ts";
import { WAIT_PATH, waitForOf, Waits } from "../waiting.ts";
import { PauseWords } from "../pause-words.ts";
import type { ThreadCounts } from "../thread-counts.ts";
import { CountOutbox } from "./count-outbox.ts";
import { Entries, WriteLock } from "./entries.ts";
import { Keys, masterOf } from "./keys.ts";
import { Following, Lives } from "./live.ts";
import { floorAbove, migrationsUpTo } from "./migrations.ts";
import { Host } from "./host.ts";
import { Caller, Names, ThisBoard, WriteRate } from "./names.ts";
import { Listing } from "./listing.ts";
import { Owed } from "./owed.ts";
import { Recipients } from "./projection.ts";
import type { Wakes } from "./projection.ts";
import { alarm, operate } from "./operations.ts";
import type { BoardServices } from "./operations.ts";
import { Threads } from "./threads.ts";
import { catchUp, opening, WaitTasks } from "./waits.ts";

/**
 * The board start's three bounded steps, once the migrations have run (`Recipients.start`), in a
 * transaction: they project nothing, and arm the alarm for the catch-up when the board is behind.
 */
const started = Effect.flatMap(Recipients, (recipients) =>
	Effect.flatMap(Transactions, (transactions) => transactions.run(recipients.start)),
);

/** The board's writer, for what it logs outside Effect, at its entry point. */
const write = log(MESSAGES_CORE);

/**
 * What a call dies of when the board can't encode its answer, as an operation that answered with
 * something JSON can't carry: fixed text, so nothing the answer held crosses the board's RPC, in the
 * defect the core logs or the error its caller is told. The board logged why, where it happened.
 */
class AnswerUnencodable extends Error {
	static readonly [SafeMessage] = "A board couldn't encode its answer. The board logged why.";
	override readonly name = "AnswerUnencodable";
	constructor() {
		super(AnswerUnencodable[SafeMessage]);
	}
}

/**
 * What every call to a board dies of while its stored data needs newer code than the board's
 * (`floorAbove`), as a rollback below a release that dropped what this code reads meets it, instead
 * of failing on a missing table: fixed text, which the core logs as a call that failed.
 */
class NeedsNewerCode extends Error {
	static readonly [SafeMessage] = "This board's stored data needs newer code.";
	override readonly name = "NeedsNewerCode";
	constructor() {
		super(NeedsNewerCode[SafeMessage]);
	}
}

/**
 * What a board's alarm that failed, and couldn't be set again, throws to the runtime, which tries it
 * again: fixed text, so what the runtime records of it holds nothing of what failed, which the board
 * logged, as the server's stores throw theirs (packages/server/src/core/space/object.ts).
 */
class AlarmFailed extends Error {
	static readonly [SafeMessage] = "A board's alarm failed. The board logged why.";
	override readonly name = "AlarmFailed";
	constructor() {
		super(AlarmFailed[SafeMessage]);
	}
}

/**
 * The last moment the board sets its alarm for: the start of 2189. `setAlarm` refuses a date after
 * 2189 ("This API doesn't support dates after 2189.", measured locally: it threw at 9.3e12 ms), and
 * the time a lease ends is read from the clock, so every time the alarm is set for is held to this
 * first: one it refused would fail every change that sets it.
 */
const LAST_ALARM = Date.UTC(2189, 0, 1);

/** The time `at` the alarm is set for, held to the last it takes. */
const bounded = (at: number) => Math.min(at, LAST_ALARM);

/**
 * How long a board's alarm that failed waits before it runs again, as the server's stores wait
 * (`RETRY_AFTER_MS` in packages/server/src/core/space/alarm.ts).
 */
const RETRY_AFTER_MS = 10_000;

/** The shortest lease a deployment may give a name: a second. */
const MIN_NAME_LEASE_MS = 1000;

/**
 * How long a board's names are leased for, in ms: its deployment's `MESSAGES_NAME_LEASE_MS`, a
 * whole number of at least 1,000, which only a test's or an end-to-end run's config sets, to see a
 * lease run out in seconds; unset or empty, as in every deployment, the plan's `NAME_LEASE_MS`. Any
 * other value throws, saying what it must be, so a board given one refuses to start.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a setting from the env the published stores take as unknown, as the server's stores read theirs (`locationOf` in packages/server/src/core/space/rpc.ts)
export const leaseOf = (env: unknown): number => {
	// SAFETY: the env is the one the platform hands a board's class, an object of the deployment's
	// bindings and settings; the setting is read as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it: a check that it is an object would answer an env of null or undefined with the plan's lease, where reading it throws today
	const value = (env as { readonly MESSAGES_NAME_LEASE_MS?: unknown }).MESSAGES_NAME_LEASE_MS;

	if (value === undefined || value === "") {
		return NAME_LEASE_MS;
	}

	const lease = Predicate.isString(value) && /^\d+$/.test(value) ? Number(value) : Number.NaN;

	if (!Number.isSafeInteger(lease) || lease < MIN_NAME_LEASE_MS) {
		throw new Error(
			`MESSAGES_NAME_LEASE_MS must be a whole number of milliseconds, at least ${MIN_NAME_LEASE_MS}, not ${JSON.stringify(value)}.`,
		);
	}

	return lease;
};

/**
 * What a board's names need of it (`Host`): its alarm, held to the last date it takes, and how long a
 * lease runs (`leaseOf`).
 */
const hostOf = ({ storage }: DurableObjectState, lease: number) =>
	Host.of({
		arm: (at) =>
			storedCall(async () => {
				const due = bounded(at);
				const set = await storage.getAlarm();

				if (set === null || set > due) {
					await storage.setAlarm(due);
				}
			}),
		schedule: (at) =>
			storedCall(() => (at === null ? storage.deleteAlarm() : storage.setAlarm(bounded(at)))),
		lease,
	});

/**
 * How a board tells its workspace's directory of itself (`Listing`), as code at `calling`: through
 * the `Directory` the Worker exports, by the workspace's name, read at every use, as the core calls
 * it (`callDirectory`), so a directory on older code is called again until it is on the new code. A
 * board reached by no name has no workspace, and tells nothing; it serves no call either.
 */
const listingOf = (
	ctx: DurableObjectState,
	here: { readonly space: string; readonly board: string } | undefined,
	calling: Calling,
) => {
	if (here === undefined) {
		const untold = Effect.die(new Error("This board has no directory to tell."));

		return Listing.of({ reachedWith: () => untold, opened: () => untold });
	}

	const directory = () => {
		// SAFETY: a Worker serving Messages' core exports the directories' class as Directory, which
		// the runtime binds in `exports`, undefined until it is bound.
		const namespace = (ctx.exports as { readonly Directory?: DurableObjectNamespace<Directory> })
			.Directory;

		if (namespace === undefined) {
			throw new Error("This board has no directory to tell.");
		}

		return namespace.getByName(here.space);
	};

	return Listing.of({
		reachedWith: (person) =>
			callDirectory(directory, calling, "reachedWith", { board: here.board, person }),
		opened: (at) =>
			Effect.asVoid(callDirectory(directory, calling, "opened", { board: here.board, at })),
	});
};

/**
 * What `call` answers with: the Exit of the operation `operation`, encoded for the trip back. One the
 * board can't encode is logged here, where it happened, with what failed and never the encoder's
 * message, so no content of the answer reaches a log, and the call dies of `AnswerUnencodable`
 * instead, as the server's stores answer (`answerOf` in packages/server/src/core/space/object.ts).
 */
const answerOf = (
	operation: BoardOperation | "live",
	exit: Exit.Exit<unknown, BoardFailure>,
): ExitJson => {
	try {
		return encodeExit(exit);
	} catch (error) {
		write.error(
			EVENTS.answerUnencodable,
			"A board couldn't encode its answer to a call, so the call died",
			{ "loopback.operation": operation },
			error,
		);

		return encodeExit(Exit.die(new AnswerUnencodable()));
	}
};

/** The workspace and the board an object's name says it is (`boardName`). */
const BoardNamed = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));

/**
 * The hook a board's subclass overrides to read a clock of its own, as a test's board does, named by
 * a symbol rather than by text, so no holder of a board's stub can call it, as the server names its
 * stores' hooks (`clockHook` in packages/server/src/core/space/object.ts).
 */
export const clockHook: unique symbol = Symbol("Board.clock");

/**
 * The hook a test's board overrides to apply its migrations only up to an older one, so a test loads
 * an older release's rows into a board at that schema, then starts it on every migration: named by a
 * symbol, as `clockHook` is.
 */
export const migrationsHook: unique symbol = Symbol("Board.migrations");

/**
 * The hook a board's subclass overrides to give it its host's count port (`withThreadCounts` in
 * ports.ts), named by a symbol, as `clockHook` is.
 */
export const threadCountsHook: unique symbol = Symbol("Board.threadCounts");

/**
 * The host's count port as a board's layers merge it: a layer serving nothing more than the board's
 * own services, as a layer serving more serves less. The board reads it as it may be there
 * (`Effect.serviceOption`).
 */
const portLayer = (port: Layer.Layer<ThreadCounts> | undefined): Layer.Layer<never> =>
	port ?? Layer.empty;

/**
 * One board: its history, and the threads, labels, names and claims derived from it, in the object's
 * own SQLite, named by its workspace and its name (`boardName`). It serves the core alone, through
 * `call`, one fiber a call, on one runtime it builds as it starts, its migrations finished before it
 * takes a call, as the server's stores do (packages/server/src/core/space/object.ts). Its one alarm
 * is set for the earliest of its jobs: a name's lease to run out, or a wait task to turn a day old
 * (`alarm`). Its agents wait on it, and anyone who may read it follows it, through sockets it accepts
 * (`fetch`), which let it hibernate.
 */
export class Board extends DurableObject implements StoreStub<BoardOperation, BoardEnvelope> {
	#runtime: ManagedRuntime.ManagedRuntime<
		Exclude<BoardServices, Caller | ThisBoard | Wakes>,
		never
	>;

	/**
	 * The workspace and the board this object is, read from the name it was reached by; none for an
	 * object reached by an id with no name, which serves no call.
	 */
	readonly #board: { readonly space: string; readonly board: string } | undefined;

	/** The time now, in ms since the epoch, by the clock the board's runtime reads. */
	readonly #now: () => number;

	/** How long the board's names are leased for, in ms (`leaseOf`). */
	readonly #lease: number;

	/** The deployment's master key, which the board wraps its keys under (`masterOf`). */
	readonly #master: Uint8Array;

	/**
	 * Whether a call, or a socket's upgrade, comes from newer code than the board's own: a later
	 * revision of Messages' contract, or a later build. The board then refuses it, running nothing,
	 * and restarts onto the new code a moment later, by the server's stores' own rule (`restarter`).
	 */
	readonly #outdatedFor: (caller: Calling | undefined) => boolean;

	/** The code the board runs, which it names in every call it makes to its directory (`Listing`). */
	readonly #own: Running;

	/** Its agents' waits: the sockets it accepts for them (src/core/waiting.ts). */
	readonly #waits: Waits;
	/** Its live sockets: the sockets it accepts for whoever follows it (live.ts). */
	readonly #lives: Lives;

	/**
	 * Whether the board's stored data needs newer code than its own (`floorAbove`), read as it starts,
	 * once its migrations have run, and again once it is erased. While it does, the board refuses every
	 * call and socket, dying of `NeedsNewerCode`, and its alarm runs nothing.
	 */
	#refusing = false;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown) {
		// SAFETY: the env is the one the platform hands this class, which DurableObject keeps as it
		// came; the board reads it only through checks of its own (`leaseOf`, `masterOf`).
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: DurableObject types its env as the Cloudflare.Env a deployment's subclass reads, and taking it so would change the published board's type
		super(ctx, env as never);
		this.#lease = leaseOf(env);
		this.#master = masterOf(env);
		this.#own = { revision: REVISION, build: buildOf(env) };
		this.#outdatedFor = restarter(this.#own, () => this.ctx.abort(RESTART_REASON));
		this.#board = Result.match(Schema.decodeUnknownResult(BoardNamed)(ctx.id.name), {
			onSuccess: ([space, board]) => ({ space, board }),
			onFailure: () => undefined,
		});

		const clock = this[clockHook]();
		this.#now = clock === undefined ? () => Date.now() : () => clock.currentTimeMillisUnsafe();
		this.#waits = new Waits(ctx);
		this.#lives = new Lives(ctx);
		// A waiting core's keep-alive pings are answered without waking the board.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.#runtime = this.#build();

		// Build the runtime, migrations included, then the board start's three bounded steps
		// (`Recipients.start`), before the object takes any call: it projects nothing.
		void ctx.blockConcurrencyWhile(() => this.#start());
	}

	/**
	 * The board's one runtime: its stores over its own SQLite, its schema migrated as it is built, and
	 * what its operations need of the object, reading the clock the board reads.
	 */
	#build(): ManagedRuntime.ManagedRuntime<
		Exclude<BoardServices, Caller | ThisBoard | Wakes>,
		never
	> {
		const sql = SqliteClient.layer({ storage: this.ctx.storage });

		const services = Layer.mergeAll(
			Entries.layer.pipe(Layer.provideMerge(Recipients.layer)),
			Owed.layer,
			Threads.layer,
			Names.layer,
			WaitTasks.layer,
			WriteRate.layer,
			WriteLock.layer,
			Transactions.layer,
			CountOutbox.layer,
			PauseWords.layer,
			Keys.layer(this.#master, this.#board),
			migrationsUpTo(this[migrationsHook]()),
		).pipe(
			Layer.provide(sql),
			Layer.merge(Layer.succeed(Host, hostOf(this.ctx, this.#lease))),
			Layer.merge(this.#waits.layer),
			Layer.merge(this.#lives.layer),
			Layer.merge(Layer.succeed(Listing, listingOf(this.ctx, this.#board, this.#own))),
			Layer.merge(portLayer(this[threadCountsHook]())),
			Layer.merge(loggerLayer(MESSAGES_CORE)),
			Layer.orDie,
		);

		const clock = this[clockHook]();

		return ManagedRuntime.make(
			clock === undefined
				? services
				: services.pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, clock))),
		);
	}

	/**
	 * The clock the board's runtime reads, when it isn't the system's: none, so a deployed board reads
	 * the system's clock. A test's board holds one of its own, which nothing outside it moves. Asked
	 * once, as the board starts.
	 */
	protected [clockHook](): Clock.Clock | undefined {
		return undefined;
	}

	/**
	 * What the board runs as it starts: its migrations, as its runtime is built; then, unless its stored
	 * data needs newer code (`floorAbove`), the start's steps (`started`). A test's board held at an
	 * older schema, which has none of the tables either reads, runs neither.
	 */
	async #start(): Promise<void> {
		await this.#runtime.runPromise(Effect.void);

		if (this[migrationsHook]() !== undefined) {
			return;
		}

		this.#refusing = floorAbove(this.ctx.storage.sql);

		if (!this.#refusing) {
			await this.#runtime.runPromise(started);
		}
	}

	/**
	 * The newest migration the board applies, when it isn't the newest there is: none, so a deployed
	 * board applies every one. A test's board holds an older one, to load an older release's rows.
	 */
	protected [migrationsHook](): string | undefined {
		return undefined;
	}

	/**
	 * The count port the board's host gives it (`withThreadCounts`): none, so a board counts nothing
	 * unless its deployment exports it with one. Asked each time the board's runtime is built.
	 */
	protected [threadCountsHook](): Layer.Layer<ThreadCounts> | undefined {
		return undefined;
	}

	/**
	 * Runs the operation `operation` on `args`, as the caller `envelope` names, and answers with its
	 * Exit, encoded: what it answered, the refusal it failed with, or what it died of. A call from newer
	 * code than the board's is refused as `Outdated`, running nothing (`#outdatedFor`), and every call
	 * dies of `NeedsNewerCode`, running nothing, while its stored data needs newer code. A call meant
	 * for another board, or for an operation the board doesn't serve, runs nothing, and dies. Its
	 * parameters come in the order the server's stores take theirs (`call` in
	 * packages/server/src/core/space/object.ts).
	 */
	async call(
		operation: BoardOperation,
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for its own schema to decode (`operate`)
		args: unknown,
		envelope: BoardEnvelope,
	): Promise<ExitJson> {
		if (this.#outdatedFor(envelope)) {
			return answerOf(operation, Exit.fail(new Outdated()));
		}

		if (this.#refusing) {
			return answerOf(operation, Exit.die(new NeedsNewerCode()));
		}

		const here = this.#board;

		if (here === undefined || here.space !== envelope.space || here.board !== envelope.board) {
			return answerOf(
				operation,
				Exit.die(new Error("A call meant for another board reached this one.")),
			);
		}

		return answerOf(
			operation,
			await this.#runtime.runPromiseExit(
				operate(operation, args).pipe(
					Effect.provideService(
						Caller,
						Caller.of({ person: envelope.person, reads: envelope.reads ?? 1 }),
					),
					Effect.provideService(ThisBoard, ThisBoard.of(here)),
				),
			),
		);
	}

	/**
	 * Accepts an agent's wait, as the core opens one: a WebSocket upgrade to `/wait`, its query saying
	 * what it waits for (`waitForOf`), which the board keeps on the socket and checks as it accepts it
	 * (`Waits.accept`, `opening`); or a live socket, at `/live` (`#follow`). Anything else is refused:
	 * no upgrade 426, another path, or a board reached by no name, 404, and a query the core wouldn't
	 * write 400, each read by no one but the core, which says its status alone. A wait the board
	 * couldn't open is logged once, here, and is a 500, which the core tries again; one its erasure
	 * interrupted is a 503, and isn't logged. An upgrade from newer code than the board's, as its
	 * headers name it (`handedOn`), is a 503 too, `RESTARTING_STATUS`, before anything is opened, and
	 * the board restarts onto the new code, as it does for a call (`#outdatedFor`). While its stored
	 * data needs newer code, it opens nothing: a live socket answers that it died of `NeedsNewerCode`,
	 * and a wait's is a 500.
	 */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade.", { status: 426 });
		}

		// The core opens it again, by then on the board on the new code (`boardSocket`).
		if (this.#outdatedFor(handedBy(request))) {
			return new Response("This board is restarting onto newer code.", {
				status: RESTARTING_STATUS,
				headers: { "Retry-After": "1" },
			});
		}

		const url = new URL(request.url);

		// A live socket answers its Exit, as one it doesn't open does; a wait, as one it couldn't open.
		if (this.#refusing) {
			return url.pathname === LIVE_PATH
				? Response.json(answerOf("live", Exit.die(new NeedsNewerCode())))
				: new Response(NeedsNewerCode[SafeMessage], { status: 500 });
		}

		if (url.pathname === LIVE_PATH && this.#board !== undefined) {
			return this.#follow(request, this.#board);
		}

		if (url.pathname !== WAIT_PATH || this.#board === undefined) {
			return new Response("No such socket.", { status: 404 });
		}

		const waitFor = waitForOf(url);

		if (Option.isNone(waitFor)) {
			return new Response("The wait's query can't be read.", { status: 400 });
		}

		const exit = await this.#runtime.runPromiseExit(
			this.#waits.accept(waitFor.value, opening(waitFor.value)),
		);

		if (Exit.isSuccess(exit)) {
			return exit.value;
		}

		if (Cause.hasInterruptsOnly(exit.cause)) {
			return new Response("The board was erased as it opened the socket.", { status: 503 });
		}

		write.error(EVENTS.socketFailed, "A board couldn't open a wait's socket", {}, exit.cause);

		return new Response("The board couldn't open the socket.", { status: 500 });
	}

	/**
	 * Opens a live socket on the board `here`, as the core opens one (`liveUpgrade`): for the caller
	 * its opening names, following what it names (`Following.open`), after a chunk of the catch-up when
	 * it watches a name (`catchUp`). A socket it doesn't open answers
	 * its Exit, encoded, as JSON, as `call` answers: the refusal, or what it died of, which the core
	 * logs. One meant for another board opens nothing, and dies.
	 */
	async #follow(
		request: Request,
		here: { readonly space: string; readonly board: string },
	): Promise<Response> {
		const asked = liveOpeningOf(request);

		if (Option.isNone(asked)) {
			return new Response("The live socket's opening can't be read.", { status: 400 });
		}

		const { caller, input, until } = asked.value;

		if (caller.space !== here.space || input.board !== here.board) {
			return Response.json(
				answerOf(
					"live",
					Exit.die(new Error("A live socket meant for another board reached this one.")),
				),
			);
		}

		// A watch over a name runs a chunk of the catch-up first, as every call for a name does, so on
		// a board still catching up it reads past the checkpoint it would otherwise stop at.
		const caughtUp = input.for === undefined ? Effect.void : catchUp;

		const exit = await this.#runtime.runPromiseExit(
			Effect.andThen(
				caughtUp,
				Effect.flatMap(Following, (following) => following.open(input, until)),
			).pipe(
				Effect.provideService(
					Caller,
					Caller.of({ person: caller.person, reads: caller.revision ?? 1 }),
				),
			),
		);

		return Exit.isSuccess(exit) ? exit.value : Response.json(answerOf("live", exit));
	}

	/**
	 * Waiting cores only send keep-alive pings, which the auto-response answers without waking us, and
	 * a live socket's client sends nothing the board reads.
	 */
	override async webSocketMessage(): Promise<void> {}

	/**
	 * A wait's socket closed, as its core stopped waiting, or a live socket did. The board keeps
	 * nothing of either but the socket, so there is nothing to tell.
	 */
	override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		// Completes the close on compatibility dates before automatic replies to a close (2026-04-07).
		try {
			socket.close(code, reason);
		} catch {
			// Already closed.
		}
	}

	/**
	 * The board's alarm fired: it settles the leases of names that have run out by now, deletes the
	 * wait tasks a day old, and is set for the next of either (`alarm`); while its stored data needs
	 * newer code, it runs nothing. One that fails is logged once, here, with what failed, and set again
	 * ten seconds on, as the server's stores set theirs; one that can't be set again either throws,
	 * with fixed text, for the runtime to try it again.
	 */
	override async alarm(): Promise<void> {
		// Its stored data needs newer code: it runs nothing, and isn't set again until that code is back.
		if (this.#refusing) {
			return;
		}

		const exit = await this.#runtime.runPromiseExit(alarm());

		if (Exit.isSuccess(exit)) {
			return;
		}

		if (!Cause.hasInterruptsOnly(exit.cause)) {
			write.error(EVENTS.alarmFailed, "A board's alarm failed, and is tried again", {}, exit.cause);
		}

		try {
			// Outside the board's runtime, which may be what failed: setting it needs nothing of it.
			await this.ctx.storage.setAlarm(bounded(this.#now() + RETRY_AFTER_MS));
		} catch {
			throw new AlarmFailed();
		}
	}

	/**
	 * Deletes everything the board holds, as its workspace's erasure does (docs/messages.md, "The
	 * history"): its history and every table derived from it, its alarm, and its sockets, which are
	 * closed. Erased, it carries on as an empty board, its schema applied afresh before it takes
	 * another call, as the server's stores carry on (packages/server/src/core/space/object.ts). What
	 * it held is gone from the live database at once. Erasing it again is safe: it deletes nothing
	 * more.
	 */
	async erase(): Promise<void> {
		await this.ctx.blockConcurrencyWhile(async () => {
			for (const socket of this.ctx.getWebSockets()) {
				try {
					socket.close(1000, "The board was erased.");
				} catch {
					// Already closing.
				}
			}

			const erased = this.#runtime;
			// Deleted first, so no alarm wakes the board to make its storage again.
			await this.ctx.storage.deleteAlarm();
			await this.ctx.storage.deleteAll();
			this.#runtime = this.#build();
			await this.#start();
			await erased.dispose();
		});
	}
}
