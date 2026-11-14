import { describe, expect, it } from "vitest";
import { budgetsFor, MAX_KEEP_ALIVE_MS, PLANS, planOf, waitFor } from "../../src/edge/budgets.ts";

describe("the plan a deployment runs on", () => {
	it("is Paid only when it says so", () => {
		expect(planOf(" Paid ")).toBe("paid");
		expect(planOf("free")).toBe("free");
		expect(planOf(undefined)).toBe("free");
	});

	it("has budgets a deployment may override, within what a client tolerates", () => {
		expect(budgetsFor("free", { waitMs: 1000 })).toEqual({ ...PLANS.free, waitMs: 1000 });
		expect(() => budgetsFor("paid", { waitMs: 0 })).toThrow("waitMs");
		expect(() => budgetsFor("paid", { keepAliveMs: MAX_KEEP_ALIVE_MS + 1 })).toThrow("keepAliveMs");
	});
});

describe("how long a call may wait", () => {
	it("is cut short so the call answers before its token expires", () => {
		expect(waitFor(PLANS.paid, 10_000, 4_000)).toBe(6_000);
	});

	it("is the plan's wait for a token that does not expire", () => {
		expect(waitFor(PLANS.free, Infinity)).toBe(PLANS.free.waitMs);
	});

	it("is nothing for a token that has expired", () => {
		expect(waitFor(PLANS.paid, 0, 5)).toBe(0);
	});
});
