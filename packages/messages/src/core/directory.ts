import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-do";
import { loggerLayer } from "@loopbacktools/server/log";
import { buildOf, Outdated, restarter } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { Boards, REVISION } from "../contract/schema.ts";
import { MESSAGES_CORE } from "../log/index.ts";
import { encodeExit, RESTART_REASON } from "./rpc.ts";
import type { ExitJson, StoreStub } from "./rpc.ts";
import { stored, transaction, Transactions } from "./storage.ts";
import { argumentsOf } from "./arguments.ts";
import { keepEach, KeepWordsArguments, KeptWord, PauseWords } from "./pause-words.ts";

/**
 * A workspace's directory: one small Durable Object per workspace, named by it, which knows the
 * workspace's boards (docs/messages.md, "The history"). It lists those that have opened, for the view
 * and for agents, and it is how the core finds every board a removal or an erasure must reach.
 *
 * A board tells it of itself before it holds anything (src/core/board/listing.ts, `Listing`):
 * before a name is first taken on it, and before its first post opens it. So the directory knows a
 * board that holds only a name taken, which it doesn't list, and a person's removal or the
 * workspace's erasure reaches it all the same.
 *
 * It marks a person's removal while it is under way, so no board takes a name for them meanwhile,
 * and lets the mark go once every board has removed them, so someone who joins again by the same id
 * starts afresh.
 *
 * It keeps the calls its workspace's callers cancelled on another request, as a 2025-era MCP client
 * cancels one, for a while, so a wait held for the call, on whichever board, hears it at its next
 * lap and before it hands anything over (`MessagesCore.cancelCall`); and the boards each such call
 * waited on, so a cancel reaches the board that may have handed the call something, to take it back.
 * A cancel names nothing but its call, so the workspace's one directory is where a wait and its
 * cancel meet.
 *
 * It keeps the host's last word on each person, paused or carrying on (`PauseWords`), which its boards
 * carry copies of: the core hands each word on to the boards known as it is kept (`keepWords`), and a
 * board made after it hears the word on a person as it tells of them (`reachedWith`).
 *
 * Every call to it names the code making it, as a call to a board does, and a directory on older
 * code refuses one from newer code as `Outdated`, running nothing, and restarts onto it, as a board
 * does (`Directory.call`); its caller makes the call again until it is answered (`callDirectory` in
 * stores.ts).
 */

/**
 * The directory's schema, by migration, applied in order when its object starts, as a board applies
 * its own (src/core/board/migrations.ts). Never edit one that has shipped, and number each next after
 * the last, with no gap.
 */
export const MIGRATIONS = {
	"0001_directory": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each board of the workspace that may hold anything, by its name, and when its first post
		// opened it, in ms since the epoch: none while it holds only a name taken.
		yield* sql`CREATE TABLE boards (name TEXT PRIMARY KEY, opened_at INTEGER)`;
		// Each person whose removal from the workspace is under way, and when it began.
		yield* sql`CREATE TABLE removals (person TEXT PRIMARY KEY, begun_at INTEGER NOT NULL)`;
	}),
	"0002_cancelled_calls": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each blocking call its caller cancelled on another request, as a 2025-era MCP client does, by
		// a hash of who called and the name the edge gave the call, and when, in ms since the epoch.
		// Kept a while, so a wait that opens after the cancel, or is about to hand over what came, hears
		// it.
		yield* sql`CREATE TABLE cancelled_calls (call TEXT PRIMARY KEY, cancelled_at INTEGER NOT NULL)`;
		yield* sql`CREATE INDEX cancelled_calls_by_time ON cancelled_calls (cancelled_at)`;
	}),
	"0003_waiting_calls": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each board a blocking call its caller may cancel on another request waited on, by the call's
		// hash, as a cancel names it, and when it began to, in ms since the epoch, so the cancel reaches
		// the board, which takes back what it handed the call. Kept as long as a cancel is.
		yield* sql`
			CREATE TABLE waiting_calls (
				call TEXT NOT NULL,
				board TEXT NOT NULL,
				at INTEGER NOT NULL,
				PRIMARY KEY (call, board)
			)
		`;
		yield* sql`CREATE INDEX waiting_calls_by_time ON waiting_calls (at)`;
	}),
	"0004_pause_words": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The host's last word on each person (src/core/pause-words.ts): the revision it came in, and the
		// pause, its end in ms since the epoch, all null for a word that carries on.
		yield* sql`
			CREATE TABLE pause_words (
				person TEXT PRIMARY KEY, revision INTEGER NOT NULL,
				until INTEGER, status INTEGER, code TEXT, message TEXT
			)
		`;
	}),
};

/** The migrations as Effect's migrator runs them, those newer than the newest the directory recorded. */
const migrations = SqliteMigrator.layer({ loader: Migrator.fromRecord(MIGRATIONS) });

/** What every one of the directory's calls runs with. */
type DirectoryServices = SqlClient.SqlClient | Transactions | PauseWords;

/**
 * The board `board` may hold something of the person `person`'s from now on: the directory knows it
 * from now on, unless the person's removal is under way, which it answers by refusing it, knowing
 * nothing new.
 */
const reached = Effect.fn("Directory.reached")(function* (board: string, person: string) {
	const sql = yield* SqlClient.SqlClient;

	return yield* transaction(
		Effect.gen(function* () {
			const removing = yield* sql`SELECT 1 FROM removals WHERE person = ${person}`.pipe(stored);

			if (removing.length > 0) {
				return false;
			}

			yield* sql`INSERT INTO boards (name) VALUES (${board}) ON CONFLICT (name) DO NOTHING`.pipe(
				stored,
			);

			return true;
		}),
	);
});

/**
 * What `reached` does, and the host's last word on the person, for the board to keep its copy of: none
 * where the host never said one. Both are of one moment, so a board is either known when a word is
 * kept, and told it then (`keepWords`), or hears it here.
 */
const reachedWith = Effect.fn("Directory.reachedWith")(function* (board: string, person: string) {
	return yield* transaction(
		Effect.gen(function* () {
			const allowed = yield* reached(board, person);
			const word = yield* (yield* PauseWords).of(person);

			return { reached: allowed, word };
		}),
	);
});

/**
 * Keeps the host's words, and answers every board the directory knows, for the core to hand them on
 * to, in one transaction, as a removal begins (`beginRemoval`), so no board is missed between the two.
 */
const keepWords = Effect.fn("Directory.keepWords")(function* (
	words: typeof KeepWordsArguments.Type,
) {
	return yield* transaction(Effect.andThen(keepEach(words), known()));
});

/** The board `board` opened at `at`, in ms since the epoch. The first time it is told stands. */
const opened = Effect.fn("Directory.opened")(function* (board: string, at: number) {
	const sql = yield* SqlClient.SqlClient;

	yield* sql`
		INSERT INTO boards (name, opened_at) VALUES (${board}, ${at})
		ON CONFLICT (name) DO UPDATE SET opened_at = COALESCE(opened_at, excluded.opened_at)
	`.pipe(stored);
});

/** The workspace's boards that have opened, oldest first. */
const listed = Effect.fn("Directory.boards")(function* () {
	const sql = yield* SqlClient.SqlClient;

	const rows = yield* sql<{ readonly name: string; readonly openedAt: number }>`
		SELECT name, opened_at AS openedAt FROM boards
		WHERE opened_at IS NOT NULL
		ORDER BY opened_at, name
	`.pipe(stored);

	const boards: Boards = {
		boards: rows.map(({ name, openedAt }) => ({
			name,
			openedAt: new Date(openedAt).toISOString(),
		})),
	};

	return boards;
});

/** Every board the directory knows, opened or not, by name. */
const known = Effect.fn("Directory.known")(function* () {
	const sql = yield* SqlClient.SqlClient;

	const rows = yield* sql<{ readonly name: string }>`SELECT name FROM boards ORDER BY name`.pipe(
		stored,
	);

	return rows.map(({ name }) => name);
});

/**
 * Marks the person `person`'s removal from the workspace as under way, unless it is already, and
 * answers every board the directory knows, for the core to remove them from.
 */
const beginRemoval = Effect.fn("Directory.beginRemoval")(function* (person: string) {
	const sql = yield* SqlClient.SqlClient;

	return yield* transaction(
		Effect.gen(function* () {
			yield* sql`
				INSERT INTO removals (person, begun_at) VALUES (${person}, ${yield* Clock.currentTimeMillis})
				ON CONFLICT (person) DO NOTHING
			`.pipe(stored);

			return yield* known();
		}),
	);
});

/*
 * A 0.9.1 core's take-back of a 2025-era client's cancelled call: there is nothing to take back once
 * an answer moves no read point, so each operation answers what is true and touches no table. A 0.9.1
 * core still calls them while it runs beside this directory, for one release: a store serves an
 * operation for one release after its last caller is gone (docs/versioned-messages.md). 0.10.1 deletes
 * them, with the `waiting_calls` and `cancelled_calls` tables.
 */

/** A 0.9.1 core's wait says which board it waits on: nothing is kept, so `null`. */
const waitingOn = Effect.fn("Directory.waitingOn")(function* (_call: string, _board: string) {
	return yield* Effect.succeed(null);
});

/** A 0.9.1 core's cancel of a call: no board has anything to take back. */
const cancelCall = Effect.fn("Directory.cancelCall")(function* (_call: string) {
	return yield* Effect.succeed<ReadonlyArray<string>>([]);
});

/** Whether a 0.9.1 core's call was cancelled: none is kept, so never. */
const cancelled = Effect.fn("Directory.cancelled")(function* (_call: string) {
	return yield* Effect.succeed(false);
});

/**
 * Lets the mark of the person `person`'s removal go, and the host's word on them, once every board has
 * removed them.
 */
const endRemoval = Effect.fn("Directory.endRemoval")(function* (person: string) {
	const sql = yield* SqlClient.SqlClient;

	yield* transaction(
		Effect.andThen(
			sql`DELETE FROM removals WHERE person = ${person}`.pipe(stored),
			Effect.flatMap(PauseWords, (words) => words.forget(person)),
		),
	);
});

/** The names of boards, as the directory answers them. */
const BoardNames = Schema.Array(Schema.String);

/**
 * What each of the directory's operations reads, by name, as its caller writes it. A call's
 * arguments cross the binding as they came, and are read by these before anything runs
 * (`argumentsOf`), as a board reads its own.
 */
const DIRECTORY_ARGUMENTS = {
	/**
	 * The board may hold something of the person's from now on (`reached`), as a board on code before
	 * 0.12.0 asks it while its workspace's stores move: the release after 0.12.0 deletes it.
	 */
	reached: Schema.Struct({ board: Schema.String, person: Schema.String }),
	/** The same, answered with the host's last word on the person (`reachedWith`). */
	reachedWith: Schema.Struct({ board: Schema.String, person: Schema.String }),
	/** The host's words on people, to keep: the boards to hand them on to (`keepWords`). */
	keepWords: KeepWordsArguments,
	/** The board opened at `at`, in ms since the epoch, with its first post (`opened`). */
	opened: Schema.Struct({ board: Schema.String, at: Schema.Number }),
	/** The workspace's boards that have opened, oldest first (`listed`). */
	boards: Schema.Undefined,
	/** Every board the directory knows, for the core to erase (`known`). */
	known: Schema.Undefined,
	/** The person's removal is under way: the boards to remove them from (`beginRemoval`). */
	beginRemoval: Schema.Struct({ person: Schema.String }),
	/** The person's removal is done (`endRemoval`). */
	endRemoval: Schema.Struct({ person: Schema.String }),
	/** The call waits on the board, for a cancel of it to reach the board (`waitingOn`). */
	waitingOn: Schema.Struct({ call: Schema.String, board: Schema.String }),
	/** The call was cancelled on another request: the boards it waited on (`cancelCall`). */
	cancelCall: Schema.Struct({ call: Schema.String }),
	/** Whether the call was cancelled, within the last `CANCEL_KEEP_MS` (`cancelled`). */
	cancelled: Schema.Struct({ call: Schema.String }),
};

/** Everything the directory serves through its `call`, by name. */
export type DirectoryOperation = keyof typeof DIRECTORY_ARGUMENTS;

/** What the directory's operation `O` reads, as its caller writes it. */
export type DirectoryArguments<O extends DirectoryOperation> =
	(typeof DIRECTORY_ARGUMENTS)[O]["Type"];

/**
 * What each of the directory's operations answers, by name, as its caller reads it (`callDirectory` in
 * stores.ts).
 */
export const DIRECTORY_ANSWERS = {
	reached: Schema.Boolean,
	reachedWith: Schema.Struct({ reached: Schema.Boolean, word: Schema.NullOr(KeptWord) }),
	keepWords: BoardNames,
	opened: Schema.Null,
	boards: Boards,
	known: BoardNames,
	beginRemoval: BoardNames,
	endRemoval: Schema.Null,
	waitingOn: Schema.Null,
	cancelCall: BoardNames,
	cancelled: Schema.Boolean,
} satisfies Record<DirectoryOperation, Schema.Decoder<Schema.Json>>;

/**
 * Runs `operation` on `args`, read by its own schema first (`argumentsOf`), answering JSON: what an
 * operation that answers nothing did is answered as `null`. An operation the directory doesn't serve,
 * or arguments it can't read, die, running nothing.
 */
const operate = (
	operation: DirectoryOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, for the operation's own schema to decode
	args: unknown,
): Effect.Effect<Schema.Json, never, DirectoryServices> => {
	/** Runs `run` on the arguments `schema` reads. */
	const served = <A>(
		schema: Schema.Codec<A, unknown>,
		run: (input: A) => Effect.Effect<Schema.Json, never, DirectoryServices>,
	) => Effect.flatMap(argumentsOf(`Directory.${operation}`, schema, args), run);

	switch (operation) {
		case "reached": {
			return served(DIRECTORY_ARGUMENTS.reached, ({ board, person }) => reached(board, person));
		}

		case "reachedWith": {
			return served(DIRECTORY_ARGUMENTS.reachedWith, ({ board, person }) =>
				reachedWith(board, person),
			);
		}

		case "keepWords": {
			return served(DIRECTORY_ARGUMENTS.keepWords, (words) => keepWords(words));
		}

		case "opened": {
			return served(DIRECTORY_ARGUMENTS.opened, ({ board, at }) =>
				Effect.as(opened(board, at), null),
			);
		}

		case "boards": {
			return served(DIRECTORY_ARGUMENTS.boards, () => listed());
		}

		case "known": {
			return served(DIRECTORY_ARGUMENTS.known, () => known());
		}

		case "beginRemoval": {
			return served(DIRECTORY_ARGUMENTS.beginRemoval, ({ person }) => beginRemoval(person));
		}

		case "endRemoval": {
			return served(DIRECTORY_ARGUMENTS.endRemoval, ({ person }) =>
				Effect.as(endRemoval(person), null),
			);
		}

		case "waitingOn": {
			return served(DIRECTORY_ARGUMENTS.waitingOn, ({ call, board }) =>
				Effect.as(waitingOn(call, board), null),
			);
		}

		case "cancelCall": {
			return served(DIRECTORY_ARGUMENTS.cancelCall, ({ call }) => cancelCall(call));
		}

		case "cancelled": {
			return served(DIRECTORY_ARGUMENTS.cancelled, ({ call }) => cancelled(call));
		}

		default: {
			return Effect.die(new Error(`No operation ${String(operation)}`));
		}
	}
};

/**
 * A workspace's directory, called by the core, and by its boards as each tells it of itself: each
 * call runs as one fiber of the one runtime it builds as it starts, its migrations finished before it
 * takes a call, as a board does (src/core/board/object.ts). A call answers with its Exit, encoded,
 * what it answered or what it died of, as a board's does, for its caller to log.
 */
export class Directory extends DurableObject implements StoreStub<DirectoryOperation, Calling> {
	#runtime: ManagedRuntime.ManagedRuntime<DirectoryServices, never>;

	/**
	 * Whether a call comes from newer code than the directory's own: a later revision of Messages'
	 * contract, or a later build. The directory then refuses it, running nothing, and restarts onto
	 * the new code a moment later, by the server's stores' own rule (`restarter`), as a board does.
	 */
	readonly #outdatedFor: (caller: Calling | undefined) => boolean;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown) {
		// SAFETY: the env is the one the platform hands this class, which DurableObject keeps as it
		// came; the directory reads only its build of it (`buildOf`).
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: DurableObject types its env as the Cloudflare.Env a deployment's subclass reads, and taking it so would change the published directory's type
		super(ctx, env as never);
		this.#outdatedFor = restarter({ revision: REVISION, build: buildOf(env) }, () =>
			this.ctx.abort(RESTART_REASON),
		);
		this.#runtime = this.#build();

		// Build the runtime, migrations included, before the object takes any call.
		void ctx.blockConcurrencyWhile(() => this.#runtime.runPromise(Effect.void));
	}

	/** The directory's one runtime: its own SQLite, its schema migrated as it is built. */
	#build(): ManagedRuntime.ManagedRuntime<DirectoryServices, never> {
		return ManagedRuntime.make(
			Layer.mergeAll(Transactions.layer, PauseWords.layer, migrations).pipe(
				Layer.provideMerge(SqliteClient.layer({ storage: this.ctx.storage })),
				Layer.merge(loggerLayer(MESSAGES_CORE)),
				Layer.orDie,
			),
		);
	}

	/**
	 * Runs the operation `operation` on `args`, for the code `envelope` names, and answers with its
	 * Exit, encoded: what it answered, or what it died of. A call from newer code than the
	 * directory's is refused as `Outdated`, running nothing (`#outdatedFor`).
	 */
	async call(
		operation: DirectoryOperation,
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the operation's arguments cross the binding as they came, for its own schema to decode (`operate`)
		args: unknown,
		envelope: Calling,
	): Promise<ExitJson> {
		if (this.#outdatedFor(envelope)) {
			return encodeExit(Exit.fail(new Outdated()));
		}

		return encodeExit(await this.#runtime.runPromiseExit(operate(operation, args)));
	}

	/**
	 * Deletes everything the directory holds, once the core has erased every board it knew. Erased, it
	 * carries on as an empty directory, its schema applied afresh before it takes another call. Erasing
	 * it again is safe.
	 */
	async erase(): Promise<void> {
		await this.ctx.blockConcurrencyWhile(async () => {
			const erased = this.#runtime;
			await this.ctx.storage.deleteAll();
			this.#runtime = this.#build();
			await this.#runtime.runPromise(Effect.void);
			await erased.dispose();
		});
	}
}
