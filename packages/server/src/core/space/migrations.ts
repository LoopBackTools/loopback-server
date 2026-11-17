import { SqliteMigrator } from "@effect/sql-sqlite-do";
import { Effect } from "effect";
import { SqlClient, Migrator } from "effect/sql";

/**
 * Gives every review kept without content a note saying so. A space still on code from before
 * briefings, reached during a deploy by a Worker that knew them, kept a briefing as a review with
 * no content: a record the contract refuses, which no inbox could show and no reply could return.
 */
export const REPAIR_CONTENTLESS_REVIEWS = `
	UPDATE asks
	SET prompt = json_set(
		prompt,
		'$.content',
		json('[{"type":"markdown","text":"This arrived while Loopback was being updated, and what it showed was lost. Dismiss it, and the agent can send it again."}]')
	)
	WHERE kind = 'review' AND json_extract(prompt, '$.content') IS NULL
`;

/** The space's schema, applied in order when its object starts. Never edit one that has shipped. */
export const migrations = SqliteMigrator.layer({
	loader: Migrator.fromRecord({
		"0001_asks": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				CREATE TABLE asks (
					id TEXT PRIMARY KEY,
					kind TEXT NOT NULL,
					key TEXT NOT NULL,
					status TEXT NOT NULL,
					prompt TEXT NOT NULL,
					project TEXT,
					client TEXT,
					revises TEXT,
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					closed_at TEXT,
					last_waited_at TEXT
				)
			`;
			yield* sql`CREATE INDEX asks_by_key ON asks (key)`;
			yield* sql`CREATE INDEX asks_by_status ON asks (status, created_at)`;
			yield* sql`CREATE INDEX asks_by_closed_at ON asks (closed_at)`;
			yield* sql`
				CREATE TABLE entries (
					ask_id TEXT NOT NULL REFERENCES asks (id),
					seq INTEGER NOT NULL,
					author TEXT NOT NULL,
					body TEXT NOT NULL,
					delivered_at TEXT,
					PRIMARY KEY (ask_id, seq)
				)
			`;
			yield* sql`
				CREATE TABLE uploads (
					id TEXT PRIMARY KEY,
					token_hash TEXT NOT NULL UNIQUE,
					content_type TEXT NOT NULL,
					max_bytes INTEGER NOT NULL,
					status TEXT NOT NULL,
					size INTEGER,
					created_at TEXT NOT NULL,
					expires_at TEXT NOT NULL
				)
			`;
		}),
		"0002_task_cancellations": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// An agent's background task follows the reply to one of its turns. Cancelling it is
			// remembered, so the task keeps answering "cancelled" rather than going unknown.
			yield* sql`
				CREATE TABLE task_cancellations (
					ask_id TEXT NOT NULL REFERENCES asks (id),
					after_seq INTEGER NOT NULL,
					cancelled_at TEXT NOT NULL,
					PRIMARY KEY (ask_id, after_seq)
				)
			`;
		}),
		"0003_event_tickets": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// One-time passes onto the event socket, for browsers, which cannot send headers there.
			yield* sql`
				CREATE TABLE event_tickets (
					token_hash TEXT PRIMARY KEY,
					actor_id TEXT NOT NULL,
					expires_at TEXT NOT NULL
				)
			`;
		}),
		"0004_raised_by": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// Whose agent asked, as the gate named them; asks opened before it was recorded have none.
			yield* sql`ALTER TABLE asks ADD COLUMN raised_by TEXT`;
		}),
		"0005_repair_contentless_reviews": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql.unsafe(REPAIR_CONTENTLESS_REVIEWS);
		}),
		"0006_revisions": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// The revision of the contract each ask and entry was written at. Rows from before it was
			// recorded are revision 1, as is anything code from before then writes after a rollback.
			yield* sql`ALTER TABLE asks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`;
			yield* sql`ALTER TABLE entries ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`;
		}),
		"0007_followed_until": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// Until when an agent polling an ask as a background task shows as following it. Kept in
			// storage, not memory, so it survives the space hibernating between polls.
			yield* sql`ALTER TABLE asks ADD COLUMN followed_until TEXT`;
		}),
		"0008_call_cancellations": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// A blocking call its caller cancelled on another request, as a 2025-era MCP client does,
			// keyed by a hash of who called and the name its edge gave the call. Kept a while, so a wait
			// that opens after the cancel, or a reply about to be handed over, still hears it.
			yield* sql`
				CREATE TABLE call_cancellations (
					call TEXT PRIMARY KEY,
					cancelled_at TEXT NOT NULL
				)
			`;
			yield* sql`CREATE INDEX call_cancellations_by_time ON call_cancellations (cancelled_at)`;
			// Which named call an entry was handed to, so the call's cancel can take it back.
			yield* sql`ALTER TABLE entries ADD COLUMN delivered_to TEXT`;
			yield* sql`
				CREATE INDEX entries_by_delivered_to ON entries (delivered_to)
				WHERE delivered_to IS NOT NULL
			`;
		}),
	}),
});
