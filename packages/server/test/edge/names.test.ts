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
				// Characters that draw a blank without being default-ignorable.
				"\u2800",
				"\u2800\u2800 ",
				"\u303F",
				"\u{16FE4}",
				"\u2D7F",
				"\u{1D159}",
				"\uFFF9\uFFFA\uFFFB",
				"\u{13430}\u{1343F}",
				"\u2800\u200D\u303F",
			].filter((name) => nameProblem(name) !== "blank"),
		).toEqual([]);
	});

	it("calls a name of the Egyptian hieroglyph blanks, which draw whitespace, blank", () => {
		// U+13441 full blank and U+13442 half blank: "rendered as whitespace" (Unicode 17.0, 11.4.4).
		expect(
			[
				"\u{13441}",
				"\u{13442}",
				"\u{13441}\u{13442}\u{13441}",
				" \u{13442} ",
				"\u2800\u{13441}",
				"\u{13441}\u{13440}\u{13447}",
			].filter((name) => nameProblem(name) !== "blank"),
		).toEqual([]);
	});

	it("calls a name of Egyptian hieroglyph marks that draw nothing on their own blank", () => {
		// The mirror mark, U+13440, and the damage modifiers, U+13447 to U+13455: combining marks with
		// no glyph of their own, which aren't default-ignorable.
		const first = "\u{13447}".codePointAt(0) ?? 0;
		const last = "\u{13455}".codePointAt(0) ?? 0;

		const damage = Array.from({ length: last - first + 1 }, (_, index) =>
			String.fromCodePoint(first + index),
		);

		expect(
			[
				"\u{13440}",
				"\u{13440}\u{13440}",
				damage.join(""),
				" \u{13440}\u{13447}\u{13455} ",
				"\u2800\u{13440}\u{13430}",
				...damage,
			].filter((name) => nameProblem(name) !== "blank"),
		).toEqual([]);
	});

	it("keeps the Egyptian hieroglyph lost signs beside those marks: they draw shaded boxes", () => {
		// The lost signs, U+13443 to U+13446, are drawn as shaded squares or rectangles; U+13456 is no
		// character yet.
		const lost = "\u{13443}".codePointAt(0) ?? 0;

		expect(
			[
				...Array.from({ length: 4 }, (_, index) => String.fromCodePoint(lost + index)),
				"\u{13456}",
				"\u{13460}",
			].filter((name) => nameProblem(name) !== undefined),
		).toEqual([]);
	});

	it("shows a name that holds a blank character beside visible ones", () => {
		expect(
			[
				"A\u2800da",
				"\u2800Ada",
				"Ada\u2800",
				"A\u303Fda",
				"A\u{16FE4}da",
				"\u2800\u{1F600}",
				"A\u{13440}da",
				"A\u{13441}da",
				"\u{13442}Ada",
				"A\u{13447}\u{13455}da",
				"\u{13440}Ada",
			].filter((name) => nameProblem(name) !== undefined),
		).toEqual([]);
	});

	it("calls the blank characters that are default-ignorable unshown, not blank", () => {
		expect(
			["\u3164", "\uFFA0", "\u115F", "\u1160", "\u2800\u3164"].filter(
				(name) => nameProblem(name) !== "unshown",
			),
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
