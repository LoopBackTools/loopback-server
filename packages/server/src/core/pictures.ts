import {
	IMAGE_MAX_BYTES,
	PICTURE_LIMIT_WORDS,
	PICTURE_TYPE_NAMES,
	PICTURE_TYPES,
} from "@loopbacktools/contract";
import { Data, Effect, Option, Predicate } from "effect";
import { SafeMessage } from "../log/index.ts";
import { withoutMetadata } from "./domain/webp.ts";
import { Files, filesOf } from "./files.ts";
import { refusal } from "./inbox.ts";
import type { Answer, FileAnswer, PictureChanged, PictureHolder } from "../rpc/types.ts";
import { NO_READER, Spaces } from "./spaces.ts";
import type { StoreAccess } from "./spaces.ts";

/**
 * Each holder's picture, the workspace's and each of its people's, kept in the core's own bucket
 * with the files of the store that holds it, at `spaces/<ref>/pictures/<id>.webp`: erasing that
 * store's files takes its picture too, as a person's removal erases theirs, and the workspace's
 * erasure its own and those of the people it registered. A holder's picture is the one its host
 * names. Storing one leaves the holder's others as they were, and once the host has recorded its id
 * it keeps it, which deletes those stored before it, so a host that fails to record a new picture
 * still serves the one it named. A host that copies a picture names, as it keeps the copy, the one it
 * read as the holder's when it began, so the keep deletes nothing once they have taken another since.
 * A picture is read from under its holder's own ref alone, so its address is its key: an id read as
 * another holder's is no picture. What is stored is only ever what the core made with Cloudflare
 * Images: one small WebP of the image it was handed, whose type and size it read from the bytes, with
 * no EXIF or XMP.
 */

/** A picture's id: 128 random bits in base64url, unpadded, which the host picks. */
const PICTURE_ID = /^[A-Za-z0-9_-]{22}$/;

/** Whether a value is shaped like a picture's id: exactly 22 base64url characters. */
export const isPictureId = (value: string): boolean => PICTURE_ID.test(value);

/** Where every picture a store's holder has lives, under its ref. */
export const picturesOf = (ref: string) => `${filesOf(ref)}pictures/`;

/** Where one picture lives. */
export const pictureKey = (ref: string, id: string) => `${picturesOf(ref)}${id}.webp`;

/**
 * What is wrong with a holder a host sent that isn't one, the workspace or a person named by an id of
 * some text: the host's bug, in fixed text, answered `CallInvalid` before anything of anyone's is read
 * or removed for it. It is read, not trusted, as RPC hands over whatever the host sent: a holder of
 * another shape would otherwise name pictures it never meant, the workspace's among them.
 */
export const holderBug = (holder: PictureHolder): string | undefined => {
	const sent: unknown = holder;

	const isOne =
		Predicate.isObject(sent) &&
		(sent["kind"] === "workspace" ||
			(sent["kind"] === "person" && Predicate.isString(sent["person"]) && sent["person"] !== ""));

	return isOne ? undefined : "A picture's holder is the workspace or a person named by their id.";
};

/** What is wrong with an id a host sent that isn't shaped like one (`isPictureId`): the host's bug. */
const idBug = (id: string) =>
	isPictureId(id) ? undefined : "A picture's id is 22 base64url characters, which the host picks.";

/**
 * What is wrong with the picture a host names as held, when it isn't none (`null`) or an id shaped
 * like one: the host's bug. It is read, not trusted, as RPC hands over whatever the host sent.
 */
const heldBug = (held: string | null | undefined) => {
	const sent: unknown = held;

	return sent === undefined || sent === null || (Predicate.isString(sent) && isPictureId(sent))
		? undefined
		: "The picture a keep names as held is null or an id of 22 base64url characters.";
};

/**
 * What is wrong with the pictures a host vouches for as its own strays, when it names them other than
 * as ids in an array, or beside no picture it holds, which leaves nothing for them to stand beside, or
 * names among them the picture it keeps or the one it holds, neither of them a stray of its own: the
 * host's bug. It is read, not trusted, as RPC hands over whatever the host sent.
 */
const ownBug = (
	id: string,
	held: string | null | undefined,
	own: ReadonlyArray<string> | undefined,
) => {
	const sent: unknown = own;

	if (sent === undefined) {
		return undefined;
	}

	if (
		!Array.isArray(sent) ||
		!sent.every((each) => Predicate.isString(each) && isPictureId(each))
	) {
		return "The pictures a keep names as its own are ids of 22 base64url characters, in an array.";
	}

	if (held === undefined) {
		return "A keep names pictures as its own only beside the one it holds.";
	}

	return sent.includes(id) || (held !== null && sent.includes(held))
		? "A keep names as its own neither the picture it keeps nor the one it holds."
		: undefined;
};

/**
 * What is wrong with a keep no host should send, as the host's bug, in fixed text: one for a holder
 * that isn't one (`holderBug`), of an id not shaped like one, naming as held what is neither none nor
 * an id (`heldBug`), or naming its own strays other than as ids, beside nothing held, or with the
 * picture kept or the one held among them (`ownBug`). Answered `CallInvalid`, before anything of
 * anyone's is removed for it.
 */
export const keepBug = (
	holder: PictureHolder,
	id: string,
	held?: string | null,
	own?: ReadonlyArray<string>,
): string | undefined => holderBug(holder) ?? idBug(id) ?? heldBug(held) ?? ownBug(id, held, own);

/**
 * Lets go of a body the core won't read, so the stream the host is sending it from ends instead of
 * hanging. A body already spent, or gone, has nothing to let go.
 */
const letGo = (body: ReadableStream<Uint8Array>) => body.cancel().catch(() => {});

/**
 * What is wrong with a picture to store that no host should send, as the host's bug, in fixed text:
 * one for a holder that isn't one (`holderBug`), at an id not shaped like one, or with a length that
 * isn't a whole number of bytes. The body is let go first, and nothing is read or stored: answered
 * `CallInvalid`.
 */
export const pictureBug = async (
	holder: PictureHolder,
	id: string,
	body: ReadableStream<Uint8Array>,
	length: number,
): Promise<string | undefined> => {
	const bug =
		holderBug(holder) ??
		idBug(id) ??
		(Number.isSafeInteger(length) && length >= 0
			? undefined
			: "A picture's length is a whole number of bytes.");

	if (bug !== undefined) {
		await letGo(body);
	}

	return bug;
};

/** The ref of the store a holder's pictures are kept with: the workspace's, or the person's in it. */
const refOf = (spaces: StoreAccess, space: string, holder: PictureHolder) =>
	holder.kind === "workspace" ? spaces.refOf(space) : spaces.refOf(space, holder.person);

/** A picture's bytes, if the holder whose store's ref this is has it. */
export const read = Effect.fn("Pictures.read")(function* (ref: string, id: string) {
	return yield* (yield* Files).get(pictureKey(ref, id));
});

/**
 * The number of the last removal of a picture's holder, for the picture to note (`FileNotes.removal`):
 * the workspace's store tells it, as a person may have a picture before they have a store. Someone
 * being removed has none there, so theirs goes with that removal, as 0 does with any. The workspace's
 * own notes none.
 */
const removalOf = Effect.fnUntraced(function* (space: string, holder: PictureHolder) {
	if (holder.kind === "workspace") {
		return undefined;
	}

	const { person } = holder;
	const { epochs } = yield* (yield* Spaces).workspace(space, NO_READER).sharingWith([person]);

	return epochs[person] ?? 0;
});

/** Bytes as a stream of one chunk, which leaves them as they are: a byte stream would take them. */
const streamOf = (bytes: Uint8Array) =>
	new ReadableStream<Uint8Array>({
		start: (controller) => {
			controller.enqueue(bytes);
			controller.close();
		},
	});

/**
 * Stores a picture the core made, WebP, for the holder whose store's ref this is, if none is stored
 * at `id`: an id names one stored picture for good, so a second store of it leaves the first, and
 * its R2 time, which `keepPicture` anchors on, as it was.
 */
export const put = Effect.fn("Pictures.put")(function* (
	ref: string,
	id: string,
	bytes: Uint8Array,
	removal?: number,
) {
	yield* (yield* Files).putOnce(pictureKey(ref, id), bytes, {
		contentType: "image/webp",
		...(removal !== undefined && { removal }),
	});
});

/** The id of the holder's picture whose key this is, under their ref. */
const idOf = (ref: string, key: string) => key.slice(picturesOf(ref).length).replace(/\.webp$/, "");

/**
 * Deletes every picture the holder has that was stored before the one of `id`, if that one is there,
 * and none if it isn't. Two keeps for one holder that race, each reading when its own picture was
 * stored before either deletes, so end with the later, or with both when R2 stored them the same
 * millisecond, and never with none; the next keep deletes whichever of them is left before it.
 *
 * With `held`, the picture the host read as the holder's, or `null` for none, it goes ahead only if
 * that is still the newest they have apart from `id` and `own`, the host's own strays it vouches for
 * (`Files.deleteBeforeIfHeld`), which it then deletes too, with `held` unless it is `id`, wherever
 * they were stored, and otherwise deletes nothing, `held` included, and answers the id of the newest
 * of the rest: a picture stored after the host read it is one taken since, which no keep of another
 * may delete. Without it, it always goes ahead.
 */
export const keep = Effect.fn("Pictures.keep")(function* (
	ref: string,
	id: string,
	held?: string | null,
	own: ReadonlyArray<string> = [],
) {
	const files = yield* Files;

	if (held === undefined) {
		yield* files.deleteBefore(picturesOf(ref), pictureKey(ref, id));

		return Option.none<string>();
	}

	const newest = yield* files.deleteBeforeIfHeld(
		picturesOf(ref),
		pictureKey(ref, id),
		held === null ? null : pictureKey(ref, held),
		own.map((stray) => pictureKey(ref, stray)),
	);

	return Option.map(newest, (key) => idOf(ref, key));
});

/** Deletes every picture the holder has. */
export const removeAll = Effect.fn("Pictures.removeAll")(function* (ref: string) {
	yield* (yield* Files).deleteUnder(picturesOf(ref));
});

/** What a picture that isn't there is answered, whichever way it isn't. */
const noPicture = () => refusal(404, "not_found", "No such picture.");

/**
 * A holder's picture, by its id (`CoreCalls.readPicture`). The address is one anyone can type, so an
 * id not shaped like one is no picture, as is one under no file of the holder's own.
 */
export const readPicture = Effect.fn("Pictures.readPicture")(function* (
	space: string,
	holder: PictureHolder,
	id: string,
) {
	if (!isPictureId(id)) {
		return noPicture();
	}

	const body = yield* read(refOf(yield* Spaces, space, holder), id);

	if (Option.isNone(body)) {
		return noPicture();
	}

	const found: FileAnswer = { status: 200, contentType: "image/webp", body: body.value };

	return found;
});

/**
 * What a keep is answered when the holder's picture changed after the host read it as held, naming
 * the newest they have apart from the one kept.
 */
const changed = (newest: string): PictureChanged => {
	const refused = refusal(
		409,
		"picture.changed",
		"The picture changed while this one was on its way, so it wasn't kept.",
	);

	return { ...refused, body: { ...refused.body, newest } };
};

/**
 * Keeps one of a holder's pictures, by its id (`CoreCalls.keepPicture`): deletes every picture they
 * have that was stored before it, which a host does once it has recorded the id, so until then the
 * picture it named before is still there to serve. Naming the picture it read as `held`, the host
 * has it refused as 409 `picture.changed`, deleting nothing, once the holder has a newer one but the
 * strays it vouches for as its own (`own`), and the refusal names the newest of them; a keep that
 * goes ahead deletes those strays and the picture held too, wherever they were stored, but never
 * the one kept.
 */
export const keepPicture = Effect.fn("Pictures.keepPicture")(function* (
	space: string,
	holder: PictureHolder,
	id: string,
	held?: string | null,
	own?: ReadonlyArray<string>,
) {
	const newest = yield* keep(refOf(yield* Spaces, space, holder), id, held, own);

	return Option.match(newest, { onNone: () => undefined, onSome: changed });
});

/** Deletes every picture a holder has (`CoreCalls.removePicture`). */
export const removePicture = Effect.fn("Pictures.removePicture")(function* (
	space: string,
	holder: PictureHolder,
) {
	yield* removeAll(refOf(yield* Spaces, space, holder));
});

/** The types a picture may be, from the contract's list. */
const PICTURE_TYPE_SET: ReadonlySet<string> = new Set(PICTURE_TYPES.map(({ type }) => type));

/** The most an image may be a side, and in all, to be made a picture: Images' own limits. */
const MAX_SIDE = 12_000;
const MAX_PIXELS = 100_000_000;

/**
 * The side of the one square picture kept: the largest place a picture shows is a 52px tile, 156
 * pixels on a screen of three to each, so 256 is sharp on every screen.
 */
const SIDE = 256;

/** Images' code for a transform it won't make as the account's transforms are spent for the month. */
const TRANSFORMS_SPENT = 9422;

const tooLarge = () =>
	refusal(413, "picture.too_large", `A picture may be up to ${PICTURE_LIMIT_WORDS}.`);

const unavailable = () =>
	refusal(
		501,
		"picture.unavailable",
		"This Loopback has no Images binding, so it can't take pictures.",
	);

const notWhole = () =>
	refusal(422, "picture.unreadable", "The picture didn't arrive whole. Try uploading it again.");

const unreadable = () =>
	refusal(422, "picture.unreadable", "This image can't be read. Try another one.");

const wrongType = () =>
	refusal(415, "picture.type", `A picture must be a ${PICTURE_TYPE_NAMES} image.`);

const overDimensions = () =>
	refusal(
		422,
		"picture.dimensions",
		"A picture may be at most 12,000 pixels a side and 100 megapixels.",
	);

const spent = () => refusal(503, "picture.limit", "This month's picture limit is reached.");

/** Images refusing an image or a transform, by its code, as `ImagesError` carries one. */
class ImagesRefused extends Data.TaggedError("ImagesRefused")<{ readonly code: number }> {}

/**
 * Images' binding throwing what isn't its error, a refusal with a code: a binding that broke, which
 * nothing the sender sent caused, so it dies. Its message is fixed text, whatever was thrown, and
 * what was, its `cause`, is read by its type alone.
 */
class ImagesBroke extends Data.TaggedError("ImagesBroke")<{ readonly cause: unknown }> {
	static readonly [SafeMessage] = "Cloudflare Images' binding failed.";

	override get message(): string {
		return ImagesBroke[SafeMessage];
	}
}

/** The code of an error Images threw, as `ImagesError` carries one, or none for anything else. */
const imagesCode = (cause: unknown) =>
	Predicate.isError(cause) && Predicate.hasProperty(cause, "code") && Predicate.isNumber(cause.code)
		? cause.code
		: undefined;

/** One call of Images' binding: what it refuses fails as `ImagesRefused`, and anything else dies. */
const asked = <A>(call: () => Promise<A>) =>
	Effect.tryPromise({
		try: call,
		catch: (cause) => {
			const code = imagesCode(cause);

			return code === undefined ? new ImagesBroke({ cause }) : new ImagesRefused({ code });
		},
	}).pipe(Effect.catchTag("ImagesBroke", (broke) => Effect.die(broke)));

/** What a store is answered once a picture is stored at `id`, by it or by a store before it. */
const taken = (id: string): Answer<201, { readonly id: string }> => ({ status: 201, body: { id } });

/**
 * A body's bytes, if it is exactly `length` long, or none for one that ends short or runs past: read
 * through a stream of that length, which refuses either, letting go of a body that runs past.
 */
const bytesOf = (body: ReadableStream<Uint8Array>, length: number) =>
	Effect.promise(() =>
		new Response(body.pipeThrough(new FixedLengthStream(length))).arrayBuffer().then(
			(bytes) => Option.some(new Uint8Array(bytes)),
			() => Option.none(),
		),
	);

/**
 * Stores a holder's picture (`CoreCalls.setPicture`, once `pictureBug` passed it): what the core
 * makes of an image, with `images`, the core's Images binding where it has one, in these steps, each
 * refusal leaving the holder's pictures as they were:
 * - a length over 10 MB, and a core with no binding, are refused before a byte is read, and the
 *   body let go;
 * - an id the holder has a picture at is answered 201 at once, as the store that put it there was,
 *   before a byte is read, and the body let go: an id names one stored picture for good (`put`), so
 *   a copy delivered again, or stored again as a host converges, costs no read and no transform;
 * - the number of a person's last removal is read, for the picture to note (`removalOf`);
 * - the body is read to its bytes, at most the 10 MB `length` allows, and refused unless it is
 *   exactly that long;
 * - Images reads their type and size from them, and only those a picture may be pass;
 * - Images makes one WebP of the first frame, 256px square, cropped around a face for a person's
 *   and around what draws the eye for the workspace's;
 * - its `EXIF` and `XMP ` chunks are taken out (`withoutMetadata`), and a WebP that isn't one
 *   whole container is refused as unreadable;
 * - what is left is stored at `id` beside the holder's other pictures, every one left as it was
 *   until the host keeps this one (`keepPicture`). A picture id is stored once: a second store of
 *   it that raced the first past the check above leaves the first, whatever body it has, and
 *   answers 201 as the first did.
 *
 * Each of Images' calls is handed its own stream of the bytes, read once. Images refusing either,
 * with the code that says the month's transforms are spent, is 503 `picture.limit`, and with any
 * other, 422 `picture.unreadable`.
 */
export const setPicture = Effect.fn("Pictures.setPicture")(
	function* (
		space: string,
		holder: PictureHolder,
		id: string,
		body: ReadableStream<Uint8Array>,
		length: number,
		images: ImagesBinding | undefined,
	) {
		let reading = false;
		yield* Effect.addFinalizer(() => (reading ? Effect.void : Effect.promise(() => letGo(body))));

		if (length > IMAGE_MAX_BYTES) {
			return tooLarge();
		}

		if (images === undefined) {
			return unavailable();
		}

		const ref = refOf(yield* Spaces, space, holder);

		if (yield* (yield* Files).has(pictureKey(ref, id))) {
			return taken(id);
		}

		const removal = yield* removalOf(space, holder);

		reading = true;
		const bytes = yield* bytesOf(body, length);

		if (Option.isNone(bytes)) {
			return notWhole();
		}

		const image = bytes.value;
		const info = yield* asked(() => images.info(streamOf(image)));

		if (!("width" in info) || !PICTURE_TYPE_SET.has(info.format)) {
			return wrongType();
		}

		if (info.width > MAX_SIDE || info.height > MAX_SIDE || info.width * info.height > MAX_PIXELS) {
			return overDimensions();
		}

		const made = yield* asked(() =>
			images
				.input(streamOf(image))
				.transform({
					width: SIDE,
					height: SIDE,
					fit: "cover",
					gravity: holder.kind === "person" ? "face" : "auto",
				})
				.output({ format: "image/webp", anim: false }),
		);

		// Small, so read whole: a put of a stream needs its length.
		const webp = yield* Effect.promise(
			async () => new Uint8Array(await new Response(made.image()).arrayBuffer()),
		);

		// Whatever Images kept of the image's metadata, a photo's EXIF can say where it was taken.
		const picture = withoutMetadata(webp);

		if (Option.isNone(picture)) {
			return unreadable();
		}

		yield* put(ref, id, picture.value, removal);

		return taken(id);
	},
	// The body is let go as the call's scope closes, before its refusal is answered.
	Effect.scoped,
	Effect.catchTag("ImagesRefused", ({ code }) =>
		Effect.succeed(code === TRANSFORMS_SPENT ? spent() : unreadable()),
	),
);
