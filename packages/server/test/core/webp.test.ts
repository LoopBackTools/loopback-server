import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { withoutMetadata } from "../../src/core/domain/webp.ts";
import { ascii } from "./images.ts";
import {
	ALPHA,
	chunk,
	EXIF,
	EXIF_CHUNK,
	ICC,
	size32,
	VP8,
	vp8x,
	webp,
	XMP,
	XMP_CHUNK,
} from "./webp.ts";

/**
 * The WebP the core stores is only what Images made, without the chunks that could say where a photo
 * was taken: whatever Images keeps of an image's metadata, its `EXIF` and `XMP ` chunks are dropped,
 * `VP8X`'s flags for them cleared and the RIFF size made what is left's. Bytes that aren't one whole
 * WebP container are refused, rather than stored as they are.
 */

/** An ICC profile's chunk, of an odd length, so padded. */
const ICCP = chunk("ICCP", [1, 2, 3]);

/** RIFF of form WEBP holding these bytes after `WEBP`, its RIFF size theirs. */
const holding = (bytes: ReadonlyArray<number>) =>
	new Uint8Array([...ascii("RIFF"), ...size32(bytes.length + 4), ...ascii("WEBP"), ...bytes]);

/** The RIFF size a WebP's header says, and the size of what follows it. */
const sizes = (bytes: Uint8Array) => ({
	says: new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true),
	is: bytes.byteLength - 8,
});

describe("a WebP, without its metadata", () => {
	it("drops its EXIF and XMP chunks, clears VP8X's flags for them, and sizes the RIFF to what is left", () => {
		const made = webp(vp8x(ICC | ALPHA | EXIF | XMP), ICCP, VP8, EXIF_CHUNK, XMP_CHUNK);

		const stripped = Option.getOrThrow(withoutMetadata(made));

		expect([...stripped]).toEqual([...webp(vp8x(ICC | ALPHA), ICCP, VP8)]);
		expect(sizes(stripped)).toEqual({ says: stripped.byteLength - 8, is: stripped.byteLength - 8 });
		expect(sizes(stripped).says).toBeLessThan(sizes(made).says);
		expect(stripped[20]).toBe(ICC | ALPHA);
		// The bytes that told where the photo was are gone.
		expect(new TextDecoder().decode(stripped)).not.toMatch(/GPS|EXIF|XMP/);
	});

	it("drops EXIF and XMP chunks wherever they are, the VP8X's flags cleared even where it said none", () => {
		const made = webp(vp8x(EXIF), EXIF_CHUNK, VP8, XMP_CHUNK, EXIF_CHUNK);

		expect([...Option.getOrThrow(withoutMetadata(made))]).toEqual([...webp(vp8x(0), VP8)]);
	});

	it("leaves a plain VP8 WebP as it was, and one of a VP8X with no metadata", () => {
		for (const plain of [webp(VP8), webp(vp8x(ALPHA), VP8), webp(chunk("VP8L", [0x2f, 1, 2]))]) {
			expect([...Option.getOrThrow(withoutMetadata(plain))]).toEqual([...plain]);
		}
	});

	it("leaves a WebP that is only a view of a larger buffer as it was", () => {
		const plain = webp(VP8);
		const larger = new Uint8Array([9, 9, 9, ...plain, 9]);

		expect([
			...Option.getOrThrow(withoutMetadata(larger.subarray(3, 3 + plain.byteLength))),
		]).toEqual([...plain]);
	});

	it("refuses what isn't one whole WebP container", () => {
		const whole = webp(VP8);

		/** `whole` with its RIFF size said as `size`. */
		const sized = (size: number) =>
			new Uint8Array([...whole.subarray(0, 4), ...size32(size), ...whole.subarray(8)]);

		const refused = {
			"no bytes": new Uint8Array(),
			"a header cut short": whole.subarray(0, 11),
			"not RIFF": new Uint8Array([...ascii("RIFX"), ...whole.subarray(4)]),
			"not of form WEBP": new Uint8Array([
				...whole.subarray(0, 8),
				...ascii("WAVE"),
				...whole.subarray(12),
			]),
			"a RIFF size past its end": sized(whole.byteLength - 8 + 2),
			"a RIFF size short of its end": sized(whole.byteLength - 8 - 2),
			"a chunk's header cut short": holding([...VP8, ...ascii("EXI")]),
			"a chunk running past its end": holding([...ascii("VP8 "), ...size32(64), 1, 2, 3, 4]),
			"an odd chunk with no padding": holding([...ascii("EXIF"), ...size32(3), 1, 2, 3]),
			"a VP8X of other than 10 bytes": holding([
				...chunk("VP8X", [EXIF, 0, 0, 0, 0, 0, 0, 0]),
				...VP8,
			]),
		};

		for (const [what, bytes] of Object.entries(refused)) {
			expect(Option.isNone(withoutMetadata(bytes)), what).toBe(true);
		}
	});
});
