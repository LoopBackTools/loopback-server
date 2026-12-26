import { SqliteMigrator } from "@effect/sql-sqlite-do";
import { Effect, Layer } from "effect";
import { SqlClient, Migrator } from "effect/sql";

/**
 * How long after what was written of it (`last_waited_at`) an agent may have been on an ask, by code
 * before `0024_awaiting_agent`, in seconds: a wait was written at most every ten minutes, and a
 * task's following outlasted its last poll by up to its longest interval (30 s), its slack (10 s) and
 * the minute its stored end ran ahead. Fixed as that code had it, since the migration has shipped.
 */
const UNWRITTEN_SECONDS = 700;

/**
 * Gives every review kept without content a note saying so. A space still on older code, reached
 * during a deploy by a Worker that knew a kind of ask the space didn't, kept that ask as a review
 * with no content: a record the contract refuses, which no inbox could show and no reply could
 * return. See docs/versioned-messages.md.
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

/**
 * Puts every ask already stored in the inbox's order: `state` is 0 while it is open and 1 once
 * closed, and `sort_at` is, in ms since the epoch, when it was created while open and when it was
 * closed once closed.
 */
export const BACKFILL_INBOX_ORDER = `
	UPDATE asks
	SET state = CASE WHEN status = 'closed' THEN 1 ELSE 0 END,
		sort_at = CAST(ROUND((julianday(CASE WHEN status = 'closed' THEN COALESCE(closed_at, updated_at) ELSE created_at END) - 2440587.5) * 86400000) AS INTEGER)
`;

/**
 * A store's schema, by migration, applied in order when its object starts, by both kinds of store:
 * each leaves empty the tables only the other uses. Never edit one that has shipped, and number each
 * next after the last, with no gap: Effect's migrator skips any at or below the newest it recorded.
 */
export const MIGRATIONS = {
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
	"0009_inbox_order": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each list of the inbox pages by position, `(sort_at, id)` within a state, from this one
		// index: it serves the open list, the closed list and every page after the first.
		yield* sql`ALTER TABLE asks ADD COLUMN state INTEGER NOT NULL DEFAULT 0`;
		yield* sql`ALTER TABLE asks ADD COLUMN sort_at INTEGER NOT NULL DEFAULT 0`;
		yield* sql.unsafe(BACKFILL_INBOX_ORDER);
		yield* sql`DROP INDEX asks_by_status`;
		yield* sql`DROP INDEX asks_by_closed_at`;
		yield* sql`CREATE INDEX asks_inbox ON asks (state, sort_at, id)`;
	}),
	"0010_partial_indexes": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// What the follow alarm looks for is a few asks among many, so its index holds only those: an
		// ask that nothing follows writes no entry to it.
		yield* sql`
			CREATE INDEX asks_following ON asks (followed_until) WHERE followed_until IS NOT NULL
		`;
	}),
	"0011_person_stores": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Who an ask is shared with beyond its owner, as JSON: none on an ask from before audiences,
		// which only the workspace's store holds.
		yield* sql`ALTER TABLE asks ADD COLUMN audience TEXT`;
		// Whose store a person's store is, recorded on its first call: one row.
		yield* sql`CREATE TABLE identity (space TEXT NOT NULL, person TEXT NOT NULL)`;
		// The workspace's store's registry of its people's stores, so erasing it erases theirs.
		yield* sql`CREATE TABLE people (person TEXT PRIMARY KEY) WITHOUT ROWID`;
		// When the workspace's erasure began: while it is recorded, the registry takes no one new.
		yield* sql`CREATE TABLE erasure (began_at TEXT NOT NULL)`;
	}),
	"0012_versions": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Which version of what an ask shows it is at, counting from 1. A reply names the version it
		// answers. Every ask from before versions is at its first, as is anything code from before
		// them writes after a rollback.
		yield* sql`ALTER TABLE asks ADD COLUMN version INTEGER NOT NULL DEFAULT 1`;
		// What the agent can't carry on with until the person answers, when it said.
		yield* sql`ALTER TABLE asks ADD COLUMN blocking TEXT`;
	}),
	// Closed the asks of a kind stored before revision 4 that it has no more. Revision 4 is the
	// first revision, so there are none: kept, empty, so the migrations after it keep their
	// numbers.
	"0013_close_asks_read_as_closed": Effect.void,
	"0014_marks": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Each person's own snooze and archive of an ask, so one person's never hides a shared ask
		// from another. A row with neither is deleted. Safe to run again, as it is when the
		// migrations from 0013 on are run anew.
		yield* sql`
			CREATE TABLE IF NOT EXISTS marks (
				person TEXT,
				ask_id TEXT,
				snoozed_until TEXT,
				archived_at TEXT,
				PRIMARY KEY (person, ask_id)
			) WITHOUT ROWID
		`;
		// Every inbox hears a change to an ask with its own person's marks on it.
		yield* sql`CREATE INDEX IF NOT EXISTS marks_by_ask ON marks (ask_id)`;
	}),
	"0015_ask_text": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Search: one row per ask, keyed by its rowid, holding the words of what it shows and of
		// its thread. Contentless, so no text is kept twice, and able to delete, so a row is replaced
		// in place when the ask changes or closes. Every ask kept before it is indexed, as this code
		// reads it, once the schema is whole (`backfills`): this owes it. Only a person's store keeps
		// the index; the workspace's, which nothing searches, leaves the table empty and the backfill
		// owed. Safe to run again, as it is when the migrations from 0013 on are run anew: each row is
		// written over the one it had.
		yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS ask_text USING fts5(text, content='', contentless_delete=1, tokenize='porter unicode61')`;
		// A search without words lists asks by when each last changed, which for a closed ask is
		// when it closed: read newest first from this index, a page costs about a page of rows.
		yield* sql`CREATE INDEX IF NOT EXISTS asks_by_changed ON asks (COALESCE(closed_at, updated_at))`;
		yield* sql`CREATE TABLE IF NOT EXISTS owed_backfills (name TEXT PRIMARY KEY)`;
		yield* sql`INSERT OR IGNORE INTO owed_backfills (name) VALUES ('ask_text')`;
	}),
	"0016_hooks": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// Which of the Loopback plugin's hooks opened an ask, if one did: `plan` for plan mode's
		// review, `permission` for a permission prompt. Every ask kept before has none. Safe to run
		// again, as it is when the migrations from 0013 on are run anew: the column is added once.
		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('asks') WHERE name = 'hook'
		`;

		if (held.length === 0) {
			yield* sql`ALTER TABLE asks ADD COLUMN hook TEXT`;
		}

		// The open asks a hook opened, by when an agent last waited on them, which the space's alarm
		// reads to close each nothing has waited on for an hour. Holds those alone.
		yield* sql`
			CREATE INDEX IF NOT EXISTS asks_open_hooks ON asks (last_waited_at)
			WHERE hook IS NOT NULL AND status != 'closed'
		`;
		// What a migration owes and leaves to the code as it is (`backfills`), read at every start. A
		// space that ran search's migration before it owed its backfill, and indexed its asks itself,
		// has none, and owes nothing.
		yield* sql`CREATE TABLE IF NOT EXISTS owed_backfills (name TEXT PRIMARY KEY)`;
	}),
	"0017_ask_uploads": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Which asks show each upload, so a file is read only by someone who may see one of them.
		// Keyed by the upload, which a read of the file looks it up by. Nothing is backfilled: an
		// ask opened before is in the workspace's store, whose uploads are everyone's, or in a
		// person's store no deployment has run yet. Safe to run again.
		yield* sql`
			CREATE TABLE IF NOT EXISTS ask_uploads (
				upload_id TEXT NOT NULL,
				ask_id TEXT NOT NULL,
				PRIMARY KEY (upload_id, ask_id)
			) WITHOUT ROWID
		`;
	}),
	"0018_groups": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The workspace's groups, and who is in each: only the workspace's store keeps them. Keyed by
		// the person, whose groups their workspace socket holds as it opens; by the group, whose
		// members it lists and removes. Safe to run again.
		yield* sql`CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL)`;
		yield* sql`
			CREATE TABLE IF NOT EXISTS group_members (
				user_id TEXT NOT NULL,
				group_id TEXT NOT NULL,
				PRIMARY KEY (user_id, group_id)
			) WITHOUT ROWID
		`;
		yield* sql`
			CREATE INDEX IF NOT EXISTS group_members_by_group ON group_members (group_id, user_id)
		`;
	}),
	"0019_shared": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The workspace's store's pointers to the asks its people share: one for each principal an
		// ask is shared with, its owner's own aside, at the ask's place in its list (`state` 0 while
		// open, at when it opened; 1 once closed, at when it closed), named by its owner and id, as
		// ids are unique only within a store. A page scans one principal's newest first. Safe to run
		// again, as are the two tables after it.
		yield* sql`
			CREATE TABLE IF NOT EXISTS shared (
				principal TEXT NOT NULL,
				state INTEGER NOT NULL,
				at INTEGER NOT NULL,
				ask_id TEXT NOT NULL,
				owner TEXT NOT NULL,
				can_decide INTEGER NOT NULL,
				PRIMARY KEY (principal, state, at, ask_id, owner)
			) WITHOUT ROWID
		`;
		// A person's store's queue of the asks whose change it must relay to the workspace's store:
		// one row each, its version raised by every change, with the principals it was dropped from.
		yield* sql`
			CREATE TABLE IF NOT EXISTS relay (
				ask_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				dropped TEXT NOT NULL DEFAULT '[]'
			) WITHOUT ROWID
		`;
		// Each person's own snooze and archive of an ask shared with them, kept in the workspace's
		// store beside the pointers its pages scan, so leaving out what they archived costs a probe
		// of this, never a call to the ask's owner. Their marks on their own asks stay in their
		// store.
		yield* sql`
			CREATE TABLE IF NOT EXISTS shared_marks (
				person TEXT NOT NULL,
				owner TEXT NOT NULL,
				ask_id TEXT NOT NULL,
				snoozed_until TEXT,
				archived_at TEXT,
				PRIMARY KEY (person, owner, ask_id)
			) WITHOUT ROWID
		`;
		// Every sharee's marks on one ask, which its frames carry.
		yield* sql`
			CREATE INDEX IF NOT EXISTS shared_marks_by_ask ON shared_marks (owner, ask_id)
		`;
	}),
	"0020_outbox": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// A person's store's outbox to its host's ask-events port: one row for each change to an
		// ask, as JSON, numbered in the order the changes were made (`seq`), written in the change's
		// own transaction and deleted once the port has taken it, but for the last one taken, which
		// stays as the outbox's first row: SQLite numbers a new row one past the highest, so while
		// that row stays, no number is used twice. Until the port first takes any, a row with no
		// change, numbered 0, holds that place, written here once, while the outbox is empty. Only
		// a store whose host gives the port writes to it. Safe to run again.
		yield* sql`
			CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY, change TEXT)
		`;
		yield* sql`
			INSERT INTO outbox (seq, change) SELECT 0, NULL WHERE NOT EXISTS (SELECT 1 FROM outbox)
		`;
	}),
	"0021_removals": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The people whose removal from the workspace has begun and isn't done: only the workspace's
		// store keeps them. While one is here, the registry takes them back no more, no one reaches
		// their store, and nothing is shared from them or marked by them. Safe to run again.
		yield* sql`
			CREATE TABLE IF NOT EXISTS removals (
				person TEXT PRIMARY KEY,
				began_at TEXT NOT NULL
			) WITHOUT ROWID
		`;
	}),
	"0022_voided_replies": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// When the end of its agent's turn voided a reply no call had taken, on a permission prompt
		// it closed: the reply was never delivered, and now never will be, so no call rejoins the
		// prompt for it. Every entry kept before has none. Nothing indexes it, so it costs a write
		// only where a reply is voided. Safe to run again: the column is added once.
		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('entries') WHERE name = 'voided_at'
		`;

		if (held.length === 0) {
			yield* sql`ALTER TABLE entries ADD COLUMN voided_at TEXT`;
		}
	}),
	"0023_hook_request": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The tool call a permission prompt is about, as the hook passed it on, as JSON
		// (`PermissionRequest`), which the inbox draws. Every other ask, and every permission prompt
		// opened before, has none. Safe to run again: the column is added once.
		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('asks') WHERE name = 'hook_request'
		`;

		if (held.length === 0) {
			yield* sql`ALTER TABLE asks ADD COLUMN hook_request TEXT`;
		}
	}),
	"0024_awaiting_agent": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'asks_awaiting_agent'
		`;

		// An ask on its agent's move closes an hour after its agent was last there, which this code
		// writes down as the agent leaves. Code before wrote it as late as `UNWRITTEN_SECONDS`
		// behind, or not at all as the agent took the person's reply (`delivered_at`): so before the
		// index is made, once, each such ask already kept counts its agent as there that much later,
		// and no close comes sooner than an hour after its agent was. Safe to run again: it runs
		// only while the index isn't there.
		if (held.length === 0) {
			yield* sql`
				UPDATE asks
				SET last_waited_at = MAX(
					strftime(
						'%Y-%m-%dT%H:%M:%fZ',
						COALESCE(last_waited_at, updated_at),
						${`+${UNWRITTEN_SECONDS} seconds`}
					),
					COALESCE(
						(
							SELECT MAX(delivered_at) FROM entries
							WHERE entries.ask_id = asks.id AND entries.author = 'human'
						),
						''
					)
				)
				WHERE hook IS NULL AND status = 'awaiting_agent'
			`;
		}

		// The asks on their agent's move that no hook opened, by when each last changed, which the
		// space's alarm reads to close each whose agent has gone (`goneJob`). Holds those alone.
		yield* sql`
			CREATE INDEX IF NOT EXISTS asks_awaiting_agent ON asks (updated_at)
			WHERE hook IS NULL AND status = 'awaiting_agent'
		`;
	}),
	"0025_pauses": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The pauses a person's store has been in, and the revision of the last word it took
		// (`PauseStore`): only theirs holds any. Safe to run again.
		yield* sql`
			CREATE TABLE IF NOT EXISTS pauses (
				since INTEGER PRIMARY KEY,
				until INTEGER NOT NULL,
				status INTEGER NOT NULL,
				code TEXT NOT NULL,
				message TEXT NOT NULL
			)
		`;
		yield* sql`
			CREATE TABLE IF NOT EXISTS pause_revision (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				revision INTEGER NOT NULL
			)
		`;
		// The last word on each of the workspace's people (`PauseWords`): only its own store holds
		// any. One that carries on has no pause. `heard` is the end its inboxes were last told of, 0
		// for none.
		yield* sql`
			CREATE TABLE IF NOT EXISTS pause_words (
				person TEXT PRIMARY KEY,
				revision INTEGER NOT NULL,
				until INTEGER,
				status INTEGER,
				code TEXT,
				message TEXT,
				heard INTEGER NOT NULL DEFAULT 0
			) WITHOUT ROWID
		`;
	}),
	"0026_left_at": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// Since when no agent has been seen waiting on an ask (`AskStore.touchAbandoned`, `touchBack`).
		// Whether an agent waits is read from the wait sockets open on an ask, which a restart drops,
		// so a store started since reads one as still waiting on an ask on the person's move one was
		// seen waiting on, this clear, and waited on in the last ten minutes (`followed`). Code before
		// this neither reads nor writes it: the asks it kept are marked as a store starts (`owed`).
		// Safe to run again: the column is added once.
		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('asks') WHERE name = 'left_at'
		`;

		if (held.length === 0) {
			yield* sql`ALTER TABLE asks ADD COLUMN left_at TEXT`;
		}
	}),
	"0027_session_projects": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// The project each session's hook asks are named by, as the plugin's mod gave it, and when, in
		// ms since the epoch (`SessionProjects`): only a person's store holds any. Keyed by the agent's
		// actor and the session, so one agent's never names another's asks. Safe to run again.
		yield* sql`
			CREATE TABLE IF NOT EXISTS session_projects (
				actor TEXT NOT NULL,
				session TEXT NOT NULL,
				project TEXT NOT NULL,
				at INTEGER NOT NULL,
				PRIMARY KEY (actor, session)
			) WITHOUT ROWID
		`;
		// The projects by when each was given, which every new one reads to drop those given more than
		// 30 days before it, so no alarm is needed for them.
		yield* sql`CREATE INDEX IF NOT EXISTS session_projects_by_time ON session_projects (at)`;
	}),
	"0028_departures": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// How many times each person's removal from the workspace has counted as their leaving it
		// (`epoch`), and whether they have stayed away since, no share naming them (`away`, 1 until one
		// does): only the workspace's store keeps them, and only its erasure deletes one. Someone with
		// no row has never left. Safe to run again, as is the column after it.
		yield* sql`
			CREATE TABLE IF NOT EXISTS departures (
				person TEXT PRIMARY KEY,
				epoch INTEGER NOT NULL,
				away INTEGER NOT NULL
			) WITHOUT ROWID
		`;

		// The count each person an ask's audience names had as it was shared with them, as JSON by
		// their id (`audienceEpochs`): none on an ask shared with no one by name, or shared before
		// shares were stamped.
		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('asks') WHERE name = 'audience_epochs'
		`;

		if (held.length === 0) {
			yield* sql`ALTER TABLE asks ADD COLUMN audience_epochs TEXT`;
		}
	}),
	"0029_rooms": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// Whether the thread's room is live (`Rooms`): 1 from when its first socket was admitted, a
		// facet of the store's named by the thread, until the thread closed and the room was finished
		// and deleted; 2 while it is live and owed a close of every socket but the owner's, as a call to
		// close someone's failed; and 3 while it is owed its finish, as finishing it or deleting it
		// failed as the thread closed. The store's alarm pays what is owed (`roomsJob`), and its
		// erasure finishes every room above 0. Only a person's store sets it. Code before this neither
		// reads nor writes it: rolled back, a room live or owed keeps the sockets it holds until each
		// closes, and its storage until the store is erased, whose `deleteAll` erases its facets.
		const asks = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('asks') WHERE name = 'room_live'
		`;

		if (asks.length === 0) {
			yield* sql`ALTER TABLE asks ADD COLUMN room_live INTEGER NOT NULL DEFAULT 0`;
		}

		// The threads whose rooms are owed something, which the store's alarm reads as it wakes and
		// pays (`roomsJob`): it holds those alone, so no other write to a thread writes it.
		yield* sql`CREATE INDEX IF NOT EXISTS asks_room_owed ON asks (room_live) WHERE room_live >= 2`;

		// What a pass is onto (`kind`): an inbox's event socket (`events`, every pass code before this
		// issued), or a thread's room (`room`), with the thread (`ask_id`) and who it admits there
		// (`admit`, as JSON: the name they go by, the groups and departures they were read with, and the
		// rate their presence is held to). Safe to run again: each column is added once.
		//
		// Rolled back, code before this reads none of these, so it spends a room's pass still unspent
		// as an inbox's: on the owner's store, which issued it, it opens that store's feed to whom the
		// pass names, read as them in no group. A feed only tells, and this one tells them only of that
		// store's threads shared with the workspace or with them by name, which the workspace's feed
		// tells them of already; the owner's own pass opens their own feed. A pass lasts a minute and
		// is issued only to someone who may see its thread then, so a rollback finds few. The one thing
		// it may tell that the workspace's feed wouldn't is a share by name made before they last left
		// the workspace that their removal didn't take out, as that code reads them at no departures.
		const tickets = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('event_tickets')
		`;

		const has = new Set(tickets.map(({ name }) => name));

		if (!has.has("kind")) {
			yield* sql`ALTER TABLE event_tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'events'`;
		}

		if (!has.has("ask_id")) {
			yield* sql`ALTER TABLE event_tickets ADD COLUMN ask_id TEXT`;
		}

		if (!has.has("admit")) {
			yield* sql`ALTER TABLE event_tickets ADD COLUMN admit TEXT`;
		}

		// The groups someone was in as their removal began, as JSON, kept with its mark, so a run of it
		// after one that stopped once they had left their groups still finds the threads whose rooms
		// they may be in by a group. None on a removal begun on code before this. Added once.
		const removals = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('removals') WHERE name = 'groups'
		`;

		if (removals.length === 0) {
			yield* sql`ALTER TABLE removals ADD COLUMN groups TEXT`;
		}

		// The leaves a group change owes the owners' stores of the threads still open shared with the
		// group (`RoomLeaves`): one row for each owner, its people and its threads as JSON, written in
		// the change's own transaction and kept until that owner's store has closed those people's
		// sockets in those threads' rooms (`leavesJob`). Only the workspace's store holds any. Safe to
		// run again. Rolled back, code before this reads none of it: a leave still owed is never
		// delivered, and the people it names keep their room sockets until each closes.
		yield* sql`
			CREATE TABLE IF NOT EXISTS room_leaves (
				id INTEGER PRIMARY KEY,
				owner TEXT NOT NULL,
				people TEXT NOT NULL,
				ask_ids TEXT NOT NULL
			)
		`;
	}),
	"0030_prompt_ids": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The plugin's id of the prompt a person's reply was handed to (`promptId`), until its agent's
		// turn ends: that prompt's next try may be handed it again. Safe to run again. Rolled back, code
		// before this neither reads nor writes it, and hands no reply twice.
		const entries = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('entries') WHERE name = 'prompt_id'
		`;

		if (entries.length === 0) {
			yield* sql`ALTER TABLE entries ADD COLUMN prompt_id TEXT`;
		}

		// The replies handed to a prompt, which a turn's end reads to forget them: it holds those alone,
		// so no other reply writes it.
		yield* sql`
			CREATE INDEX IF NOT EXISTS entries_prompted ON entries (ask_id) WHERE prompt_id IS NOT NULL
		`;
	}),
	"0031_prompt_ended": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// When the agent's turn ended for the permission prompt a plugin's prompt opened: a try of that
		// prompt after it opens nothing. Safe to run again. Rolled back, code before this neither reads
		// nor writes it, and opens a new ask for such a try, as before.
		const asks = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('asks') WHERE name = 'prompt_ended_at'
		`;

		if (asks.length === 0) {
			yield* sql`ALTER TABLE asks ADD COLUMN prompt_ended_at TEXT`;
		}
	}),
	"0032_elicitations": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The box a held permission call put in its client's own terminal (an MCP elicitation), by the id
		// the edge gave it: the ask it is for, the agent's person whose call it was, and, once the
		// terminal answered it, what it decided, for that call alone. Safe to run again. Rolled back, code
		// before this neither reads nor writes it, and puts no box in a terminal.
		yield* sql`
			CREATE TABLE IF NOT EXISTS elicitations (
				id TEXT PRIMARY KEY,
				ask_id TEXT NOT NULL,
				actor TEXT NOT NULL,
				decision TEXT,
				at INTEGER NOT NULL
			) WITHOUT ROWID
		`;
		yield* sql`CREATE INDEX IF NOT EXISTS elicitations_by_ask ON elicitations (ask_id)`;
	}),
	"0033_settings": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The person's own settings, each by name, 1 on and 0 off; one with no row is on. Safe to run
		// again. Rolled back, code before this neither reads nor writes it, and each setting is on.
		yield* sql`
			CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID
		`;
	}),
	"0034_attention": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The people whose Your turn the store's moves may have changed, owed to its host's attention
		// port (`attentionJob`): one row each until the port takes them, `n` rising with each hint made
		// while a batch naming them is out. `tries` is how often in a row the port couldn't take them,
		// and `next_at` when they are next handed over (ms since the epoch), so each waits out their own
		// back-off. No index on it: a store holds a row a person at most, and reading them all costs
		// less than another write for each. Both kinds of store hold them. Safe to run again. Rolled
		// back, code before this neither reads nor writes it, and the hints still owed are never handed
		// over, which the port's reader outlives: it reads the truth when it wants it.
		yield* sql`
			CREATE TABLE IF NOT EXISTS attention (
				person TEXT PRIMARY KEY,
				n INTEGER NOT NULL,
				tries INTEGER NOT NULL,
				next_at INTEGER NOT NULL
			) WITHOUT ROWID
		`;
	}),
	"0035_relay_turns": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// Whether a queued relay's changes may move anyone's Your turn (1), or only told that an agent
		// started or stopped following the ask (0), which no one's Your turn reads, so the workspace's
		// store hints no one for it. A row queued before this is taken as one that may. Rolled back,
		// code before this reads none of it: a row it queues takes the default, one that may, but one
		// this code queued as 0 stays 0 as that code merges a change into it, as its upsert leaves the
		// column be. So a status change merged during a rollback, into a row still unsent when it
		// ends, goes out as following only, and those it still reaches hear of it at the ask's next
		// change; those it newly reaches are hinted all the same (`applyShares`).
		const columns = yield* sql<{
			readonly name: string;
		}>`SELECT name FROM pragma_table_info('relay')`;

		if (!columns.some((column) => column.name === "turns")) {
			yield* sql`ALTER TABLE relay ADD COLUMN turns INTEGER NOT NULL DEFAULT 1`;
		}
	}),
	"0036_job_retries": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// How many times in a row each leave owed wasn't taken, and when it may next be tried (ms), so a
		// store that restarts or sleeps carries on its back-off. Safe to run again. Rolled back, code
		// before this neither reads nor writes them, and tries each leave at once.
		const columns = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('room_leaves')
		`;

		const has = new Set(columns.map(({ name }) => name));

		if (!has.has("attempts")) {
			yield* sql`ALTER TABLE room_leaves ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`;
		}

		if (!has.has("due_at")) {
			yield* sql`ALTER TABLE room_leaves ADD COLUMN due_at INTEGER NOT NULL DEFAULT 0`;
		}

		// How many runs in a row each of the store's other background jobs (the relay, the outbox and the
		// rooms) didn't finish, and for the relay how many batches in a row the workspace's store refused.
		// A row only while a streak runs. Code before this neither reads nor writes it.
		yield* sql`
			CREATE TABLE IF NOT EXISTS job_streaks (
				job TEXT PRIMARY KEY,
				failed INTEGER NOT NULL,
				refused INTEGER NOT NULL DEFAULT 0,
				due_at INTEGER NOT NULL DEFAULT 0
			)
		`;
	}),
	"0037_socket_ends": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// When the socket a pass opens ends (`SocketEnd`), in ms, or none for one that never does. A pass
		// kept without it reads 0, ended, so it opens nothing, and its client takes another. Safe to run
		// again. Rolled back, the code before neither reads nor writes it.
		const tickets = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('event_tickets') WHERE name = 'until'
		`;

		if (tickets.length === 0) {
			yield* sql`ALTER TABLE event_tickets ADD COLUMN until INTEGER DEFAULT 0`;
		}

		// When each thread's room has sockets to close, in ms: a row for each such moment, written as a
		// socket is admitted and deleted once the room has closed those that ended by then. The store's
		// alarm reads the soonest of them (`roomSocketsJob`). Only a person's store writes any. Safe to
		// run again. Rolled back, the code before neither reads nor writes it.
		yield* sql`
			CREATE TABLE IF NOT EXISTS room_ends (
				at INTEGER NOT NULL,
				ask_id TEXT NOT NULL,
				PRIMARY KEY (at, ask_id)
			) WITHOUT ROWID
		`;
	}),
	"0038_relay_versions": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The number of the last read a person's store's relay gave out (`RelayStore.readNumber`),
		// which every head it sends carries: one row, written as the first is given out. Only a
		// person's store writes it. Safe to run again. Rolled back, the code before neither reads nor
		// writes it, and rolled forward again, the reads carry on above it.
		yield* sql`
			CREATE TABLE IF NOT EXISTS relay_reads (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				last INTEGER NOT NULL
			)
		`;
		// The number of the latest read the workspace's store took a head of each shared ask from, by
		// its owner and id, as ids are unique only within a store (`SharedStore.versions`): a head read
		// before it moves nothing. Written with the pointers the head moves, and dropped with the
		// owner's as their removal begins. Only the workspace's store writes it. Safe to run again.
		// Rolled back, the code before neither reads nor writes it, and takes every head as it lands.
		yield* sql`
			CREATE TABLE IF NOT EXISTS shared_versions (
				owner TEXT NOT NULL,
				ask_id TEXT NOT NULL,
				version INTEGER NOT NULL,
				PRIMARY KEY (owner, ask_id)
			) WITHOUT ROWID
		`;
	}),
	"0039_removal_numbers": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		// The last number the workspace's store gave a removal whose host names none
		// (`PeopleStore.removalOf`): one row, written as the first is given. Safe to run again. Rolled
		// back, the code before neither reads nor writes it, and rolled forward again, the next is above
		// what that code counted in `departures` too.
		yield* sql`
			CREATE TABLE IF NOT EXISTS removal_numbers (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				last INTEGER NOT NULL
			)
		`;
		// `epoch` is the number of a person's last removal from here on, no more how many there were, and
		// `away` is read by the code before alone, which doesn't raise `epoch` where it is 1. At 0 for
		// everyone, as every row written from here on has it, that code raises it at each removal, so no
		// share made before one ever reaches them again. The column goes a release later.
		yield* sql`UPDATE departures SET away = 0 WHERE away <> 0`;

		// The number of its person's last removal as a person's store registered
		// (`IdentityStore.record`): null in the workspace's store, and in one that registered on code
		// before this, which asks for it once it runs.
		const held = yield* sql<{ readonly name: string }>`
			SELECT name FROM pragma_table_info('identity') WHERE name = 'removal'
		`;

		if (held.length === 0) {
			yield* sql`ALTER TABLE identity ADD COLUMN removal INTEGER`;
		}
	}),
};

/** The migrations as Effect's migrator runs them, those newer than the newest a store recorded. */
const schema = SqliteMigrator.layer({ loader: Migrator.fromRecord(MIGRATIONS) });

/**
 * What a store owes code before this, and what it makes good of what that code kept, as it starts,
 * once its schema is whole. Search writes nothing from this code on, and reads no index; code before
 * this searches `ask_text` and runs each backfill it owes as it starts, striking it off. So search's
 * backfill (`ask_text`) is owed again at each start of this code, and a store rolled back onto that
 * code is indexed whole however often it goes back and forth. Nothing is written while it is owed.
 * The table goes a release later.
 *
 * Owing it anew means code before this ran since, or never this code: its asks wrote no `left_at`.
 * Each on the person's move with none, and no task's following stored ahead (`followed_until`, which
 * code before this wrote), is marked so, as no agent is known to wait on it; a wait socket open on it
 * still counts. Not at a start that finds it owed, as after a restart, when a clear `left_at` is an
 * agent the restart's dropped socket held (`followed`).
 */
const owed = Layer.effectDiscard(
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;

		const owing = yield* sql<{ readonly name: string }>`
			INSERT OR IGNORE INTO owed_backfills (name) VALUES ('ask_text') RETURNING name
		`;

		if (owing.length > 0) {
			yield* sql`
				UPDATE asks SET left_at = COALESCE(last_waited_at, created_at)
				WHERE status = 'awaiting_human' AND left_at IS NULL
					AND (followed_until IS NULL OR followed_until <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
			`;
		}
	}),
);

/**
 * A store's schema, applied in order when its object starts, then what it owes code before this
 * (`owed`): both kinds of store run the whole of it.
 */
export const migrations = owed.pipe(Layer.provide(schema));
