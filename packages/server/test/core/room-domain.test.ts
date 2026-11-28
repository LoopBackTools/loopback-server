import { describe, expect, it } from "@effect/vitest";
import { MAX_ASK_BYTES } from "../../src/core/domain/ask.ts";
import { MAX_EDIT_INSERT_BYTES } from "@loopbacktools/contract/room";
import { applyChanges, Ring } from "../../src/core/domain/room.ts";
import type { Update } from "../../src/core/domain/room.ts";

const update = (doc: string, rev: number): Update => ({
	doc,
	rev,
	changes: [],
	says: "",
	by: "p",
	client: "c",
});

describe("applyChanges", () => {
	it("replaces a range", () => {
		expect(applyChanges("abc", [{ from: 1, to: 2, insert: "XY" }])).toEqual({
			ok: true,
			source: "aXYc",
		});
	});

	it("reads every offset against the original source", () => {
		expect(
			applyChanges("abc", [
				{ from: 0, to: 0, insert: "<" },
				{ from: 3, to: 3, insert: ">" },
			]),
		).toEqual({ ok: true, source: "<abc>" });
	});

	it("leaves the source alone for no changes", () => {
		expect(applyChanges("abc", [])).toEqual({ ok: true, source: "abc" });
	});

	it.each([
		["past the end", [{ from: 0, to: 4, insert: "" }]],
		["backwards", [{ from: 2, to: 1, insert: "" }]],
		[
			"overlapping",
			[
				{ from: 0, to: 2, insert: "" },
				{ from: 1, to: 3, insert: "" },
			],
		],
		[
			"unsorted",
			[
				{ from: 2, to: 2, insert: "" },
				{ from: 0, to: 0, insert: "" },
			],
		],
	])("refuses changes that are %s", (_name, changes) => {
		expect(applyChanges("abc", changes)).toEqual({ ok: false, reason: "invalid" });
	});

	it("caps the inserted bytes, counted in UTF-8", () => {
		const half = "é".repeat(MAX_EDIT_INSERT_BYTES / 2);
		expect(applyChanges("", [{ from: 0, to: 0, insert: half }]).ok).toBe(true);
		expect(applyChanges("", [{ from: 0, to: 0, insert: `${half}a` }])).toEqual({
			ok: false,
			reason: "too-large",
		});
	});

	it("caps the whole source", () => {
		const source = "a".repeat(MAX_ASK_BYTES);
		expect(applyChanges(source, [{ from: 0, to: 0, insert: "a" }])).toEqual({
			ok: false,
			reason: "too-large",
		});
	});
});

describe("Ring", () => {
	it("returns the updates after a revision, in order", () => {
		const ring = new Ring(3);

		for (const rev of [1, 2, 3, 4]) {
			ring.push(update("d", rev));
		}

		expect(ring.since("d", 2)?.map((u) => u.rev)).toEqual([3, 4]);
		expect(ring.since("d", 4)).toEqual([]);
		expect(ring.since("d", 0)).toBeUndefined();
	});

	it("keeps documents apart", () => {
		const ring = new Ring(10);

		for (const [doc, rev] of [
			["a", 1],
			["b", 1],
			["a", 2],
		] as const) {
			ring.push(update(doc, rev));
		}

		expect(ring.since("a", 0)?.map((u) => u.rev)).toEqual([1, 2]);
		expect(ring.since("b", 0)?.map((u) => u.rev)).toEqual([1]);
		expect(ring.since("c", 0)).toBeUndefined();
	});
});
