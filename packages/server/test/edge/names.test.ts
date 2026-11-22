import { describe, expect, it } from "vitest";
import { holdsUnshown, NAME_MAX } from "../../src/names.ts";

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
			].filter((name) => holdsUnshown(name)),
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
			].filter((name) => !holdsUnshown(name)),
		).toEqual([]);
	});

	it("holds a name to a hundred code points", () => {
		expect(NAME_MAX).toBe(100);
	});
});
