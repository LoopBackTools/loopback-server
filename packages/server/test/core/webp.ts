// WebPs built chunk by chunk, for the core's filter of their metadata (`withoutMetadata`) and for
// what Images' stand-in makes (`images.ts`).
import { ascii } from "./images.ts";

/** A number as the four bytes RIFF writes a size in: little-endian. */
export const size32 = (value: number) => {
	const bytes = new Uint8Array(4);
	new DataView(bytes.buffer).setUint32(0, value, true);

	return [...bytes];
};

/** A chunk: its type, the size of its data, and the data, with a byte of padding if it is odd. */
export const chunk = (type: string, data: ReadonlyArray<number>) => [
	...ascii(type),
	...size32(data.length),
	...data,
	...(data.length % 2 === 1 ? [0] : []),
];

/** A WebP of these chunks, its RIFF size what follows it. */
export const webp = (...chunks: ReadonlyArray<ReadonlyArray<number>>) => {
	const data = [...ascii("WEBP"), ...chunks.flat()];

	return new Uint8Array([...ascii("RIFF"), ...size32(data.length), ...data]);
};

/** `VP8X`'s flags: an ICC profile, alpha, EXIF and XMP. */
export const ICC = 0x20;
export const ALPHA = 0x10;
export const EXIF = 0x08;
export const XMP = 0x04;

/** A `VP8X` chunk with these flags, for a canvas of 256 × 256. */
export const vp8x = (flags: number) => chunk("VP8X", [flags, 0, 0, 0, 255, 0, 0, 255, 0, 0]);

/** A lossy frame's chunk, of some bytes. */
export const VP8 = chunk("VP8 ", [0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0, 1, 0, 1]);

/** An `EXIF` chunk holding a GPS position, of an odd length, so padded. */
export const EXIF_CHUNK = chunk("EXIF", [...ascii("Exif\0\0MM\0*GPS 51.5N 0.12W")]);

/** An `XMP ` chunk holding a GPS position. */
export const XMP_CHUNK = chunk("XMP ", [
	...ascii("<x:xmpmeta><exif:GPSLatitude>51,30N</exif:GPSLatitude></x:xmpmeta>"),
]);
