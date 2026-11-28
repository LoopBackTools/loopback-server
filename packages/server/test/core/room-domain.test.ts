import { describe, expect, it } from "@effect/vitest";
import { MAX_EDIT_INSERT_BYTES } from "@loopbacktools/contract/room";
import { MAX_ASK_BYTES } from "../../src/core/domain/ask.ts";
import {
	applyChanges,
	counted,
	flooded,
	fullBucket,
	takeToken,
} from "../../src/core/domain/room.ts";
import type { Bucket } from "../../src/core/domain/room.ts";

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
		["from a negative offset", [{ from: -1, to: 0, insert: "" }]],
		["past the end", [{ from: 0, to: 4, insert: "" }]],
		["backwards", [{ from: 2, to: 1, insert: "" }]],
		["not a number", [{ from: Number.NaN, to: Number.NaN, insert: "x" }]],
		["not a whole number", [{ from: 1.5, to: 1.5, insert: "x" }]],
		["infinite", [{ from: 0, to: Number.POSITIVE_INFINITY, insert: "" }]],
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

	it.each([
		["splits a pair", "a\u{1F600}b", [{ from: 2, to: 2, insert: "x" }]],
		["takes half a pair", "a\u{1F600}b", [{ from: 1, to: 2, insert: "" }]],
		["starts inside a pair", "a\u{1F600}b", [{ from: 2, to: 3, insert: "" }]],
		["inserts a lone surrogate", "abc", [{ from: 1, to: 1, insert: "\uD83D" }]],
	])(
		"refuses an edit that %s, which brings in text that isn't well formed",
		(_name, source, changes) => {
			// As JSON, which escapes a lone surrogate, so a failure can be reported at all.
			expect(JSON.stringify(applyChanges(source, changes))).toBe(
				JSON.stringify({ ok: false, reason: "invalid" }),
			);
		},
	);

	it("takes an ordinary edit to a source seeded with a lone surrogate, away from it", () => {
		// As JSON, which escapes a lone surrogate, so a failure can be reported at all.
		expect(JSON.stringify(applyChanges("x\uD83Dyz", [{ from: 3, to: 3, insert: "!" }]))).toBe(
			JSON.stringify({ ok: true, source: "x\uD83Dy!z" }),
		);
	});

	it("takes an edit that inserts or replaces a whole pair", () => {
		expect(applyChanges("ab", [{ from: 1, to: 1, insert: "\u{1F600}" }])).toEqual({
			ok: true,
			source: "a\u{1F600}b",
		});
		expect(applyChanges("a\u{1F600}b", [{ from: 1, to: 3, insert: "x" }])).toEqual({
			ok: true,
			source: "axb",
		});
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

	it("caps the whole source in UTF-8 bytes: one of accented letters that fills the cap takes no more", () => {
		const source = "é".repeat(MAX_ASK_BYTES / 2);
		expect(applyChanges(source, [{ from: 0, to: 1, insert: "ab" }]).ok).toBe(true);
		expect(applyChanges(source, [{ from: 0, to: 0, insert: "a" }])).toEqual({
			ok: false,
			reason: "too-large",
		});
	});
});

/**
 * Takes a token at each of `times`, from `bucket`: whether each was taken, and the bucket after.
 */
const takenAt = (bucket: Bucket, hz: number, times: ReadonlyArray<number>) => {
	let held = bucket;
	const taken: Array<boolean> = [];

	for (const now of times) {
		const took = takeToken(held, hz, now);
		held = took.bucket;
		taken.push(took.taken);
	}

	return { taken, bucket: held };
};

describe("a socket's bucket of one kind of presence frame", () => {
	it("holds a second's worth, and takes nothing past it", () => {
		const burst = takenAt(
			fullBucket(10, 0),
			10,
			Array.from({ length: 11 }, () => 0),
		);

		expect(burst.taken).toEqual([...Array.from({ length: 10 }, () => true), false]);
	});

	it("refills at its rate, continuously", () => {
		const empty = takenAt(
			fullBucket(10, 0),
			10,
			Array.from({ length: 10 }, () => 0),
		).bucket;

		expect(takenAt(empty, 10, [50, 100, 150, 250]).taken).toEqual([false, true, false, true]);
	});

	it("never drops a frame of a client that sends at its rate", () => {
		const steady = Array.from({ length: 100 }, (_each, nth) => nth * 50);

		expect(takenAt(fullBucket(20, 0), 20, steady).taken.every(Boolean)).toBe(true);
	});

	it("holds no more than a second's worth however long it waits", () => {
		const later = Array.from({ length: 21 }, () => 60_000);

		expect(takenAt(fullBucket(20, 0), 20, later).taken.filter(Boolean)).toHaveLength(20);
	});
});

describe("a socket's window of pointer and selection frames", () => {
	it("opens at the first frame, counts each until a second after it, and opens anew from then", () => {
		const first = counted(undefined, 1000);
		const second = counted(first, 1999);
		const next = counted(second, 2000);

		expect([first, second, next]).toEqual([
			{ began: 1000, count: 1 },
			{ began: 1000, count: 2 },
			{ began: 2000, count: 1 },
		]);
	});

	it("is a flood past four times the rate", () => {
		expect(flooded({ began: 0, count: 40 }, 10)).toBe(false);
		expect(flooded({ began: 0, count: 41 }, 10)).toBe(true);
	});
});
