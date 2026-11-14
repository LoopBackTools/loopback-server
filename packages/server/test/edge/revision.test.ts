import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import type { CoreRpc } from "../../src/rpc.ts";
import { RetryLater } from "../../src/edge/problems.ts";
import { CORE_BEHIND, makeRevisionCheck } from "../../src/edge/revision.ts";

/** A core that answers each `revision()` call with the next of `answers`, the last one for ever. */
const coreAnswering = (...answers: number[]) => {
	const calls = { revision: 0 };
	const core = {
		revision: async () => {
			const answer = answers[Math.min(calls.revision, answers.length - 1)];
			calls.revision += 1;
			return answer;
		},
	} as unknown as CoreRpc;
	return { core, calls };
};

describe("the edge's check of its core's revision", () => {
	it("resolves for a current core, and asks a workspace once", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0 });
		await ready("w", core);
		await ready("w", core);
		expect(calls.revision).toBe(1);
	});

	it("accepts a core ahead of the edge", async () => {
		const { core } = coreAnswering(REVISION + 1);
		await expect(makeRevisionCheck({ delayMs: 0 })("w", core)).resolves.toBeUndefined();
	});

	it("waits for a core that is behind while a deploy lands", async () => {
		const { core, calls } = coreAnswering(REVISION - 1, REVISION - 1, REVISION);
		await makeRevisionCheck({ delayMs: 0 })("w", core);
		expect(calls.revision).toBe(3);
	});

	it("tells the caller to retry when the core stays behind, and asks again on the next call", async () => {
		const { core, calls } = coreAnswering(REVISION - 1);
		const ready = makeRevisionCheck({ retries: 3, delayMs: 0 });
		const refused = await ready("w", core).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(RetryLater);
		expect((refused as RetryLater).message).toBe(CORE_BEHIND);
		expect(calls.revision).toBe(4);
		await expect(ready("w", core)).rejects.toBeInstanceOf(RetryLater);
		expect(calls.revision).toBe(8);
	});

	it("asks each workspace separately", async () => {
		const one = coreAnswering(REVISION);
		const two = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0 });
		await ready("one", one.core);
		await ready("two", two.core);
		expect([one.calls.revision, two.calls.revision]).toEqual([1, 1]);
	});

	it("forgets what it knows once it holds more workspaces than its limit", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0, limit: 2 });
		await ready("a", core);
		await ready("b", core);
		await ready("c", core);
		expect(calls.revision).toBe(3);
		await ready("a", core);
		expect(calls.revision).toBe(4);
	});
});
