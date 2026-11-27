// Cloudflare Images as the core's test Worker stands it in, for the core that takes pictures
// (`worker.ts`). Kept here, not in the core, so a test reads and steers the one the core is handed:
// the tests and the core run in one Worker.

/** The bytes of some text, as an image's markers are written. */
export const ascii = (text: string) => [...new TextEncoder().encode(text)];

/** The WebP the stand-in makes of every image, whatever it was. */
export const STAND_IN_WEBP = new Uint8Array([...ascii("RIFF"), 4, 0, 0, 0, ...ascii("WEBP")]);

/** What the stand-in answers of an image it doesn't name the size of from its bytes. */
const SIZE = { width: 640, height: 480 };

/** Whether `bytes` hold `marker` from `at`. */
const holds = (bytes: Uint8Array, marker: ReadonlyArray<number>, at = 0) =>
	marker.every((byte, index) => bytes[at + index] === byte);

/** An error as Images throws one: its code with it, as `ImagesError` has. */
const imagesError = (code: number, message: string) =>
	Object.assign(new Error(`IMAGES_${message}`), { code });

/**
 * What Images reads an image as, by its first bytes: a PNG's size from its header, any other
 * image's as `SIZE`, SVG as the text it is, and anything else as no image, its error 9412.
 */
const infoOf = (bytes: Uint8Array): ImageInfoResponse => {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const raster = (format: string, size = SIZE) => ({ format, fileSize: bytes.byteLength, ...size });

	if (holds(bytes, [0x89, ...ascii("PNG\r\n\u001A\n")]) && bytes.byteLength >= 24) {
		return raster("image/png", { width: view.getUint32(16), height: view.getUint32(20) });
	}

	const types: ReadonlyArray<readonly [string, ReadonlyArray<number>, number?]> = [
		["image/jpeg", [0xff, 0xd8, 0xff]],
		["image/gif", ascii("GIF8")],
		["image/webp", ascii("WEBP"), 8],
		["image/heic", ascii("ftypheic"), 4],
		["image/avif", ascii("ftypavif"), 4],
		["image/tiff", [0x49, 0x49, 0x2a, 0]],
	];

	const type = types.find(([, marker, at]) => holds(bytes, marker, at));

	if (type !== undefined) {
		return raster(type[0]);
	}

	if (holds(bytes, ascii("<svg")) || holds(bytes, ascii("<?xml"))) {
		return { format: "image/svg+xml" };
	}

	throw imagesError(9412, "INFO_ERROR 9412: Input is not an image");
};

/** What one transform was made from, and how. */
export interface Made {
	readonly from: ReadonlyArray<number>;
	readonly transforms: ReadonlyArray<ImageTransform>;
	readonly output: ImageOutputOptions;
}

/**
 * Where a test tells the stand-in to fail, `info()` or `output()`, and with what: an Images error of
 * `code`, or, with none, an error of no code, as a binding that broke rather than refused.
 */
export interface Failing {
	readonly on: "info" | "output";
	readonly code?: number;
}

/** The stand-in, what it was handed and made, what it makes, and where it fails (`Failing`). */
export interface StandIn {
	readonly binding: ImagesBinding;
	/** The bytes each `info()` was handed, in order. */
	readonly read: Array<ReadonlyArray<number>>;
	/** Each transform's input and options, in order. */
	readonly made: Array<Made>;
	/** The bytes each transform makes, whatever its input: `STAND_IN_WEBP` until a test says. */
	making: Uint8Array;
	failing: Failing | undefined;
	/** Forgets what it was handed, makes `STAND_IN_WEBP`, and fails nowhere. */
	reset(): void;
}

const bytesOf = async (stream: ReadableStream<Uint8Array>) =>
	new Uint8Array(await new Response(stream).arrayBuffer());

const failIf = (state: StandIn, on: Failing["on"]) => {
	if (state.failing?.on !== on) {
		return;
	}

	const { code } = state.failing;

	throw code === undefined
		? new Error("The stand-in broke.")
		: imagesError(code, `${on.toUpperCase()}_ERROR ${code}: The stand-in refused.`);
};

const unused = () => {
	throw new Error("The core uses Images' info and transforms alone.");
};

/** The one stand-in in this Worker, which the core that takes pictures is handed. */
export const images: StandIn = {
	binding: {
		info: async (stream) => {
			const bytes = await bytesOf(stream);
			images.read.push([...bytes]);
			failIf(images, "info");

			return infoOf(bytes);
		},
		input: (stream) => {
			const transforms: Array<ImageTransform> = [];

			const transformer: ImageTransformer = {
				transform: (transform) => {
					transforms.push(transform);

					return transformer;
				},
				draw: unused,
				output: async (output) => {
					const from = [...(await bytesOf(stream))];
					failIf(images, "output");
					images.made.push({ from, transforms, output });
					const { making } = images;

					return {
						contentType: () => output.format,
						image: () => new Response(making).body ?? new ReadableStream(),
						response: () => new Response(making),
					};
				},
			};

			return transformer;
		},
		text: unused,
		get hosted(): HostedImagesBinding {
			return unused();
		},
	},
	read: [],
	made: [],
	making: STAND_IN_WEBP,
	failing: undefined,
	reset: () => {
		images.read.length = 0;
		images.made.length = 0;
		images.making = STAND_IN_WEBP;
		images.failing = undefined;
	},
};
