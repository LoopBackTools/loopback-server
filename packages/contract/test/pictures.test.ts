import { describe, expect, it } from "vitest";
import {
	IMAGE_MAX_BYTES,
	PICTURE_LIMIT_WORDS,
	PICTURE_TYPE_NAMES,
	PICTURE_TYPES,
} from "../src/index.ts";

describe("the types a picture may be", () => {
	it("names them as a refusal says them", () => {
		expect(PICTURE_TYPE_NAMES).toBe("JPEG, PNG, WebP, GIF, HEIC or AVIF");
	});

	it("lists each type beside its name, AVIF beside HEIC and SVG left out", () => {
		expect(PICTURE_TYPES.map(({ type }) => type)).toEqual([
			"image/jpeg",
			"image/png",
			"image/webp",
			"image/gif",
			"image/heic",
			"image/avif",
		]);
	});

	it("says the most a picture may be in words written from the byte count", () => {
		expect(IMAGE_MAX_BYTES).toBe(10 * 1024 * 1024);
		expect(PICTURE_LIMIT_WORDS).toBe("10 MB");
	});
});
