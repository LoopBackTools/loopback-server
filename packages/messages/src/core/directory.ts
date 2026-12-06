import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-do";
import { loggerLayer } from "@loopbacktools/server/log";
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Layer, ManagedRuntime } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import type { Boards } from "../contract/index.ts";
import { CANCEL_KEEP_MS } from "../domain/limits.ts";
import { MESSAGES_CORE } from "../log/index.ts";
import { stored, transaction, Transactions } from "./storage.ts";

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
};

/** The migrations as Effect's migrator runs them, those newer than the newest the directory recorded. */
const migrations = SqliteMigrator.layer({ loader: Migrator.fromRecord(MIGRATIONS) });

/** What every one of the directory's calls runs with. */
type DirectoryServices = SqlClient.SqlClient | Transactions;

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

/**
 * The call `call`, a hash of who called and the name the edge gave it, waits on the board `board`
 * from now: kept for a cancel of it to reach the board (`cancelCall`). What is older than
 * `CANCEL_KEEP_MS` is let go as it is kept.
 */
const waitingOn = Effect.fn("Directory.waitingOn")(function* (call: string, board: string) {
	const sql = yield* SqlClient.SqlClient;
	const now = yield* Clock.currentTimeMillis;

	yield* transaction(
		Effect.gen(function* () {
			yield* sql`DELETE FROM waiting_calls WHERE at < ${now - CANCEL_KEEP_MS}`.pipe(stored);
			yield* sql`
				INSERT INTO waiting_calls (call, board, at) VALUES (${call}, ${board}, ${now})
				ON CONFLICT (call, board) DO NOTHING
			`.pipe(stored);
		}),
	);
});

/**
 * The call `call`, a hash of who called and the name the edge gave it, was cancelled now: answers
 * the boards it waited on, for each to take back what it handed the call. Cancels older than
 * `CANCEL_KEEP_MS` are let go as it is kept; cancelling it again keeps when it first was.
 */
const cancelCall = Effect.fn("Directory.cancelCall")(function* (call: string) {
	const sql = yield* SqlClient.SqlClient;
	const now = yield* Clock.currentTimeMillis;

	return yield* transaction(
		Effect.gen(function* () {
			yield* sql`DELETE FROM cancelled_calls WHERE cancelled_at < ${now - CANCEL_KEEP_MS}`.pipe(
				stored,
			);
			yield* sql`
				INSERT INTO cancelled_calls (call, cancelled_at) VALUES (${call}, ${now})
				ON CONFLICT (call) DO NOTHING
			`.pipe(stored);

			const waited = yield* sql<{ readonly board: string }>`
				SELECT board FROM waiting_calls WHERE call = ${call} AND at >= ${now - CANCEL_KEEP_MS}
				ORDER BY board
			`.pipe(stored);

			return waited.map(({ board }) => board);
		}),
	);
});

/** Whether the call `call` was cancelled, within the last `CANCEL_KEEP_MS`. */
const cancelled = Effect.fn("Directory.cancelled")(function* (call: string) {
	const sql = yield* SqlClient.SqlClient;
	const now = yield* Clock.currentTimeMillis;

	const rows = yield* sql`
		SELECT 1 FROM cancelled_calls WHERE call = ${call} AND cancelled_at >= ${now - CANCEL_KEEP_MS}
	`.pipe(stored);

	return rows.length > 0;
});

/** Lets the mark of the person `person`'s removal go, once every board has removed them. */
const endRemoval = Effect.fn("Directory.endRemoval")(function* (person: string) {
	const sql = yield* SqlClient.SqlClient;

	yield* sql`DELETE FROM removals WHERE person = ${person}`.pipe(stored);
});

/**
 * A workspace's directory, called by the core alone: each call runs as one fiber of the one runtime
 * it builds as it starts, its migrations finished before it takes a call, as a board does
 * (src/core/board/object.ts). A call that fails rejects with what it died of, fixed text, as storage
 * failing is (`StorageFailed`), for the core to log.
 */
export class Directory extends DurableObject {
	#runtime: ManagedRuntime.ManagedRuntime<DirectoryServices, never>;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown) {
		// SAFETY: the env is the one the platform hands this class, which DurableObject keeps as it
		// came; the directory reads nothing of it.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: DurableObject types its env as the Cloudflare.Env a deployment's subclass reads, and taking it so would change the published directory's type
		super(ctx, env as never);
		this.#runtime = this.#build();

		// Build the runtime, migrations included, before the object takes any call.
		void ctx.blockConcurrencyWhile(() => this.#runtime.runPromise(Effect.void));
	}

	/** The directory's one runtime: its own SQLite, its schema migrated as it is built. */
	#build(): ManagedRuntime.ManagedRuntime<DirectoryServices, never> {
		return ManagedRuntime.make(
			Layer.mergeAll(Transactions.layer, migrations).pipe(
				Layer.provideMerge(SqliteClient.layer({ storage: this.ctx.storage })),
				Layer.merge(loggerLayer(MESSAGES_CORE)),
				Layer.orDie,
			),
		);
	}

	/**
	 * The board `board` may hold something of the person `person`'s from now on, as before a name is
	 * first taken on it: whether the directory let it, which it refuses a person whose removal is under
	 * way.
	 */
	reached(board: string, person: string): Promise<boolean> {
		return this.#runtime.runPromise(reached(board, person));
	}

	/** The board `board` opened at `at`, in ms since the epoch, with its first post. */
	opened(board: string, at: number): Promise<void> {
		return this.#runtime.runPromise(opened(board, at));
	}

	/** The workspace's boards that have opened, oldest first. */
	boards(): Promise<Boards> {
		return this.#runtime.runPromise(listed());
	}

	/** Every board the directory knows, opened or not, for the core to erase. */
	known(): Promise<ReadonlyArray<string>> {
		return this.#runtime.runPromise(known());
	}

	/**
	 * Marks the person `person`'s removal as under way and answers the boards to remove them from:
	 * every one it knows. Beginning again answers the same, and keeps when it first began.
	 */
	beginRemoval(person: string): Promise<ReadonlyArray<string>> {
		return this.#runtime.runPromise(beginRemoval(person));
	}

	/** The person `person`'s removal is done: every board has removed them. */
	endRemoval(person: string): Promise<void> {
		return this.#runtime.runPromise(endRemoval(person));
	}

	/**
	 * The call `call`, a hash of who called and the name the edge gave it, waits on the board `board`,
	 * for a cancel of it to reach the board (`cancelCall`).
	 */
	waitingOn(call: string, board: string): Promise<void> {
		return this.#runtime.runPromise(waitingOn(call, board));
	}

	/**
	 * The call `call`, a hash of who called and the name the edge gave it, was cancelled on another
	 * request: a wait held for it hears so (`cancelled`). Answers the boards it waited on.
	 */
	cancelCall(call: string): Promise<ReadonlyArray<string>> {
		return this.#runtime.runPromise(cancelCall(call));
	}

	/** Whether the call `call` was cancelled, within the last `CANCEL_KEEP_MS`. */
	cancelled(call: string): Promise<boolean> {
		return this.#runtime.runPromise(cancelled(call));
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
