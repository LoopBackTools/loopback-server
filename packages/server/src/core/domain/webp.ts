import { Option } from "effect";

/**
 * A WebP's RIFF container, as the core reads the picture Images makes: one chunk of type `RIFF`,
 * whose data is `WEBP` and then the file's chunks. Each chunk is a four-character type, the size of
 * its data, and the data, padded with a byte to an even length.
 */

/** The bytes the container begins with: `RIFF`, its size and `WEBP`. */
const HEADER = 12;

/** The bytes a chunk begins with: its type and the size of its data. */
const CHUNK_HEADER = 8;

/** The size of a `VP8X` chunk's data, the first byte of which holds its flags. */
const VP8X_SIZE = 10;

/** The `VP8X` flags that say the file holds an `EXIF` chunk (8) and an `XMP ` chunk (4). */
const EXIF_AND_XMP_FLAGS = 0b0000_1100;

/** The chunks that can say where a picture was taken, and on what: none is kept. */
const METADATA: ReadonlySet<string> = new Set(["EXIF", "XMP "]);

/** The four characters at `at`. */
const fourCc = (bytes: Uint8Array, at: number) =>
	String.fromCodePoint(...bytes.subarray(at, at + 4));

/**
 * The chunks of a container whose header has been read, in order, each its type and its bytes with
 * their padding, or none if one doesn't end within the container or a `VP8X` isn't 10 bytes.
 */
const chunksOf = (webp: Uint8Array, view: DataView) => {
	const chunks: Array<{ readonly type: string; readonly bytes: Uint8Array }> = [];
	let at = HEADER;

	while (at < webp.byteLength) {
		if (webp.byteLength - at < CHUNK_HEADER) {
			return Option.none();
		}

		const type = fourCc(webp, at);
		const size = view.getUint32(at + 4, true);
		const end = at + CHUNK_HEADER + size + (size % 2);

		if (end > webp.byteLength || (type === "VP8X" && size !== VP8X_SIZE)) {
			return Option.none();
		}

		chunks.push({ type, bytes: webp.subarray(at, end) });
		at = end;
	}

	return Option.some(chunks);
};

/**
 * A WebP without what could say where it was taken, or on what: its `EXIF` and `XMP ` chunks
 * dropped, the flags for them in its `VP8X` chunk cleared, and its RIFF size made what is left's.
 * Every other chunk is kept as it was, in its place. Bytes that aren't one whole WebP container are
 * none: RIFF of form `WEBP` whose size is what follows it, whose chunks, each padded to an even
 * length, end where it does, and whose `VP8X`, if it has one, is 10 bytes.
 */
export const withoutMetadata = (webp: Uint8Array): Option.Option<Uint8Array> => {
	const view = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);

	if (
		webp.byteLength < HEADER ||
		fourCc(webp, 0) !== "RIFF" ||
		fourCc(webp, 8) !== "WEBP" ||
		view.getUint32(4, true) !== webp.byteLength - CHUNK_HEADER
	) {
		return Option.none();
	}

	return Option.map(chunksOf(webp, view), (chunks) => {
		const kept = chunks.filter(({ type }) => !METADATA.has(type));
		const length = kept.reduce((total, { bytes }) => total + bytes.byteLength, HEADER);
		const stripped = new Uint8Array(length);
		stripped.set(webp.subarray(0, HEADER));
		new DataView(stripped.buffer).setUint32(4, length - CHUNK_HEADER, true);
		let at = HEADER;

		for (const { type, bytes } of kept) {
			stripped.set(bytes, at);

			if (type === "VP8X") {
				stripped[at + CHUNK_HEADER] = (bytes[CHUNK_HEADER] ?? 0) & ~EXIF_AND_XMP_FLAGS;
			}

			at += bytes.byteLength;
		}

		return stripped;
	});
};
