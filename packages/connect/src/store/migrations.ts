import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/**
 * The store's schema, by migration, applied in order. Never edit one that has shipped, and number each
 * next after the last, with no gap. Times are in milliseconds since the epoch.
 */
export const MIGRATIONS = {
	"0001_connect": Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// Whose store it is, written at the first registration, until when their account is refused once it was
		// deleted, and whether we stopped it. That is kept here, as erasing empties every other table (`erase`).
		yield* sql`
			CREATE TABLE person (
				one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, erased_until INTEGER,
				stopped INTEGER NOT NULL DEFAULT 0, stopped_said_at INTEGER
			)
		`;
		// Each device, and what kind its keys are, which may be one that newer code took. One that is leaving has
		// been removed, and is listed until every Mac has answered.
		yield* sql`
			CREATE TABLE devices (
				id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, alg TEXT NOT NULL,
				registered_at INTEGER NOT NULL, leaving INTEGER NOT NULL DEFAULT 0, sign_in TEXT NOT NULL
			)
		`;
		// Each device's keys, by their own ids, so no key is ever held twice.
		yield* sql`
			CREATE TABLE keys (
				id TEXT PRIMARY KEY, device TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
				UNIQUE (device, role)
			)
		`;
		// Each sign-in that was ended, and until when what comes by it is refused. It may be all there is, in
		// the store of a person who never registered a device.
		yield* sql`CREATE TABLE ended_sign_ins (sign_in TEXT PRIMARY KEY, until INTEGER NOT NULL)`;
		// When each sign-in last registered each Mac in the last day, to limit how many.
		yield* sql`
			CREATE TABLE macs_new (
				sign_in TEXT NOT NULL, mac TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (sign_in, mac)
			)
		`;
		// What each Mac last said of itself, when it was last heard from, the `seen` it last gave, and how many
		// answers it owes for the removals it was sent on the connection it has. Then when it last answered one,
		// whether its tunnel changed since it last asked how that is, since when it was told so on that
		// connection, and whether it was cut off since for saying nothing.
		yield* sql`
			CREATE TABLE macs (
				device TEXT PRIMARY KEY, way TEXT, address TEXT, version TEXT, doing TEXT,
				said_at INTEGER, heard_at INTEGER, seen_number INTEGER, seen_print TEXT, seen_sig TEXT,
				owed INTEGER NOT NULL DEFAULT 0, answered_at INTEGER,
				tunnel_news INTEGER NOT NULL DEFAULT 0, told_at INTEGER, silent INTEGER NOT NULL DEFAULT 0
			)
		`;
		// Each removal of a device for one Mac, the number that whoever asked for it drew, how
		// often it was sent again on the Mac's connection, when it was last sent on it and after how many others,
		// where an answer is owed, and what the Mac answered.
		yield* sql`
			CREATE TABLE orders (
				id TEXT PRIMARY KEY, mac TEXT NOT NULL, ask TEXT NOT NULL, device TEXT NOT NULL, asked_at INTEGER NOT NULL,
				again INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, place INTEGER, answered_at INTEGER,
				shut_out TEXT, seen_number INTEGER, seen_print TEXT, seen_sig TEXT, signature TEXT
			)
		`;
		yield* sql`
			CREATE INDEX orders_waiting ON orders (mac) WHERE answered_at IS NULL
		`;
		// Each number a removal was lately asked for with, the device, the Mac if one was named, and whether
		// the person had that device then: the first answer stays the answer, also where it made no order.
		yield* sql`
			CREATE TABLE asks (
				ask TEXT PRIMARY KEY, device TEXT NOT NULL, mac TEXT, was_registered INTEGER NOT NULL, until INTEGER NOT NULL
			)
		`;
		// The machine key of each Mac with an answer above, and its kind. It stays while the answer does, though
		// the Mac was removed, as nobody could check the answer without it.
		yield* sql`
			CREATE TABLE signers (mac TEXT PRIMARY KEY, alg TEXT NOT NULL, machine TEXT NOT NULL)
		`;
		// Each pairing window that is open, the holder's seat as its SHA-256, and the sign-ins that opened it
		// and that took each place in it, if it is taken.
		yield* sql`
			CREATE TABLE windows (
				id TEXT PRIMARY KEY, holder TEXT NOT NULL, seat TEXT NOT NULL, closes_at INTEGER NOT NULL,
				opened_by TEXT NOT NULL, held_by TEXT, joined_by TEXT, waiting TEXT
			)
		`;
		// What is wanted of each tunnel of ours, how far that has come, and never its key. One is wanted
		// gone until it is, and then its row goes too.
		yield* sql`
			CREATE TABLE tunnels (
				name TEXT PRIMARY KEY, mac TEXT NOT NULL, part TEXT NOT NULL, wanted TEXT NOT NULL,
				turn INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, address TEXT, due_at INTEGER,
				tries INTEGER NOT NULL DEFAULT 0, failing_since INTEGER, logged INTEGER NOT NULL DEFAULT 0,
				used_at INTEGER NOT NULL
			)
		`;
		// Each name made in the last hour, to limit how many are.
		yield* sql`CREATE TABLE tunnel_names (name TEXT PRIMARY KEY, made_at INTEGER NOT NULL)`;
		// Each try to change a Mac's tunnel key in the last hour, and whether it did, to limit both.
		yield* sql`
			CREATE TABLE key_changes (
				mac TEXT NOT NULL, at INTEGER NOT NULL, changed INTEGER NOT NULL DEFAULT 0
			)
		`;
		// Each thing on a Mac that waits for the person, by the Mac's own id for it, and how far telling
		// their phone has come: telling it, told, or telling it that it was settled.
		yield* sql`
			CREATE TABLE waiting (
				mac TEXT NOT NULL, id TEXT NOT NULL, stage TEXT NOT NULL, begun INTEGER NOT NULL DEFAULT 0,
				turn INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
				until INTEGER NOT NULL, PRIMARY KEY (mac, id)
			)
		`;
		// Each time in the last hour that a Mac had something new waiting, to limit how many are.
		yield* sql`CREATE TABLE waiting_new (mac TEXT NOT NULL, at INTEGER NOT NULL)`;
		// The number of each signed call lately taken, so none is taken twice.
		yield* sql`
			CREATE TABLE nonces (
				key TEXT NOT NULL, nonce TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (key, nonce)
			)
		`;
	}),
};
