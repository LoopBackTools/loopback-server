import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { budgetsFor } from "../../src/edge/budgets.ts";
import { CallerGone, checkOn, waitOn } from "../../src/edge/wait.ts";
import { DEPARTURES } from "../../src/rpc/types.ts";

const budgets = budgetsFor("free");

/** When the caller's credential runs out, by a clock the tests hold still. */
const ENDS = 1_800_000_000_000;

beforeEach(() => {
	vi.useFakeTimers({ now: ENDS - 60_000 });
});

afterEach(() => {
	vi.useRealTimers();
});

describe.each([
	["a call", waitOn],
	["a task's check", checkOn],
])("the wait of %s", (_what, wait) => {
	it("says its caller is there until their credential runs out, and gone from that moment on", async () => {
		const { progress } = wait({ signal: new AbortController().signal, budgets, expiresAt: ENDS });

		await expect(progress(1)).resolves.toBeUndefined();
		vi.setSystemTime(ENDS - 1);
		await expect(progress(2)).resolves.toBeUndefined();

		// The core asks before it hands a reply over, and leaves one for the retry where this throws.
		vi.setSystemTime(ENDS);
		await expect(progress(3)).rejects.toThrow(CallerGone);
		await expect(progress(3)).rejects.toThrow(DEPARTURES.credential);
	});

	it("names a caller who had left as having left, whatever their credential", async () => {
		const left = new AbortController();
		const { progress } = wait({ signal: left.signal, budgets, expiresAt: ENDS });
		left.abort();
		vi.setSystemTime(ENDS);
		await expect(progress(1)).rejects.toThrow(DEPARTURES.signal);
	});

	it("takes an end that is no time for one that has been", async () => {
		const { budgetMs, progress } = wait({
			signal: new AbortController().signal,
			budgets,
			expiresAt: Number.NaN,
		});

		expect(budgetMs).toBe(0);
		await expect(progress(1)).rejects.toThrow(DEPARTURES.credential);
	});

	it("is cut to what is left of the credential as it is made", () => {
		const call = { signal: new AbortController().signal, budgets, expiresAt: ENDS };
		vi.setSystemTime(ENDS - 5000);
		expect(wait(call).budgetMs).toBeLessThanOrEqual(5000);
		vi.setSystemTime(ENDS);
		expect(wait(call).budgetMs).toBe(0);
	});
});
