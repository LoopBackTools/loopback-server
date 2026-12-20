import { describe, expect, it } from "vitest";
import {
	budgetsFor,
	holdFor,
	MAX_BODY_MS,
	MAX_HOLD_MS,
	MAX_KEEP_ALIVE_MS,
	PLANS,
	waitFor,
} from "../../src/edge/budgets.ts";

describe("the Workers plan a deployment runs on", () => {
	it("has budgets a deployment may override, within what a client tolerates", () => {
		expect(budgetsFor("free", { waitMs: 1000 })).toEqual({ ...PLANS.free, waitMs: 1000 });
		expect(() => budgetsFor("paid", { waitMs: 0 })).toThrow("waitMs");
		expect(() => budgetsFor("paid", { keepAliveMs: MAX_KEEP_ALIVE_MS + 1 })).toThrow("keepAliveMs");
		expect(() => budgetsFor("paid", { holdMs: 0 })).toThrow("holdMs");
		expect(() => budgetsFor("paid", { holdMs: MAX_HOLD_MS + 1 })).toThrow("holdMs");
		expect(() => budgetsFor("paid", { bodyMs: 0 })).toThrow("bodyMs");
		expect(() => budgetsFor("paid", { bodyMs: MAX_BODY_MS + 1 })).toThrow("bodyMs");
	});

	it("relays 20 pointer and 20 selection frames a second from each room socket on Paid, and 10 on Free, as a deployment may say otherwise", () => {
		expect(PLANS.paid.roomHz).toBe(20);
		expect(PLANS.free.roomHz).toBe(10);
		expect(budgetsFor("free", { roomHz: 30 })).toEqual({ ...PLANS.free, roomHz: 30 });
	});

	it.each([0, -1, Number.NaN, Infinity])("refuses a room rate of %s frames a second", (roomHz) => {
		expect(() => budgetsFor("paid", { roomHz })).toThrow(
			"Loopback's roomHz budget must be a positive, finite number of frames a second.",
		);
	});

	it("holds a task's check 30 s on either plan, under the 60 s a client waits for an answer's first byte", () => {
		expect(PLANS.free.holdMs).toBe(30_000);
		expect(PLANS.paid.holdMs).toBe(30_000);
		expect(MAX_HOLD_MS).toBeLessThan(60_000);
	});
});

describe("how long a request's body may take", () => {
	it("is 60 s on either plan", () => {
		expect(PLANS.free.bodyMs).toBe(60_000);
		expect(PLANS.paid.bodyMs).toBe(60_000);
	});
});

describe("how long a task's check may be held", () => {
	it("is the plan's hold, cut short so the check answers before its token expires", () => {
		expect(holdFor(PLANS.paid, Infinity)).toBe(30_000);
		expect(holdFor(PLANS.paid, 10_000, 4000)).toBe(6000);
		expect(holdFor(PLANS.free, 0, 5)).toBe(0);
	});
});

describe("how long a call may wait", () => {
	it("is cut short so the call answers before its token expires", () => {
		expect(waitFor(PLANS.paid, 10_000, 4000)).toBe(6000);
	});

	it("is the plan's wait for a token that does not expire", () => {
		expect(waitFor(PLANS.free, Infinity)).toBe(PLANS.free.waitMs);
	});

	it("is nothing for a token that has expired", () => {
		expect(waitFor(PLANS.paid, 0, 5)).toBe(0);
	});
});
