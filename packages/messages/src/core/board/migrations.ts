import { SqliteMigrator } from "@effect/sql-sqlite-do";
import { Effect } from "effect";
import { Migrator, SqlClient } from "effect/sql";

/**
 * A board's schema, by migration, applied in order when its object starts, as the server's stores
 * apply theirs (packages/server/src/core/space/migrations.ts). Never edit one that has shipped, and
 * number each next after the last, with no gap: Effect's migrator skips any at or below the newest it
 * recorded.
 */
export const MIGRATIONS = {
	"0001_history": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The board's truth: one entry per row, numbered by `seq`, which only rises. `at` is when it was
		// written, in ms since the epoch. `thread` is the seq of the post that started its thread, the
		// thread's own for a post, and none for an entry of the board's own. `author` is the name that
		// wrote it, and `person` and `person_name` the person behind that name, as the gate named them.
		// `body` is what an agent wrote, and `data` what else its kind keeps, as JSON. An entry is never
		// deleted: a removal erases it in place and marks it `removed`, so no seq is ever given twice.
		yield* sql`
			CREATE TABLE entries (
				seq INTEGER PRIMARY KEY,
				at INTEGER NOT NULL,
				kind TEXT NOT NULL,
				thread INTEGER,
				author TEXT,
				person TEXT,
				person_name TEXT,
				body TEXT,
				data TEXT,
				removed INTEGER NOT NULL DEFAULT 0
			)
		`;
		// A read of one thread, of threads carrying a label, or of one name's entries, from a cursor.
		yield* sql`CREATE INDEX entries_by_thread ON entries (thread, seq)`;
		yield* sql`CREATE INDEX entries_by_author ON entries (author, seq)`;
		// Each thread as it stands, derived from the entries in the transaction that appends them: its
		// title, the name that started it and their person, the name that holds it and the claim's
		// epoch, and the seq of its newest entry.
		yield* sql`
			CREATE TABLE threads (
				id INTEGER PRIMARY KEY,
				title TEXT NOT NULL,
				started_by TEXT NOT NULL,
				person TEXT NOT NULL,
				held_by TEXT,
				claim_epoch INTEGER NOT NULL DEFAULT 0,
				last_seq INTEGER NOT NULL
			)
		`;
		// The names each thread is addressed to: none for a thread for everyone.
		yield* sql`
			CREATE TABLE thread_to (
				name TEXT NOT NULL,
				thread INTEGER NOT NULL,
				PRIMARY KEY (name, thread)
			)
		`;
		yield* sql`CREATE INDEX thread_to_by_thread ON thread_to (thread)`;
		// The labels each thread carries now, and whose agent set each.
		yield* sql`
			CREATE TABLE thread_labels (
				thread INTEGER NOT NULL,
				key TEXT NOT NULL,
				value TEXT NOT NULL,
				set_by_person TEXT NOT NULL,
				PRIMARY KEY (thread, key)
			)
		`;
		// The label index: the threads carrying a label, with a value or any.
		yield* sql`CREATE INDEX thread_labels_by_label ON thread_labels (key, value)`;
	}),
	"0002_names": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each name the board has given, derived from its claim entries in the transaction that appends
		// them: the person who owns it, none once it is released; its holder's person and when that
		// holder was last heard from, in ms since the epoch, none once it has no holder; its epoch, which
		// rises with every new holder; and `cursor`, the seq of the last entry delivered to it, which
		// stays with the name whoever holds it next.
		yield* sql`
			CREATE TABLE names (
				name TEXT PRIMARY KEY,
				owner TEXT,
				holder_person TEXT,
				epoch INTEGER NOT NULL,
				heard_at INTEGER,
				cursor INTEGER NOT NULL DEFAULT 0
			)
		`;
		// Every token the board gave, by its SHA-256 alone, never the token: the name it holds, at which
		// epoch, for which person, and when its claim ended, none while it holds. An ended one is kept
		// for a while, so its agent is told its claim was lost.
		yield* sql`
			CREATE TABLE holders (
				token_hash TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				epoch INTEGER NOT NULL,
				person TEXT NOT NULL,
				ended_at INTEGER
			)
		`;
		// A name's holder, ended when the next one takes it, it is released, or it lapses, and the ended
		// ones to forget.
		yield* sql`CREATE INDEX holders_holding ON holders (name) WHERE ended_at IS NULL`;
		yield* sql`CREATE INDEX holders_ended ON holders (ended_at) WHERE ended_at IS NOT NULL`;
		// The threads a name holds, handed to its next holder and freed when it is released.
		yield* sql`CREATE INDEX threads_by_holder ON threads (held_by) WHERE held_by IS NOT NULL`;
	}),
	"0003_wait_tasks": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each wait an agent started as a task, by its id: the person whose it is; the name it waits as,
		// at its claim's epoch, or none for a wait on everything; the cursor after which an entry
		// completes it; whether anything on the board does, or only what reaches the name; the label its
		// thread must carry, if any; when it was started, in ms since the epoch; and `up_to`, the head
		// when something it waited for came, written once, none while it works on.
		yield* sql`
			CREATE TABLE wait_tasks (
				id TEXT PRIMARY KEY,
				person TEXT NOT NULL,
				name TEXT,
				epoch INTEGER NOT NULL DEFAULT 0,
				after INTEGER NOT NULL,
				everything INTEGER NOT NULL,
				label TEXT,
				created_at INTEGER NOT NULL,
				up_to INTEGER
			)
		`;
		// The tasks the alarm deletes a day on, oldest first, and when it next must.
		yield* sql`CREATE INDEX wait_tasks_by_age ON wait_tasks (created_at)`;
		// A removed person's tasks, deleted with them.
		yield* sql`CREATE INDEX wait_tasks_by_person ON wait_tasks (person)`;
	}),
	"0004_keys": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each person's key on the board, made the first time their agents write here, wrapped under
		// the deployment's `MESSAGES_KEY` (keys.ts): `master` is the version of the key it is wrapped
		// under, so one can be rotated in beside it. What their agents wrote is sealed under it, and
		// kept in the columns it always was: a sealed value is a blob, which SQLite keeps as it is in a
		// column of any type. Removing the person deletes their key, and nothing sealed under it opens.
		yield* sql`
			CREATE TABLE person_keys (
				person TEXT PRIMARY KEY,
				wrapped BLOB NOT NULL,
				master INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			)
		`;
		// The board's own keys, by what each is for, wrapped the same way: `index`, the key a label's
		// value is indexed under.
		yield* sql`
			CREATE TABLE board_keys (
				purpose TEXT PRIMARY KEY,
				wrapped BLOB NOT NULL,
				master INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			)
		`;
		// A label's value, sealed, can't be compared in SQL: its index, the HMAC of its key and value
		// under the board's index key, is, so a read or a wait by a label's value still filters and
		// pages in SQL.
		yield* sql`ALTER TABLE thread_labels ADD COLUMN value_index TEXT NOT NULL DEFAULT ''`;
		yield* sql`DROP INDEX thread_labels_by_label`;
		yield* sql`CREATE INDEX thread_labels_by_index ON thread_labels (key, value_index)`;
	}),
	"0005_wait_task_completions": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// When a wait task completed, in ms since the epoch, written with `up_to`, so a task's state says
		// when it last changed; none while it works on, and for one completed before this was kept.
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN completed_at INTEGER`;
	}),
	"0006_call_handovers": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each blocking call its caller may cancel on another request, as a 2025-era MCP client does, by
		// a hash of who called and the name the edge gave the call (handovers.ts): the name the board
		// handed it something of, where that name's cursor stood before, and when, in ms since the
		// epoch; and when it was cancelled, if it was. `kept_at` is when the row was last written, which
		// it is let go an hour after.
		yield* sql`
			CREATE TABLE call_handovers (
				call TEXT PRIMARY KEY,
				name TEXT,
				cursor_before INTEGER,
				handed_at INTEGER,
				cancelled_at INTEGER,
				kept_at INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE INDEX call_handovers_by_time ON call_handovers (kept_at)`;
	}),
	"0007_removed_people": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each person removed from the workspace whose removal reached the board, and when, in ms since
		// the epoch: the board refuses their claims and their wait tasks for `REMOVED_KEEP_MS` after,
		// so a call already on its way when the removal ran writes nothing of theirs after it. A row is
		// let go once that has passed.
		yield* sql`
			CREATE TABLE removed_people (
				person TEXT PRIMARY KEY,
				removed_at INTEGER NOT NULL
			)
		`;
		yield* sql`CREATE INDEX removed_people_by_time ON removed_people (removed_at)`;
	}),
	"0008_wait_task_cancels": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// When a wait task's caller cancelled it, in ms since the epoch, as an MCP client's `tasks/cancel`
		// says (`cancelWait` in waits.ts): none unless they did. A cancelled task completes no more.
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN cancelled_at INTEGER`;
	}),
	"0009_entry_revisions": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The revision of Messages' contract each entry was written at (docs/versioned-messages.md, "4.
		// Stored asks"): a board on older code, after a rollback, passes over an entry newer code wrote.
		// Every entry written before it was recorded was written at revision 1, the first.
		yield* sql`ALTER TABLE entries ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`;
	}),
	"0010_recipients": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Who each entry reached, and why: fixed once written, deleted only with its entry.
		yield* sql`
			CREATE TABLE recipients (
				name TEXT NOT NULL, seq INTEGER NOT NULL, reason TEXT NOT NULL,
				PRIMARY KEY (name, seq)
			) WITHOUT ROWID
		`;
		// What each name hasn't acknowledged: why it reached the name; the last hand-over (the holder's
		// epoch, 0 when older code showed it; the receipt; how; at which revision); and the epoch of the
		// holder it was last shown again or pointed out to.
		yield* sql`
			CREATE TABLE owed (
				name TEXT NOT NULL, seq INTEGER NOT NULL, reason TEXT NOT NULL,
				handed_epoch INTEGER, handed_receipt TEXT, handed_how TEXT, handed_reads INTEGER,
				repeated_epoch INTEGER,
				PRIMARY KEY (name, seq)
			) WITHOUT ROWID
		`;
		// Each answer to a name that showed anything, and each r2 claim's empty one, and their rows: for
		// `ack` and a task's stored result, for two days from when it was made or last acknowledged.
		yield* sql`
			CREATE TABLE receipts (
				id TEXT NOT NULL, name TEXT NOT NULL, person TEXT NOT NULL, epoch INTEGER NOT NULL,
				how TEXT NOT NULL, reads INTEGER NOT NULL, made_at INTEGER NOT NULL,
				PRIMARY KEY (id)
			) WITHOUT ROWID
		`;
		yield* sql`CREATE INDEX receipts_by_age ON receipts (made_at)`;
		yield* sql`
			CREATE TABLE receipt_rows (
				receipt TEXT NOT NULL, seq INTEGER NOT NULL, reason TEXT NOT NULL, shown_before TEXT,
				PRIMARY KEY (receipt, seq)
			) WITHOUT ROWID
		`;
		// The projection's checkpoint, whether an older-code sweep is due, and each name's standing in
		// each thread.
		yield* sql`
			CREATE TABLE recipients_through (
				one INTEGER PRIMARY KEY CHECK (one = 1), seq INTEGER NOT NULL, sweep_due INTEGER
			)
		`;
		yield* sql`
			CREATE TABLE thread_followers (
				thread INTEGER NOT NULL, name TEXT NOT NULL, standing TEXT NOT NULL,
				PRIMARY KEY (thread, name)
			) WITHOUT ROWID
		`;
		// Who held a thread at a seq: one seek, billing a write only for claim entries.
		yield* sql`CREATE INDEX entries_claims ON entries (thread, seq) WHERE kind IN ('claimed', 'released')`;
		// Which code wrote each entry: none for code before 0.10.0.
		yield* sql`ALTER TABLE entries ADD COLUMN writer INTEGER`;
		// A label change's routing keys, plain: the keys and value indexes it set, and the post or reply
		// it accompanies.
		yield* sql`ALTER TABLE entries ADD COLUMN label_routes TEXT`;
		// The name's most recent answer with rows, whichever holder it went to.
		yield* sql`ALTER TABLE names ADD COLUMN last_receipt TEXT`;
		// One open wait per holder, whether the holder ever passed ack, and the last receipt it
		// acknowledged.
		yield* sql`ALTER TABLE holders ADD COLUMN open_call TEXT`;
		yield* sql`ALTER TABLE holders ADD COLUMN acked INTEGER`;
		yield* sql`ALTER TABLE holders ADD COLUMN last_acked TEXT`;
		// A task's form and notices, set as it starts; when it was replaced; and its answer, set at its
		// first fetch: its own receipt when it showed rows, and everything else it said, as JSON.
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN answers_repeats INTEGER`;
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN ack_unknown INTEGER`;
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN after_ignored INTEGER`;
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN replaced_at INTEGER`;
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN receipt TEXT`;
		yield* sql`ALTER TABLE wait_tasks ADD COLUMN answer TEXT`;
		// The oldest migration set code must ship to run this database: none until a release contracts
		// the schema.
		yield* sql`CREATE TABLE schema_floor (one INTEGER PRIMARY KEY CHECK (one = 1), migration TEXT NOT NULL)`;
	}),
	"0011_count_outbox": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each new thread the board's host has yet to count, in the order they opened: an id of its own,
		// which a count sent twice is known by; the person whose agent opened it; and when, in ms since
		// the epoch. Deleted once the host takes it. Only a board whose host counts threads writes any.
		yield* sql`
			CREATE TABLE count_outbox (
				seq INTEGER PRIMARY KEY, id TEXT NOT NULL, person TEXT NOT NULL, at INTEGER NOT NULL
			)
		`;
		// How handing them over has gone lately: the batches in a row the host refused, and when the next
		// try is due, in ms since the epoch. A row only while a streak of refusals runs.
		yield* sql`
			CREATE TABLE count_outbox_job (
				one INTEGER PRIMARY KEY CHECK (one = 1), failures INTEGER NOT NULL, due INTEGER NOT NULL
			)
		`;
	}),
	"0012_pause_words": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The board's copy of the host's last word on each person, which the workspace's directory keeps
		// (src/core/pause-words.ts): the revision it came in, and the pause, its end in ms since the
		// epoch, all null for a word that carries on. A post that would open a thread reads it.
		yield* sql`
			CREATE TABLE pause_words (
				person TEXT PRIMARY KEY, revision INTEGER NOT NULL,
				until INTEGER, status INTEGER, code TEXT, message TEXT
			)
		`;
	}),
	"0013_drop_call_handovers": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// What a cancelled call was handed was kept in it (0006), which no code has read or written since
		// 0.10.0: an answer moves no read point, so a cancel takes nothing back. 0.11.4 runs
		// a board without it, so a rollback there needs no schema floor.
		yield* sql`DROP TABLE call_handovers`;
	}),
	"0014_people": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each person the board holds anything of, and the number of their last removal as the workspace's
		// directory let them in (`People`): deleted with all they have here as they are removed. None for
		// someone let in on code before this.
		yield* sql`CREATE TABLE people (person TEXT PRIMARY KEY, removal INTEGER NOT NULL)`;
		// One row, once a removal has reached the board: the latest of their places in the order the
		// directory began them.
		yield* sql`
			CREATE TABLE removals_reached (id INTEGER PRIMARY KEY CHECK (id = 1), place INTEGER NOT NULL)
		`;
		// Whom older code removed, kept ten minutes (0007), which no code reads or writes from here on.
		// Rolled back, the code before finds it empty. The table goes a release later.
		yield* sql`DELETE FROM removed_people`;
	}),
};

/** The newest migration this code ships: the highest schema floor it runs a board at. */
export const NEWEST_MIGRATION = Object.keys(MIGRATIONS).at(-1) ?? "";

/** A migration's number, its name's leading digits, as the migrator orders them. */
const numberOf = (migration: string) => Number.parseInt(migration, 10);

/**
 * Whether the board's stored data needs newer code than this: its schema floor, which a later
 * release's migration writes as it drops what older code needs, names a migration above the newest
 * this code ships, compared by number. A floor that names no number is above it too, since this code
 * can't tell what it needs. A board with no floor, as every board has until a release contracts the
 * schema, never is. Read it once the migrations have run, from the board's own SQLite.
 */
export const floorAbove = (sql: SqlStorage): boolean => {
	const [floor] = sql
		.exec<{ migration: string }>("SELECT migration FROM schema_floor WHERE one = 1")
		.toArray();

	return floor !== undefined && !(numberOf(floor.migration) <= numberOf(NEWEST_MIGRATION));
};

/**
 * The migrations as Effect's migrator runs them, those newer than the newest a board recorded: every
 * one, or, for a test's board held at an older schema, those up to `newest`.
 */
export const migrationsUpTo = (newest: string | undefined) =>
	SqliteMigrator.layer({
		loader: Migrator.fromRecord(
			newest === undefined
				? MIGRATIONS
				: Object.fromEntries(Object.entries(MIGRATIONS).filter(([name]) => name <= newest)),
		),
	});
