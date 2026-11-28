import { describe, expect, it } from "vitest";
import { bytesOf, MAX_ASK_BYTES } from "../src/sizes.ts";

describe("bytesOf", () => {
	it("measures a value as JSON in UTF-8 bytes", () => {
		expect(bytesOf("é")).toBe(4);
		expect(bytesOf({ text: "é" })).toBe(13);
	});
});

describe("MAX_ASK_BYTES", () => {
	it("is 256 KiB", () => {
		expect(MAX_ASK_BYTES).toBe(262_144);
	});
});
