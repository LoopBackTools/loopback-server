import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Effect } from "effect";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { CATCH_UP_CHUNK, CATCH_UP_CHUNKS_PER_ALARM } from "../../src/domain/limits.ts";
import { ADA, stubOf } from "../core/board.ts";
import { holdAlarms } from "../core/clock.ts";
import { core, freshSpace } from "../core/messages.ts";
import { boardOf, claimNow, query, r2In, runAlarm } from "../core/owed.ts";

/**
 * The catch-up on a large board 0.9.1 wrote (the design's T17, its large run): 100,000 entries and 64
 * names, written inside the object in a few statements as rows only their structure is read of, since
 * seals bind each entry's seq and the write path would take minutes. The bounds are counted in work,
 * never timed: entries per chunk, chunks per call and per alarm, rows read per chunk, and statements
 * per removal.
 */

/** A person who wrote a quarter of the board. */
const CAROL = { id: "carol", name: "Carol" };

/** What the board ran from a moment on, inside its object: each statement, and the rows it read. */
interface Ran {
	readonly sql: string;
	readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
}

/** Every statement the board runs from now on, with its cursor, read once the call it ran in is over. */
const watching = (board: BoardEnvelope) => {
	const ran: Array<Ran> = [];

	return Effect.as(
		Effect.promise(() =>
			runInDurableObject(stubOf(board), (_board, state) => {
				const sql = state.storage.sql;
				const exec = sql.exec.bind(sql);

				sql.exec = <T extends Record<string, SqlStorageValue>>(
					statement: string,
					...bindings: Array<unknown>
				) => {
					const cursor = exec<T>(statement, ...bindings);
					ran.push({ sql: statement, cursor });

					return cursor;
				};
			}),
		),
		ran,
	);
};

/** The rows the statements in `ran` read, from `from` on. */
const rowsRead = (ran: ReadonlyArray<Ran>, from = 0) =>
	ran.slice(from).reduce((sum, { cursor }) => sum + cursor.rowsRead, 0);

/** How many statements in `ran`, from `from` on, are the removal sweep's. */
const sweeps = (ran: ReadonlyArray<Ran>, from = 0) =>
	ran.slice(from).filter(({ sql }) => sql.includes("DELETE FROM owed WHERE EXISTS")).length;

/** The board's checkpoint: the seq its recipients are written through. */
const through = (board: BoardEnvelope) =>
	Effect.map(query(board, "SELECT seq FROM recipients_through"), (rows) =>
		Number(rows[0]?.["seq"] ?? 0),
	);

/**
 * `count` entries 0.9.1 wrote on `board`, from seq 1, structure only: every fourth a post addressed
 * to one of 64 names, starting a thread, and the three after it replies in that thread, each by one
 * of the names; a quarter of them Carol's agents'. And the 64 names, every read point at 0.
 */
const writtenBy091 = (board: BoardEnvelope, count: number) =>
	Effect.gen(function* () {
		const n = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;

		yield* query(
			board,
			`${n} INSERT INTO entries (seq, at, kind, thread, author, person, person_name, body, data, revision)
			SELECT i, 0, CASE WHEN i % 4 = 1 THEN 'post' ELSE 'reply' END, i - ((i - 1) % 4),
				'name-' || (i % 64), CASE WHEN i % 4 = 0 THEN 'carol' WHEN i % 2 = 0 THEN 'ada' ELSE 'bo' END,
				NULL, NULL, CASE WHEN i % 4 = 1 THEN '{"to":["name-' || ((i + 1) % 64) || '"]}' ELSE NULL END, 1
			FROM n`,
		);
		yield* query(
			board,
			`${n} INSERT INTO threads (id, title, started_by, person, last_seq)
			SELECT i, '', 'name-' || (i % 64), 'bo', i + 3 FROM n WHERE i % 4 = 1`,
		);
		yield* query(
			board,
			`${n} INSERT INTO thread_to (name, thread) SELECT 'name-' || ((i + 1) % 64), i FROM n WHERE i % 4 = 1`,
		);
		yield* query(
			board,
			"WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 63) INSERT INTO names (name, owner, epoch, cursor) SELECT 'name-' || i, 'ada', 1, 0 FROM n",
		);
		// Started again on what 0.9.1 left, as newer code first calling it starts it.
		yield* Effect.promise(() => evictDurableObject(stubOf(board)));
	});

/** A board 0.9.1 wrote, of `count` entries, in a workspace whose alarms only the test runs. */
const large = (count: number) =>
	Effect.gen(function* () {
		const space = freshSpace();
		holdAlarms(space);
		const board = boardOf(space, "b");
		// Carol takes a name first, so the workspace's directory knows she reached the board.
		yield* claimNow(r2In(space, CAROL), "b", "carol");
		yield* query(board, "DELETE FROM entries");
		yield* query(board, "DELETE FROM names");
		yield* query(board, "DELETE FROM recipients_through");
		yield* writtenBy091(board, count);

		return { space, board };
	});

/** Runs the board's alarm until its checkpoint reaches its head, and answers how many runs it took. */
const caughtUp = (board: BoardEnvelope) =>
	Effect.gen(function* () {
		for (let runs = 1; runs <= 100; runs++) {
			yield* runAlarm(board);

			const head = Number(
				(yield* query(board, "SELECT MAX(seq) AS head FROM entries"))[0]?.["head"],
			);

			if ((yield* through(board)) === head) {
				return runs;
			}
		}

		return yield* Effect.die(new Error("The catch-up didn't finish in 100 runs of the alarm."));
	});

describe("a board 0.9.1 wrote of 100,000 entries", () => {
	it.live(
		"catches up a chunk a call and ten an alarm, reading rows in proportion to the chunk, and removes a quarter of it in one statement per table",
		() =>
			Effect.gen(function* () {
				// The same layout at 2,000 entries, for the rows a chunk reads at a size that can't matter.
				const small = yield* large(2000);
				const smallRan = yield* watching(small.board);
				yield* claimNow(r2In(small.space, ADA), "b", "caller");
				const smallPerChunk = rowsRead(smallRan);

				const { space, board } = yield* large(100_000);

				// The board's start projects nothing, and marks the sweep due, older code's entries above it.
				expect(yield* query(board, "SELECT COUNT(*) AS n FROM recipients")).toEqual([{ n: 0 }]);
				expect(yield* query(board, "SELECT sweep_due FROM recipients_through")).toEqual([
					{ sweep_due: 1 },
				]);

				// A call runs one chunk, the sweep first, once.
				const ran = yield* watching(board);
				yield* claimNow(r2In(space, ADA), "b", "caller");
				expect(yield* through(board)).toBe(CATCH_UP_CHUNK);
				expect(sweeps(ran)).toBe(1);
				const perChunk = rowsRead(ran);

				// An alarm runs ten, and no sweep.
				const before = ran.length;
				yield* runAlarm(board);
				expect(yield* through(board)).toBe(CATCH_UP_CHUNK * (1 + CATCH_UP_CHUNKS_PER_ALARM));
				expect(sweeps(ran, before)).toBe(0);
				const perAlarmChunk = rowsRead(ran, before) / CATCH_UP_CHUNKS_PER_ALARM;

				// Rows read in proportion to the chunk: as many on this board as on one fifty times smaller.
				expect(perChunk).toBeLessThan(smallPerChunk * 1.5);
				expect(perAlarmChunk).toBeLessThan(smallPerChunk * 1.5);
				expect(perAlarmChunk).toBeLessThan(CATCH_UP_CHUNK * 20);

				// Started again part way, the board runs the sweep again in its next chunk, which changes
				// nothing, as no entry is removed.
				yield* Effect.promise(() => evictDurableObject(stubOf(board)));
				const again = yield* watching(board);
				yield* runAlarm(board);
				expect(sweeps(again)).toBe(1);
				expect(
					again
						.filter(({ sql }) => sql.includes("DELETE FROM owed WHERE EXISTS"))
						.map(({ cursor }) => cursor.rowsWritten),
				).toEqual([0]);

				// The catch-up finishes.
				const runs = yield* caughtUp(board);
				expect(runs).toBeLessThanOrEqual(
					Math.ceil(100_000 / (CATCH_UP_CHUNK * CATCH_UP_CHUNKS_PER_ALARM)),
				);
				// Each post reached its addressee, never handed, every one owed.
				expect(
					yield* query(
						board,
						"SELECT COUNT(*) AS n FROM owed o JOIN entries e ON e.seq = o.seq WHERE e.kind = 'post'",
					),
				).toEqual([{ n: 25_000 }]);

				// Carol, who wrote a quarter of the board, is removed with one statement per table.
				const removing = yield* watching(board);
				yield* Effect.promise(() => core().removePerson(space, CAROL.id));

				for (const table of ["recipients", "owed", "receipt_rows"]) {
					expect(removing.filter(({ sql }) => sql.startsWith(`DELETE FROM ${table}`)).length).toBe(
						1,
					);
				}

				expect(yield* query(board, "SELECT COUNT(*) AS n FROM entries WHERE removed = 1")).toEqual([
					{ n: 25_000 },
				]);
			}),
	);
});
