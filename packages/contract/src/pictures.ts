/** A type a picture may be, with the name a refusal gives it. */
export interface PictureType {
	readonly type: string;
	readonly name: string;
}

/**
 * The types a picture may be, as Images reads them from its bytes: SVG, which can carry script,
 * isn't. AVIF is taken beside HEIC, as a HEIF photo, an iPhone's, can be read as either, and Images
 * transforms both. What Images reads an iPhone's photo as is unmeasured on the real edge: the
 * rehearsal checks one.
 */
export const PICTURE_TYPES: readonly [PictureType, ...Array<PictureType>] = [
	{ type: "image/jpeg", name: "JPEG" },
	{ type: "image/png", name: "PNG" },
	{ type: "image/webp", name: "WebP" },
	{ type: "image/gif", name: "GIF" },
	{ type: "image/heic", name: "HEIC" },
	{ type: "image/avif", name: "AVIF" },
];

/** The names of `PICTURE_TYPES`, as a refusal says them: "JPEG, PNG, WebP, GIF, HEIC or AVIF". */
export const PICTURE_TYPE_NAMES: string = new Intl.ListFormat("en-GB", {
	style: "long",
	type: "disjunction",
}).format(PICTURE_TYPES.map(({ name }) => name));

/** The largest image an upload ticket accepts, and the most a picture may be: 10 MB. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** `IMAGE_MAX_BYTES` in words, as a hint and a refusal say it: "10 MB". */
export const PICTURE_LIMIT_WORDS: string = `${IMAGE_MAX_BYTES / (1024 * 1024)} MB`;
