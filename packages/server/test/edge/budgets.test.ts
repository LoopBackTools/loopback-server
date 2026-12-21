import { describe, expect, it } from "vitest";
import { hasEnded } from "../../src/core/domain/ends.ts";
import {
	budgetsFor,
	holdFor,
	lastsFor,
	MAX_BODY_MS,
	MAX_HOLD_MS,
	MAX_KEEP_ALIVE_MS,
	PLANS,
	waitFor,
} from "../../src/edge/budgets.ts";
import { socketUntil } from "../../src/edge/sockets.ts";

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

	it("is the plan's hold for a token that lasts longer than a timer waits, as one until 2286", () => {
		expect(holdFor(PLANS.paid, 9_999_999_999_000)).toBe(30_000);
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

describe.each([Number.NaN, Number.NEGATIVE_INFINITY])("an end of %s, which is no time", (ends) => {
	it("leaves a credential nothing to last, and a call or a task's check nothing to wait", () => {
		expect(lastsFor(ends, 5)).toBe(0);
		expect(waitFor(PLANS.paid, ends, 5)).toBe(0);
		expect(holdFor(PLANS.paid, ends, 5)).toBe(0);
	});

	it("is told to the core as one that has been, and never as no end", () => {
		const until = socketUntil({ expiresAt: ends });
		expect(until).toBe(0);
		expect(hasEnded(until, Date.now())).toBe(true);
		expect(hasEnded(ends, Date.now())).toBe(true);
	});
});

describe("an end of Infinity", () => {
	it("is the one that never comes", () => {
		expect(lastsFor(Infinity, 5)).toBe(Infinity);
		expect(socketUntil({ expiresAt: Infinity })).toBeNull();
		expect(hasEnded(null, Number.MAX_SAFE_INTEGER)).toBe(false);
	});
});
