import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import type { Access } from "../../src/edge/ports.ts";
import type { CoreRpc } from "../../src/rpc.ts";
import { RetryLater } from "../../src/edge/problems.ts";
import { CORE_BEHIND, makeRevisionCheck } from "../../src/edge/revision.ts";

/** A core that answers each `revision()` call with the next of `answers`, the last one for ever. */
const coreAnswering = (...answers: Array<number>) => {
	const calls = { revision: 0 };

	const core = {
		revision: async () => {
			const answer = answers[Math.min(calls.revision, answers.length - 1)];
			calls.revision += 1;
			// An RPC answers on a later turn, so calls made together are all in flight before it does.
			await new Promise((resolve) => {
				setTimeout(resolve, 1);
			});

			return answer;
		},
	} as unknown as CoreRpc;

	return { core, calls };
};

/** What a gate verified, for a call it let into workspace `w`. */
const VOUCHED: Access = {
	workspace: "w",
	space: "default",
	actor: { id: "owner" },
	role: "owner",
	as: "person",
};

describe("the edge's check of its core's revision", () => {
	it("resolves for a current core, and asks a workspace once", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0 });
		await ready("w", core, VOUCHED);
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(1);
	});

	it("accepts a core ahead of the edge", async () => {
		const { core } = coreAnswering(REVISION + 1);
		await expect(makeRevisionCheck({ delayMs: 0 })("w", core, VOUCHED)).resolves.toBeUndefined();
	});

	it("waits for a core that is behind while a deploy lands", async () => {
		const { core, calls } = coreAnswering(REVISION - 1, REVISION - 1, REVISION);
		await makeRevisionCheck({ delayMs: 0 })("w", core, VOUCHED);
		expect(calls.revision).toBe(3);
	});

	it("tells the caller to retry when the core stays behind, and asks again on the next call", async () => {
		const { core, calls } = coreAnswering(REVISION - 1);
		const ready = makeRevisionCheck({ retries: 3, delayMs: 0 });
		const refused = await ready("w", core, VOUCHED).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(RetryLater);
		expect((refused as RetryLater).message).toBe(CORE_BEHIND);
		expect(calls.revision).toBe(4);
		await expect(ready("w", core, VOUCHED)).rejects.toBeInstanceOf(RetryLater);
		expect(calls.revision).toBe(8);
	});

	it("stops asking a core still behind after `retries`, whatever number it is given", async () => {
		for (const [retries, asked] of [
			[-1, 1],
			[0, 1],
			[0.5, 2],
		] as const) {
			const { core, calls } = coreAnswering(REVISION - 1);
			const ready = makeRevisionCheck({ retries, delayMs: 0 });
			await expect(ready("w", core, VOUCHED)).rejects.toBeInstanceOf(RetryLater);
			expect(calls.revision, `retries: ${retries}`).toBe(asked);
		}
	});

	it("asks each workspace separately", async () => {
		const one = coreAnswering(REVISION);
		const two = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0 });
		await ready("one", one.core, VOUCHED);
		await ready("two", two.core, VOUCHED);
		expect([one.calls.revision, two.calls.revision]).toEqual([1, 1]);
	});

	it("forgets what it knows once it holds more workspaces than its limit", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0, limit: 2 });
		await ready("a", core, VOUCHED);
		await ready("b", core, VOUCHED);
		await ready("c", core, VOUCHED);
		expect(calls.revision).toBe(3);
		await ready("a", core, VOUCHED);
		expect(calls.revision).toBe(4);
	});

	it("never awaits another call's pending check: each concurrent call asks the core itself", async () => {
		let release: () => void = () => {};

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const calls = { revision: 0 };

		const core = {
			revision: async () => {
				calls.revision += 1;
				await gate;

				return REVISION;
			},
		} as unknown as CoreRpc;

		const ready = makeRevisionCheck({ delayMs: 0 });
		const first = ready("w", core, VOUCHED);
		const second = ready("w", core, VOUCHED);
		expect(calls.revision).toBe(2);
		release();
		await Promise.all([first, second]);
		// Once settled, the workspace is remembered as current.
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(2);
	});

	it("remembers a success, so a later call makes no revision() call", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0 });
		await ready("w", core, VOUCHED);
		await ready("w", core, VOUCHED);
		await ready("w", core, null);
		expect(calls.revision).toBe(1);
	});

	it("does not remember a failure", async () => {
		const calls = { revision: 0 };

		const core = {
			revision: async () => {
				calls.revision += 1;

				if (calls.revision === 1) {
					throw new Error("core unreachable");
				}

				return REVISION;
			},
		} as unknown as CoreRpc;

		const ready = makeRevisionCheck({ delayMs: 0 });
		await expect(ready("w", core, VOUCHED)).rejects.toThrow("core unreachable");
		await ready("w", core, VOUCHED);
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(2);
	});

	it("remembers only a workspace a gate vouched for, so a stranger neither fills nor flushes it", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = makeRevisionCheck({ delayMs: 0, limit: 2 });
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(1);

		// Workspaces read from upload addresses or tickets anyone can type, past the limit.
		for (const label of ["x1", "x2", "x3", "x1"]) {
			await ready(label, core, null);
		}

		expect(calls.revision).toBe(5);
		// The vouched-for workspace is still remembered, and a stranger can read what it holds.
		await ready("w", core, VOUCHED);
		await ready("w", core, null);
		expect(calls.revision).toBe(5);
	});
});
