import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { RateLimited } from "../../src/domain/errors.ts";
import { WRITES_PER_MINUTE } from "../../src/domain/limits.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { agent, claimThread, freshBoard, post, release, rowsOf } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { countThreads } from "./counts.ts";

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

const outboxOf = (board: BoardEnvelope) => rowsOf(board, "count_outbox");

describe("a board's count rows", () => {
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
