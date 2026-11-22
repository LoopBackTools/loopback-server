import { describe, expect, it } from "vitest";
import { NAME_MAX, nameProblem } from "../../src/names.ts";

/**
 * The display-name rule the gate drops a name by (`jwtGate`), which a login imports from
 * `@loopbacktools/server/names` to refuse at save a name the gate would drop.
 */
describe("the display-name rule", () => {
	it("passes a name whose joiners and selectors shape what it shows", () => {
		expect(
			[
				"Ada",
				"Zo\u00EB \u00C5ngstr\u00F6m-\u0141ukasz \u674E",
				// Woman technologist: woman, ZWJ, laptop.
				"Ada \u{1F469}\u200D\u{1F4BB}",
				// Persian, whose ZWNJ keeps two letters of one word from joining.
				"\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
				// A heart chosen as emoji (VS16) and a star as text (VS15).
				"Ada \u2764\uFE0F \u2606\uFE0E",
			].filter((name) => nameProblem(name) !== undefined),
		).toEqual([]);
	});

	it("finds a control, or any character that shows nothing but those four", () => {
		expect(
			[
				"Ada\u0007",
				"Ada\u0085",
				"Ada\u200B",
				"Ada\u200E",
				"Ada\u200F",
				"\u202Eevil",
				"Ada\u2067 admin",
				"Ada\u00AD",
				"Ada\u2060",
				"Ada\uFEFF",
				"\u3164",
				"Ada\u115F",
				"Ada\u1160",
				"Ada\u{E0041}",
				"Ada\uFE00",
			].filter((name) => nameProblem(name) !== "unshown"),
		).toEqual([]);
	});

	it("holds a name to a hundred code points", () => {
		expect(NAME_MAX).toBe(100);
		expect(nameProblem("a".repeat(100))).toBeUndefined();
		expect(nameProblem("\u{1F600}".repeat(100))).toBeUndefined();
		expect(nameProblem("a".repeat(101))).toBe("tooLong");
		expect(nameProblem("\u{1F600}".repeat(101))).toBe("tooLong");
	});

	it("calls a name blank when nothing visible is left once whitespace and the four kept invisibles go", () => {
		expect(
			[
				"",
				"   ",
				"\u200D",
				"\u200C",
				" \uFE0F ",
				"\u200D\u200C\uFE0E\uFE0F",
				"\u00A0 \u2003",
			].filter((name) => nameProblem(name) !== "blank"),
		).toEqual([]);
	});

	it("names the reason first that holds: unshown, then too long, then blank", () => {
		// Unshown and too long.
		expect(nameProblem("a".repeat(101) + "\u200B")).toBe("unshown");
		// Unshown and blank.
		expect(nameProblem(" \u200B ")).toBe("unshown");
		// Too long and blank: a hundred and one joiners.
		expect(nameProblem("\u200D".repeat(101))).toBe("tooLong");
	});
});
