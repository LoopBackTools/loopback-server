import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Effect, Predicate } from "effect";
import { vi } from "vitest";
import { EVENTS } from "../../src/log/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import fixture from "./fixtures/board-0.9.1.json" with { type: "json" };
import { BO, stubOf } from "./board.ts";
import { holdAlarms, holdWorkspace } from "./clock.ts";
import { boardIn, postVia, tokenVia } from "./messages.ts";
import { holdMigrations } from "./migrations.ts";
import { alarmOf, owedRows, query, r2In, runAlarm } from "./owed.ts";

/**
 * A board 0.9.1 wrote, moved onto this code (docs/messages.md, "Who a post reaches"): migration 0010
 * makes the tables, and the first catch-up is the backfill, which owes each name what reached it
 * above its 0.9.1 cursor, marked shown before, as 0.9.1 may have shown it. The histories are real
 * 0.9.1 rows, built through c3a56e7's own operations (fixtures/generate-board-0.9.1.ts) and frozen,
 * loaded into a board held at migration 0009, then started on every migration.
 */

/** The workspace the fixture was sealed in: seals bind it, so the test loads it under the same name. */
const SPACE = "fixture-091";

/** When the fixture's history was written: its boards' clock is held just after it, so its names stay live. */
const WRITTEN_AT = Date.UTC(2026, 11, 1, 12);

type Value = string | number | null | { readonly base64: string };

/** A fixture value as SQLite takes it: a blob from its base64. */
const valueOf = (value: Value): SqlStorageValue =>
	value !== null && !Predicate.isString(value) && !Predicate.isNumber(value)
		? Uint8Array.fromBase64(value.base64).buffer
		: value;

/**
 * The fixture's board `board`, loaded into its object at migration 0009, with `before` run on its
 * rows first, then started on every migration: the board, ready for its first call, its alarm left
 * for the test to run.
 */
const loaded = (board: "incident" | "nameless", before?: (sql: SqlStorage) => void) =>
	Effect.gen(function* () {
		const envelope = boardIn(SPACE, board);

		const tables: Readonly<Record<string, ReadonlyArray<Readonly<Record<string, Value>>>>> =
			fixture[board];

		holdWorkspace(SPACE, WRITTEN_AT + 1000);
		// Held in the past, the board's clock sets its alarm for a moment the runtime would fire at once:
		// the test runs it (`caughtUp`).
		holdAlarms(SPACE);
		holdMigrations(SPACE, "0009_entry_revisions");
		yield* Effect.promise(() => stubOf(envelope).erase());

		yield* Effect.promise(() =>
			runInDurableObject(stubOf(envelope), (_board, state) => {
				const sql = state.storage.sql;

				for (const [table, rows] of Object.entries(tables)) {
					if (table === "effect_sql_migrations") {
						continue;
					}

					for (const row of rows) {
						const columns = Object.keys(row);
						sql.exec(
							`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
							...columns.map((column) => valueOf(row[column] ?? null)),
						);
					}
				}

				before?.(sql);
			}),
		);

		holdMigrations(SPACE, undefined);
		yield* Effect.promise(() => evictDurableObject(stubOf(envelope)));

		return envelope;
	});

/** The seqs owed to `name`, each with how it was handed, oldest first. */
const owed = (board: BoardEnvelope, name: string) =>
	Effect.map(owedRows(board, name), (rows) =>
		rows.map((row) => [row["seq"], row["reason"], row["handed_epoch"]] as const),
	);

/** Catches the board up: its alarm runs the catch-up, armed as the board started behind. */
const caughtUp = (board: BoardEnvelope) =>
	Effect.gen(function* () {
		yield* runAlarm(board);

		const through = (yield* query(board, "SELECT seq FROM recipients_through"))[0]?.["seq"];
		const head = (yield* query(board, "SELECT MAX(seq) AS head FROM entries"))[0]?.["head"];

		return through !== undefined && through === head;
	});

describe("a board 0.9.1 wrote", () => {
	it.live("runs the catch-up only when the test runs the alarm its start armed", () =>
		Effect.gen(function* () {
			const board = yield* loaded("incident");

			// Started, it arms its alarm for its clock's now, long past, which the runtime would fire at
			// once by itself.
			yield* query(board, "SELECT 1");
			yield* Effect.sleep(300);
			expect(yield* alarmOf(board)).not.toBeNull();
			expect(yield* query(board, "SELECT COUNT(*) AS n FROM recipients")).toEqual([{ n: 0 }]);
			expect(yield* caughtUp(board)).toBe(true);
		}),
	);

	it.live("owes each name what reached it above its cursor, marked shown before", () =>
		Effect.gen(function* () {
			const board = yield* loaded("incident");

			// The board's start projects nothing.
			expect(yield* query(board, "SELECT COUNT(*) AS n FROM recipients")).toEqual([{ n: 0 }]);
			expect(yield* caughtUp(board)).toBe(true);

			// The incident: 13 reached implementer above its cursor, 12.
			const implementer = yield* owed(board, "implementer");
			expect(implementer[0]).toEqual([13, "started", 0]);
			expect(implementer.every(([, , epoch]) => epoch === 0)).toBe(true);

			// A name at the head owes nothing; one never claimed is owed from the start; a released name
			// keeps what it is owed.
			expect(yield* owed(board, "caught")).toEqual([]);
			expect((yield* owed(board, "nobody")).length).toBe(1);
			expect((yield* owed(board, "leaver")).length).toBe(1);

			// A stuck cursor, and a name that only waited with a label: everything above the cursor.
			expect((yield* owed(board, "stuck")).length).toBe(26);
			expect((yield* owed(board, "labelled")).length).toBe(26);

			// A reply written while a thread was held reached its holder; taking part is rebuilt.
			expect((yield* owed(board, "holder")).map(([, reason]) => reason)).toEqual(["holds"]);
			expect((yield* owed(board, "alchemy")).map(([, reason]) => reason)).toContain("took_part");

			// A removed entry owes nothing.
			const removed = yield* query(board, "SELECT seq FROM entries WHERE removed = 1");
			const owedSeqs = (yield* query(board, "SELECT seq FROM owed")).map((row) => row["seq"]);
			expect(owedSeqs).not.toContain(removed[0]?.["seq"]);
		}),
	);

	it.live("with no names owes nothing", () =>
		Effect.gen(function* () {
			const board = yield* loaded("nameless");
			expect(yield* caughtUp(board)).toBe(true);
			expect(yield* query(board, "SELECT * FROM owed")).toEqual([]);
		}),
	);

	it.live("passes over a row it can't decode, logged once by its seq and kind", () =>
		Effect.gen(function* () {
			const spies = (["log", "info", "warn", "error"] as const).map((level) =>
				vi.spyOn(console, level),
			);

			const board = yield* loaded("incident", (sql) => {
				sql.exec("UPDATE entries SET data = 'not json' WHERE seq = 16");
			});

			expect(yield* caughtUp(board)).toBe(true);

			const lines = spies
				.flatMap((spy) => spy.mock.calls.map((args) => JSON.stringify(args)))
				.join("\n");

			spies.forEach((spy) => spy.mockRestore());
			expect(lines).toContain(EVENTS.projectionSkipped);
			expect(lines).not.toContain("To both");
			expect((yield* query(board, "SELECT seq FROM recipients WHERE seq = 16")).length).toBe(0);
		}),
	);

	it.live(
		"answers a call the prefix it has while a chunk fails, and completes it on the next run",
		() =>
			Effect.gen(function* () {
				const board = yield* loaded("incident");
				yield* query(
					board,
					"CREATE TRIGGER fails BEFORE INSERT ON owed WHEN NEW.seq = 13 BEGIN SELECT RAISE(ABORT, 'a chunk fails'); END",
				);

				const bo = r2In(SPACE, BO);
				const token = yield* tokenVia(bo, "incident", "late");
				expect(yield* query(board, "SELECT COUNT(*) AS n FROM recipients")).toEqual([{ n: 0 }]);
				const posted = yield* postVia(bo, { as: token, text: "hi" });
				expect(posted.behind).toBe(true);

				yield* query(board, "DROP TRIGGER fails");
				expect(yield* caughtUp(board)).toBe(true);
				expect((yield* owed(board, "implementer"))[0]).toEqual([13, "started", 0]);
			}),
	);

	it.live("writes one row of each kind for each of ten lapsed participants and the starter", () =>
		Effect.gen(function* () {
			const board = yield* loaded("nameless");
			expect(yield* caughtUp(board)).toBe(true);
			const bo = r2In(SPACE, BO);
			const starter = yield* tokenVia(bo, "nameless", "starter");
			const x = yield* postVia(bo, { as: starter, text: "X" });

			for (let index = 0; index < 10; index++) {
				const name = yield* tokenVia(bo, "nameless", `part-${index}`);
				yield* postVia(bo, { as: name, thread: x.thread, text: `part ${index}` });
			}

			const replier = yield* tokenVia(bo, "nameless", "replier");
			const reply = yield* postVia(bo, { as: replier, thread: x.thread, text: "to all" });
			expect(
				yield* query(board, "SELECT COUNT(*) AS n FROM recipients WHERE seq = ?", reply.seq),
			).toEqual([{ n: 11 }]);
			expect(
				yield* query(board, "SELECT COUNT(*) AS n FROM owed WHERE seq = ?", reply.seq),
			).toEqual([{ n: 11 }]);
		}),
	);
});
