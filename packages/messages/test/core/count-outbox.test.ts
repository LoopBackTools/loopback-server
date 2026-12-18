import { describe, expect, it } from "@effect/vitest";
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Effect } from "effect";
import { vi } from "vitest";
import {
	COUNT_BATCH,
	COUNT_RETRY_FIRST_MS,
	COUNT_RETRY_MOST_MS,
	retryAfter,
} from "../../src/core/board/count-job.ts";
import { COUNT_FLUSH_MS } from "../../src/core/board/count-outbox.ts";
import { ThreadCountsRefused } from "../../src/core/thread-counts.ts";
import { RateLimited } from "../../src/domain/errors.ts";
import { NAME_LEASE_MS, WRITES_PER_MINUTE } from "../../src/domain/limits.ts";
import { EVENTS } from "../../src/log/index.ts";
import { boardName } from "../../src/core/rpc.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { agent, claimThread, freshBoard, post, release, rowsOf, stubOf, writers } from "./board.ts";
import { holdWorkspace, hurrySleeps } from "./clock.ts";
import { countThreads } from "./counts.ts";
import { until } from "./messages.ts";
import { COUNTED } from "./worker.ts";
import { retryAfter as serverRetryAfter } from "../../../server/src/core/domain/batches.ts";
import { alarmOf, runAlarm } from "./owed.ts";

/**
 * The threads a board counts for its host (docs/messages.md, "Counting and pausing"): a new thread
 * writes one row in its post's own transaction, where the host gave the board a port, and nothing else
 * an agent does writes any.
 */

const DAY = 86_400_000;

/**
 * A board no test has touched, its workspace given a count port (`countThreads`), its clock held a day
 * ahead, so its alarm runs only when the test runs it; and the batches the port was handed.
 */
const countingBoard = (publish?: Parameters<typeof countThreads>[1]) => {
	const board = freshBoard();
	const start = Date.now() + DAY;

	holdWorkspace(board.space, start);

	return { board, start, batches: countThreads(board.space, publish) };
};

/** The port's refusal of every batch. */
const refuses = () => Effect.fail(new ThreadCountsRefused({ reason: "The host is away." }));

/** A port whose Worker doesn't have the call yet, as while a release rolls out. */
const throws = () => Effect.die(new TypeError("publishThreads is not a function"));

/** A port that never answers. */
const neverAnswers = () => Effect.never;

/** The streak of refusals the board keeps; none while none runs. */
const streakOf = (board: BoardEnvelope) =>
	Effect.map(rowsOf(board, "count_outbox_job"), (rows) => rows[0]);

const outboxOf = (board: BoardEnvelope) => rowsOf(board, "count_outbox");

describe("a board's count rows", () => {
	it.effect(
		"hands over twenty threads opened in a minute in two alarm runs, the alarm running whenever it is due",
		() =>
			Effect.gen(function* () {
				const { board, start, batches } = countingBoard();
				const tokenOf = yield* writers(board, 3);
				const runs: Array<number> = [];

				// A thread every 3 s for a minute; before each, the alarm runs if it is due by then.
				for (let index = 0; index <= 20; index++) {
					const now = start + index * 3000;
					const due = yield* alarmOf(board);

					if (due !== null && due <= now) {
						holdWorkspace(board.space, due);
						yield* runAlarm(board);
						runs.push(due - start);
					}

					holdWorkspace(board.space, now);

					if (index < 20) {
						yield* post(board, { as: tokenOf(index), text: `Thread ${index}` });
					}
				}

				expect(runs).toEqual([COUNT_FLUSH_MS, 2 * COUNT_FLUSH_MS]);
				expect(batches.flat()).toHaveLength(20);
				expect(yield* outboxOf(board)).toEqual([]);
			}),
	);

	it.effect("opening a thread writes one count row in the same transaction", () =>
		Effect.gen(function* () {
			const { board, start } = countingBoard();
			const token = yield* agent(board, "reviewer");

			yield* post(board, { as: token, text: "The plan", labels: { state: "open" } });

			expect(yield* outboxOf(board)).toEqual([
				{ seq: 1, id: expect.stringMatching(/^[0-9a-f-]{36}$/), person: "ada", at: start },
			]);
		}),
	);

	it.effect("a reply, a label change, a claim and a release write none", () =>
		Effect.gen(function* () {
			const { board } = countingBoard();
			const token = yield* agent(board, "reviewer");
			const { thread } = yield* post(board, { as: token, text: "The plan" });

			yield* post(board, { as: token, thread, text: "A reply" });
			yield* post(board, { as: token, thread, labels: { state: "done" } });
			yield* claimThread(board, token, thread);
			yield* release(board, { token, thread, text: "Done with it" });

			expect(yield* outboxOf(board)).toHaveLength(1);
		}),
	);

	it.effect("a board with no port writes none", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const token = yield* agent(board, "reviewer");

			yield* post(board, { as: token, text: "The plan" });

			expect(yield* outboxOf(board)).toEqual([]);
		}),
	);

	it.effect("a post refused by the rate limit writes none", () =>
		Effect.gen(function* () {
			const { board } = countingBoard();
			const token = yield* agent(board, "reviewer");
			// The claim was the minute's first write.
			const allowed = WRITES_PER_MINUTE - 1;

			for (let count = 0; count < allowed; count++) {
				yield* post(board, { as: token, text: `Thread ${count}` });
			}

			expect(yield* Effect.flip(post(board, { as: token, text: "One more" }))).toBeInstanceOf(
				RateLimited,
			);
			expect(yield* outboxOf(board)).toHaveLength(allowed);
		}),
	);
});

describe("handing the rows over", () => {
	it.effect("the alarm hands rows over oldest first, at most 100, and deletes what was taken", () =>
		Effect.gen(function* () {
			const { board, batches } = countingBoard();
			const tokenOf = yield* writers(board, 3);

			for (let index = 0; index < 150; index++) {
				yield* post(board, { as: tokenOf(index), text: `Thread ${index}` });
			}

			const rows = yield* outboxOf(board);
			const threads = rows.map(({ id, person, at }) => ({ id, person, at }));

			expect(threads).toHaveLength(150);

			yield* runAlarm(board);
			expect(yield* outboxOf(board)).toHaveLength(50);

			yield* runAlarm(board);
			expect(batches).toEqual([threads.slice(0, COUNT_BATCH), threads.slice(COUNT_BATCH)]);
			expect(yield* outboxOf(board)).toEqual([]);

			// With none left, the alarm is for the leases again.
			yield* runAlarm(board);
			expect(batches).toHaveLength(2);
		}),
	);

	it.effect("a post arms the alarm a window on only while the streak hasn't failed", () =>
		Effect.gen(function* () {
			const { board, start } = countingBoard(refuses);
			const token = yield* agent(board, "reviewer");

			expect(yield* alarmOf(board)).toBe(start + NAME_LEASE_MS);

			yield* post(board, { as: token, text: "The plan" });
			expect(yield* alarmOf(board)).toBe(start + COUNT_FLUSH_MS);
			holdWorkspace(board.space, start + COUNT_FLUSH_MS);

			yield* runAlarm(board);

			const due = (yield* streakOf(board))?.["due"];

			expect(due).toBeGreaterThan(start);
			expect(yield* alarmOf(board)).toBe(due);

			// The next thread waits for the back-off too.
			yield* post(board, { as: token, text: "Another plan" });
			expect(yield* alarmOf(board)).toBe(due);
		}),
	);

	for (const [how, type, publish] of [
		["refused", "ThreadCountsRefused", refuses],
		["throwing", "TypeError", throws],
	] as const) {
		it.effect(`a ${how} hand-over keeps the rows and retries on the server's back-off`, () =>
			Effect.gen(function* () {
				const { board, start, batches } = countingBoard(publish);
				const token = yield* agent(board, "reviewer");
				const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
				let now = start;

				yield* post(board, { as: token, text: "The plan" });

				for (let failures = 1; failures <= 7; failures++) {
					yield* runAlarm(board);
					expect(batches).toHaveLength(failures);

					const most = Math.min(COUNT_RETRY_FIRST_MS * 2 ** (failures - 1), COUNT_RETRY_MOST_MS);
					const streak = yield* streakOf(board);
					const due = Number(streak?.["due"]);

					expect(streak?.["failures"]).toBe(failures);
					expect(due - now).toBeGreaterThanOrEqual(most / 2);
					expect(due - now).toBeLessThanOrEqual(most);

					// An alarm sooner, as for a lease, leaves the port alone.
					holdWorkspace(board.space, due - 1);
					yield* runAlarm(board);
					expect(batches).toHaveLength(failures);

					now = due;
					holdWorkspace(board.space, now);
				}

				expect(yield* outboxOf(board)).toHaveLength(1);

				const lines = warned.mock.calls.map(([line]) => JSON.stringify(line));

				expect(lines.filter((line) => line.includes(EVENTS.threadCountsRefused))).toHaveLength(7);
				expect(lines.every((line) => line.includes(`"exception.type":"${type}"`))).toBe(true);
				warned.mockRestore();

				// Taken at last, with the id it had each time, the streak is over.
				const taken = countThreads(board.space);

				yield* runAlarm(board);
				expect(taken).toEqual([batches[0]]);
				expect(yield* outboxOf(board)).toEqual([]);
				expect(yield* streakOf(board)).toBeUndefined();
			}),
		);
	}

	it("waits after a refusal exactly as long as the server's own queues do", () => {
		const rolls = [0, 0.25, 0.5, 0.999];

		for (let failures = 1; failures <= 12; failures++) {
			expect(rolls.map((roll) => retryAfter(failures, roll))).toEqual(
				rolls.map((roll) => serverRetryAfter(failures, roll)),
			);
		}
	});

	it.live("the hand-over runs outside the write lock", () =>
		Effect.gen(function* () {
			const gate = Promise.withResolvers<void>();

			const { board, batches } = countingBoard(() => Effect.promise(() => gate.promise));

			const token = yield* agent(board, "reviewer");

			yield* post(board, { as: token, text: "The plan" });

			const alarm = Effect.runPromise(runAlarm(board));

			yield* until(() => batches.length === 1, "handed the thread over");
			yield* post(board, { as: token, text: "Posted meanwhile" });
			gate.resolve();
			yield* Effect.promise(() => alarm);

			// Only what was taken is gone, and the rest is due at once.
			expect(yield* outboxOf(board)).toHaveLength(1);
			yield* runAlarm(board);
			expect(batches.map((batch) => batch.length)).toEqual([1, 1]);
			expect(yield* outboxOf(board)).toEqual([]);
		}),
	);

	for (const [how, type, publish] of [
		["throws", "TypeError", throws],
		["never answers", "TimeoutError", neverAnswers],
	] as const) {
		it.effect(`a hand-over that ${how} doesn't skip the leases settling in the same alarm`, () =>
			Effect.gen(function* () {
				const { board, start } = countingBoard(publish);
				const token = yield* agent(board, "reviewer");

				yield* post(board, { as: token, text: "The plan" });
				holdWorkspace(board.space, start + NAME_LEASE_MS);
				hurrySleeps(board.space);
				const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
				yield* runAlarm(board);
				const lines = warned.mock.calls.map(([line]) => JSON.stringify(line));
				warned.mockRestore();

				expect(lines).toEqual([expect.stringContaining(`"exception.type":"${type}"`)]);

				expect((yield* rowsOf(board, "entries")).map(({ kind }) => kind)).toEqual([
					"claimed",
					"opened",
					"post",
					"lapsed",
				]);
				expect((yield* streakOf(board))?.["failures"]).toBe(1);
				expect(yield* outboxOf(board)).toHaveLength(1);
			}),
		);
	}

	it.effect("the streak survives a restart", () =>
		Effect.gen(function* () {
			const { board, batches } = countingBoard(refuses);
			const token = yield* agent(board, "reviewer");

			yield* post(board, { as: token, text: "The plan" });
			yield* runAlarm(board);

			const streak = yield* streakOf(board);

			yield* Effect.promise(() => evictDurableObject(stubOf(board)));
			yield* runAlarm(board);
			expect(batches).toHaveLength(1);

			holdWorkspace(board.space, Number(streak?.["due"]));
			yield* runAlarm(board);
			expect(batches).toHaveLength(2);
			expect((yield* streakOf(board))?.["failures"]).toBe(2);
		}),
	);

	it.effect(
		"a board a deployment exports with a port hands its threads to it, over its own env",
		() =>
			Effect.promise(async () => {
				const board = freshBoard();

				const stub = exports.CountedBoard.getByName(boardName(board.space, board.board));
				const claimed = await stub.call("claimName", { name: "reviewer" }, board);
				const token = /"token":"([^"]+)"/u.exec(JSON.stringify(claimed))?.[1];

				await stub.call("post", { as: token, text: "The plan" }, board);
				await runInDurableObject(stub, (counted) => counted.alarm());

				expect(
					await runInDurableObject(stub, (_board, state) =>
						state.storage.sql.exec("SELECT * FROM count_outbox").toArray(),
					),
				).toEqual([]);
				expect(COUNTED.get(env.MESSAGES_KEY)).toEqual(["ada"]);
			}),
	);
});
