import type { Ask } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { firstBatch, retryAfter } from "../../src/core/domain/batches.ts";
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

	it("not taken, is sent again 10 s on, the wait doubling with each failure in a row to five minutes", () => {
		expect([1, 2, 3, 4, 5, 6, 12].map(retryAfter)).toEqual([
			10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000,
		]);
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
		expect(relayed(large, { hook: null }, ["g:g1"])).toEqual({
			head: {
				id: "abcdefgh",
				owner: "ada",
				audience: { workspace: true, groups: [], canDecide: false },
				hook: false,
				createdAt: "2026-11-18T10:00:00.000Z",
				closedAt: "2026-11-18T11:00:00.000Z",
			},
			ask: null,
			dropped: ["g:g1"],
		});
		const small = review(10 * KiB);
		expect(relayed(small, { hook: null }, [])).toEqual({
			head: {
				id: "abcdefgh",
				owner: "ada",
				audience: { workspace: true, groups: [], canDecide: false },
				hook: false,
				createdAt: "2026-11-18T10:00:00.000Z",
				closedAt: "2026-11-18T11:00:00.000Z",
			},
			ask: small,
			dropped: [],
		});
	});

	it("says in its head whether a hook opened it, as the store's record does", () => {
		const small = review(10 * KiB);
		expect(relayed(small, { hook: "plan" }, []).head.hook).toBe(true);
		expect(relayed(small, { hook: "permission" }, []).head.hook).toBe(true);
		expect(relayed(small, { hook: null }, []).head.hook).toBe(false);
	});
});
