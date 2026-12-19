import { describe, expect, it } from "vitest";
import { fields, hex } from "../../src/domain/bytes.ts";
import { vectors } from "./vectors.ts";

describe("what is hashed or signed", () => {
	it.each(vectors.fields)(
		"is the same bytes as the shared values: $values",
		({ values, bytes }) => {
			const [label, ...rest] = values;

			expect(hex(fields(label, ...rest.map((value) => value ?? undefined)))).toBe(bytes);
		},
	);

	it("writes an absent field as four zero bytes", () => {
		expect(hex(fields("a", undefined))).toBe("000000016100000000");
	});

	it("changes when a byte moves from one field to the next", () => {
		expect(hex(fields("label", "ab", "c"))).not.toBe(hex(fields("label", "a", "bc")));
	});

	it("is text as it came: a letter in one character and in two are two texts", () => {
		expect(hex(fields("l", "\u00e9"))).toBe("000000016c00000002c3a9");
		expect(hex(fields("l", "e\u0301"))).toBe("000000016c0000000365cc81");
	});
});
