import { describe, expect, it } from "vitest";
import { isNotice, isSnoozed, needsMe, wakesAt } from "../src/index.ts";
import type { AttentionOf } from "../src/index.ts";

/**
 * Whose move an ask is, as the person reading it sees it: the rule an inbox lists Your turn by and a
 * workspace's core answers a person's Your turn with, so the two can't disagree.
 */

const NOW = Date.parse("2026-01-03T00:00:00.000Z");
const LATER = "2026-01-03T09:00:00.000Z";

const OWNER = { see: true, askBack: true, decide: true, dismiss: true, share: true };

/** An open question of the reader's own, which they may do anything with. */
const mine: AttentionOf = { kind: "question", status: "awaiting_human", permissions: OWNER };

/** An update the reader can't ask back on, as an auto-mode block's: it only tells them something. */
const notice: AttentionOf = {
	kind: "update",
	status: "awaiting_human",
	permissions: { ...OWNER, askBack: false },
};

describe("whose move an ask is", () => {
	it("needs the reader for an ask of theirs awaiting a person, an update they may ask back on among them", () => {
		expect(needsMe(mine, NOW)).toBe(true);
		expect(needsMe({ ...mine, kind: "update" }, NOW)).toBe(true);
		expect(needsMe({ ...mine, status: "awaiting_agent" }, NOW)).toBe(false);
		expect(needsMe({ ...mine, status: "closed" }, NOW)).toBe(false);
	});

	it("doesn't need someone an ask is shared with to see and ask back, nor anyone for an ask that says nothing of them", () => {
		expect(needsMe({ ...mine, permissions: { ...OWNER, decide: false } }, NOW)).toBe(false);
		expect(needsMe({ kind: "unknown", status: "awaiting_human" }, NOW)).toBe(false);
	});

	it("reads an update no one may ask back on, which its owner may dismiss, as a notice that needs no one", () => {
		expect(isNotice(notice)).toBe(true);
		expect(needsMe(notice, NOW)).toBe(false);
		expect(isNotice({ ...notice, status: "closed" })).toBe(false);
		expect(isNotice({ ...notice, permissions: { ...OWNER, askBack: false, dismiss: false } })).toBe(
			false,
		);
		expect(isNotice({ ...notice, kind: "question" })).toBe(false);
	});

	it("doesn't need the reader while they snoozed it, and does once it wakes", () => {
		const snoozed = { ...mine, snoozedUntil: LATER };

		expect(isSnoozed(snoozed, NOW)).toBe(true);
		expect(needsMe(snoozed, NOW)).toBe(false);
		expect(isSnoozed(snoozed, Date.parse(LATER))).toBe(false);
		expect(needsMe(snoozed, Date.parse(LATER))).toBe(true);
		// A closed ask is never snoozed, whatever it still says.
		expect(isSnoozed({ ...snoozed, status: "closed" }, NOW)).toBe(false);
	});

	it("says when a snoozed ask of theirs starts to need the reader, and nothing for one that won't", () => {
		expect(wakesAt({ ...mine, snoozedUntil: LATER }, NOW)).toBe(Date.parse(LATER));
		expect(wakesAt(mine, NOW)).toBeUndefined();
		expect(wakesAt({ ...mine, snoozedUntil: LATER }, Date.parse(LATER))).toBeUndefined();
		expect(wakesAt({ ...notice, snoozedUntil: LATER }, NOW)).toBeUndefined();
		expect(
			wakesAt({ ...mine, permissions: { ...OWNER, decide: false }, snoozedUntil: LATER }, NOW),
		).toBeUndefined();
		expect(
			wakesAt({ ...mine, status: "awaiting_agent", snoozedUntil: LATER }, NOW),
		).toBeUndefined();
	});
});
