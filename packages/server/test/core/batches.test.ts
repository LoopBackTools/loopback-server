import type { Ask } from "@loopbacktools/contract";
import { Effect, Random } from "effect";
import { describe, expect, it } from "vitest";
import type { AskRecord } from "../../src/core/domain/ask.ts";
import { drawRetryAfter, firstBatch, retryAfter } from "../../src/core/domain/batches.ts";
import { RELAY_ASK_BYTES, relayed } from "../../src/core/space/relay.ts";

/**
 * What a store sends its workspace's store at once: never more than a batch's count or bytes, and
 * never nothing, so an item too large for any batch goes alone and the queue behind it moves on.
 */

const KiB = 1024;
const MiB = 1024 * KiB;

const sized = (sizes: ReadonlyArray<number>) => sizes.map((size, index) => ({ index, size }));

describe("a batch", () => {
	it("takes the first item always, then as many as fit the count and the bytes", () => {
		const limits = { count: 50, bytes: MiB };

		const take = (sizes: ReadonlyArray<number>) =>
			firstBatch(sized(sizes), (item) => item.size, limits).map((item) => item.index);

		expect(take([600 * KiB, 300 * KiB, 200 * KiB])).toEqual([0, 1]);
		expect(take([2 * MiB, KiB])).toEqual([0]);
		expect(take(Array.from({ length: 60 }, () => KiB))).toEqual(
			Array.from({ length: 50 }, (_, index) => index),
		);
		expect(take([])).toEqual([]);
	});

	it("not taken, is sent again up to 10 s on, the wait doubling with each failure in a row to five minutes", () => {
		// The lowest roll waits the whole back-off, and a higher one less, down to just over half of it.
		expect([1, 2, 3, 4, 5, 6, 12].map((failures) => retryAfter(failures, 0))).toEqual([
			10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000,
		]);
		expect([1, 6].map((failures) => retryAfter(failures, 0.5))).toEqual([7500, 225_000]);
		expect([1, 6].map((failures) => retryAfter(failures, 1 - Number.EPSILON))).toEqual([
			5001, 150_001,
		]);
	});

	it("waits by a roll drawn from Effect's Random, which a host or a test can give", () => {
		const pinned = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

		expect(
			Effect.runSync(drawRetryAfter(2).pipe(Effect.provideService(Random.Random, pinned))),
		).toBe(15_000);
	});

	it("spreads the waits of queues that failed together, each within half its back-off and all of it", () => {
		for (const failures of [1, 3, 6, 12]) {
			const ceiling = retryAfter(failures, 0);
			const waits = Array.from({ length: 200 }, () => Effect.runSync(drawRetryAfter(failures)));

			expect(waits.every((wait) => wait > ceiling / 2 && wait <= ceiling)).toBe(true);
			// Not in lockstep: at least a few distinct waits among 200.
			expect(new Set(waits).size).toBeGreaterThan(10);
		}
	});
});

/** Ada's review, shared with the workspace, showing `bytes` of text. */
const review = (bytes: number): Ask => ({
	kind: "review",
	prompt: { title: "Big", content: [{ type: "markdown", text: "x".repeat(bytes) }] },
	plan: false,
	id: "abcdefgh",
	status: "closed",
	version: 1,
	waiting: false,
	thread: [],
	createdAt: "2026-11-18T10:00:00.000Z",
	updatedAt: "2026-11-18T11:00:00.000Z",
	closedAt: "2026-11-18T11:00:00.000Z",
	raisedBy: { id: "ada" },
	owner: "ada",
	audience: { workspace: true, groups: [], canDecide: false },
	permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
});

describe("a relayed ask", () => {
	it("relays an ask past RELAY_ASK_BYTES by its head alone", () => {
		const large = review(Math.ceil(1.1 * MiB));
		expect(JSON.stringify(large).length).toBeGreaterThan(RELAY_ASK_BYTES);
		expect(
			relayed(large, { ...large, hook: null, hookRequest: null, audienceEpochs: {} }, ["g:g1"], 7),
		).toEqual({
			head: {
				id: "abcdefgh",
				owner: "ada",
				audience: { workspace: true, groups: [], canDecide: false },
				hook: false,
				unheard: false,
				createdAt: "2026-11-18T10:00:00.000Z",
				closedAt: "2026-11-18T11:00:00.000Z",
				version: 7,
			},
			ask: null,
			dropped: ["g:g1"],
		});
		const small = review(10 * KiB);
		expect(
			relayed(small, { ...small, hook: null, hookRequest: null, audienceEpochs: {} }, [], 7),
		).toEqual({
			head: {
				id: "abcdefgh",
				owner: "ada",
				audience: { workspace: true, groups: [], canDecide: false },
				hook: false,
				unheard: false,
				createdAt: "2026-11-18T10:00:00.000Z",
				closedAt: "2026-11-18T11:00:00.000Z",
				version: 7,
			},
			ask: small,
			dropped: [],
		});
	});

	it("says in its head whether a hook opened it, and whether no agent hears a question back on it, as the store's record does", () => {
		const small = review(10 * KiB);
		const call = { tool: "Bash", input: '{"command":"rm -rf build"}', cwd: "/w" };

		const headOf = (record: Pick<AskRecord, "kind" | "hook" | "hookRequest">) => {
			const { hook, unheard } = relayed(small, { ...record, audienceEpochs: {} }, [], 1).head;

			return { hook, unheard };
		};

		expect(headOf({ kind: "review", hook: "plan", hookRequest: null })).toEqual({
			hook: true,
			unheard: false,
		});
		expect(headOf({ kind: "question", hook: "permission", hookRequest: call })).toEqual({
			hook: true,
			unheard: false,
		});
		expect(headOf({ kind: "review", hook: null, hookRequest: null })).toEqual({
			hook: false,
			unheard: false,
		});
		expect(headOf({ kind: "update", hook: null, hookRequest: null })).toEqual({
			hook: false,
			unheard: false,
		});
		// An update telling of a call auto mode blocked, which keeps that call.
		expect(headOf({ kind: "update", hook: null, hookRequest: call })).toEqual({
			hook: false,
			unheard: true,
		});
	});
});
