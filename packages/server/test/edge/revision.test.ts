import { RELOAD_CODE, REVISION_HEADER } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { assert, describe, expect, it } from "vitest";
import type { Deployment } from "../../src/edge/deployment.ts";
import { appOf } from "../../src/edge/http.ts";
import type { Access, EdgeEnv } from "../../src/edge/ports.ts";
import { RetryLater } from "../../src/edge/problems.ts";
import { CORE_BEHIND, revisionCheck } from "../../src/edge/revision.ts";
import type { Revisioned } from "../../src/edge/revision.ts";
import { settled } from "../settled.ts";

/** A core that answers each `revision()` call with the next of `answers`, the last one for ever. */
const coreAnswering = (first: number, ...later: Array<number>) => {
	const answers = [first, ...later];
	const calls = { revision: 0 };

	// The check reaches a core's revision, and nothing else of it.
	const core: Revisioned = {
		revision: async () => {
			const answer = answers[Math.min(calls.revision, answers.length - 1)] ?? first;
			calls.revision += 1;
			// An RPC answers on a later turn, so calls made together are all in flight before it does.
			await new Promise((resolve) => {
				setTimeout(resolve, 1);
			});

			return answer;
		},
	};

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
		const ready = revisionCheck({ delayMs: 0 });
		await ready("w", core, VOUCHED);
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(1);
	});

	it("accepts a core ahead of the edge", async () => {
		const { core } = coreAnswering(REVISION + 1);
		await expect(revisionCheck({ delayMs: 0 })("w", core, VOUCHED)).resolves.toBeUndefined();
	});

	it("holds a core to the revision it is given, as a mount checks its own core against its own contract", async () => {
		const mounts = 1;

		await expect(
			revisionCheck({ revision: mounts, delayMs: 0 })("w", coreAnswering(mounts).core, VOUCHED),
		).resolves.toBeUndefined();

		const behind = await settled(
			revisionCheck({ revision: mounts, retries: 0 })("w", coreAnswering(mounts - 1).core, VOUCHED),
		);

		assert.instanceOf(behind, RetryLater);

		// Given a revision, it holds the core to that, not to Loopback's own.
		await expect(
			revisionCheck({ revision: REVISION + 1, retries: 0 })(
				"w",
				coreAnswering(REVISION).core,
				VOUCHED,
			),
		).rejects.toBeInstanceOf(RetryLater);
	});

	it("waits for a core that is behind while a deploy lands", async () => {
		const { core, calls } = coreAnswering(REVISION - 1, REVISION - 1, REVISION);
		await revisionCheck({ delayMs: 0 })("w", core, VOUCHED);
		expect(calls.revision).toBe(3);
	});

	it("tells the caller to retry when the core stays behind, and asks again on the next call", async () => {
		const { core, calls } = coreAnswering(REVISION - 1);
		const ready = revisionCheck({ retries: 3, delayMs: 0 });
		const refused = await settled(ready("w", core, VOUCHED));
		assert.instanceOf(refused, RetryLater);
		expect(refused.message).toBe(CORE_BEHIND);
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
			const ready = revisionCheck({ retries, delayMs: 0 });
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await expect(ready("w", core, VOUCHED)).rejects.toBeInstanceOf(RetryLater);
			expect(calls.revision, `retries: ${retries}`).toBe(asked);
		}
	});

	it("asks each workspace separately", async () => {
		const one = coreAnswering(REVISION);
		const two = coreAnswering(REVISION);
		const ready = revisionCheck({ delayMs: 0 });
		await ready("one", one.core, VOUCHED);
		await ready("two", two.core, VOUCHED);
		expect([one.calls.revision, two.calls.revision]).toEqual([1, 1]);
	});

	it("forgets what it knows once it holds more workspaces than its limit", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = revisionCheck({ delayMs: 0, limit: 2 });
		await ready("a", core, VOUCHED);
		await ready("b", core, VOUCHED);
		await ready("c", core, VOUCHED);
		expect(calls.revision).toBe(3);
		await ready("a", core, VOUCHED);
		expect(calls.revision).toBe(4);
	});

	it("never awaits another call's pending check: each concurrent call asks the core itself", async () => {
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();

		const calls = { revision: 0 };

		// The check reaches a core's revision, and nothing else of it.
		const core: Revisioned = {
			revision: async () => {
				calls.revision += 1;
				await gate;

				return REVISION;
			},
		};

		const ready = revisionCheck({ delayMs: 0 });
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
		const ready = revisionCheck({ delayMs: 0 });
		await ready("w", core, VOUCHED);
		await ready("w", core, VOUCHED);
		await ready("w", core, null);
		expect(calls.revision).toBe(1);
	});

	it("does not remember a failure", async () => {
		const calls = { revision: 0 };

		// The check reaches a core's revision, and nothing else of it.
		const core: Revisioned = {
			revision: async () => {
				calls.revision += 1;

				if (calls.revision === 1) {
					throw new Error("core unreachable");
				}

				return REVISION;
			},
		};

		const ready = revisionCheck({ delayMs: 0 });
		await expect(ready("w", core, VOUCHED)).rejects.toThrow("core unreachable");
		await ready("w", core, VOUCHED);
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(2);
	});

	it("remembers only a workspace a gate vouched for, so a stranger neither fills nor flushes it", async () => {
		const { core, calls } = coreAnswering(REVISION);
		const ready = revisionCheck({ delayMs: 0, limit: 2 });
		await ready("w", core, VOUCHED);
		expect(calls.revision).toBe(1);

		// Workspaces read from upload addresses or tickets anyone can type, past the limit.
		for (const label of ["x1", "x2", "x3", "x1"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await ready(label, core, null);
		}

		expect(calls.revision).toBe(5);
		// The vouched-for workspace is still remembered, and a stranger can read what it holds.
		await ready("w", core, VOUCHED);
		await ready("w", core, null);
		expect(calls.revision).toBe(5);
	});
});

// SAFETY: a client's revision is checked before anything reads the deployment, and a request it
// lets through finds no route here, which reads none either.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with nothing in it: the check under test reads no part of a deployment, and a whole one would answer, with what the test made up, a read the check makes by mistake, which throws today
const nothing = () => ({}) as Deployment;

describe("the revision a client names", () => {
	// An app with no mount: no path is a mount's.
	const app = appOf(nothing, () => undefined, new Map(), {
		oldest: REVISION,
		latest: REVISION + 1,
	});

	// An environment with no bindings: the check reads none.
	const env: EdgeEnv = {};

	const naming = (revision?: string) =>
		app.fetch(
			new Request(
				"https://edge.test/nowhere",
				revision === undefined ? {} : { headers: { [REVISION_HEADER]: revision } },
			),
			env,
		);

	it("refuses revision 04, 4.0 and 0x4 with reload, as any revision it doesn't serve", async () => {
		for (const written of [
			String(REVISION - 1),
			String(REVISION + 2),
			`0${REVISION}`,
			`${REVISION}.0`,
			`0x${REVISION.toString(16)}`,
			`${REVISION}e0`,
			`+${REVISION}`,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each revision is named once the one before it was refused, so a failure names the revision it was for
			const refused = await naming(written);
			expect(refused.status, written).toBe(409);
			// oxlint-disable-next-line no-await-in-loop -- read as its request is refused, above
			expect(await refused.json(), written).toMatchObject({ code: RELOAD_CODE });
		}
	});

	it("lets through each revision it serves, written as it is written, and a client that names none", async () => {
		expect((await naming(String(REVISION))).status).toBe(404);
		expect((await naming(String(REVISION + 1))).status).toBe(404);
		expect((await naming()).status).toBe(404);
	});
});
