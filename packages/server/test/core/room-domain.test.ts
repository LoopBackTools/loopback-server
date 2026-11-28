import { describe, expect, it } from "@effect/vitest";
import { MAX_ASK_BYTES } from "../../src/core/domain/ask.ts";
import { MAX_EDIT_INSERT_BYTES } from "@loopbacktools/contract/room";
import { applyChanges } from "../../src/core/domain/room.ts";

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
