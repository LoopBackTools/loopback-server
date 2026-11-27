import { Effect, Option, Predicate } from "effect";
import { Files, filesOf } from "./files.ts";
import { refusal } from "./inbox.ts";
import type { FileAnswer, PictureHolder } from "../rpc.ts";
import { Spaces } from "./spaces.ts";
import type { StoreAccess } from "./spaces.ts";

/**
 * Each holder's picture, the workspace's and each of its people's, kept in the core's own bucket
 * with the files of the store that holds it, at `spaces/<ref>/pictures/<id>.webp`: erasing that
 * store's files, as the workspace's erasure and a person's removal do, takes its picture too. A
 * holder has one picture, the last stored, and storing it deletes their others. A picture is read
 * from under its holder's own ref alone, so its address is its key: an id read as another holder's
 * is no picture.
 */

/** A picture's id: 128 random bits in base64url, unpadded, which the platform picks. */
const PICTURE_ID = /^[A-Za-z0-9_-]{22}$/;

/** Whether a value is shaped like a picture's id: exactly 22 base64url characters. */
export const isPictureId = (value: string): boolean => PICTURE_ID.test(value);

/** Where every picture a store's holder has lives, under its ref. */
export const picturesOf = (ref: string) => `${filesOf(ref)}pictures/`;

/** Where one picture lives. */
export const pictureKey = (ref: string, id: string) => `${picturesOf(ref)}${id}.webp`;

/**
 * Throws a holder a host sent that isn't one, the workspace or a person named by an id of some text,
 * as the host's bug, a `TypeError`, before anything of anyone's is read, stored or removed for it.
 * It is read, not trusted, as RPC hands over whatever the host sent: a holder of another shape would
 * otherwise name pictures it never meant, the workspace's among them.
 */
export const checkHolder = (holder: PictureHolder): void => {
	const sent: unknown = holder;

	const isOne =
		Predicate.isObject(sent) &&
		(sent["kind"] === "workspace" ||
			(sent["kind"] === "person" && Predicate.isString(sent["person"]) && sent["person"] !== ""));

	if (!isOne) {
		throw new TypeError("A picture's holder is the workspace or a person named by their id.");
	}
};

/** The ref of the store a holder's pictures are kept with: the workspace's, or the person's in it. */
const refOf = (spaces: StoreAccess, space: string, holder: PictureHolder) =>
	holder.kind === "workspace" ? spaces.refOf(space) : spaces.refOf(space, holder.person);

/** A picture's bytes, if the holder whose store's ref this is has it. */
export const read = Effect.fn("Pictures.read")(function* (ref: string, id: string) {
	return yield* (yield* Files).get(pictureKey(ref, id));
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
 * Stores a picture the core made, WebP, for the holder whose store's ref this is. Its length is its
 * bytes' own, so a put the stream refuses for its length is a defect.
 */
export const put = Effect.fn("Pictures.put")(
	function* (ref: string, id: string, bytes: Uint8Array) {
		yield* (yield* Files).put(pictureKey(ref, id), streamOf(bytes), bytes.byteLength, "image/webp");
	},
	Effect.catchTag("UploadIncomplete", (incomplete) => Effect.die(incomplete)),
);

/** Deletes every picture the holder has but the one of `id`, once that one is stored. */
export const keep = Effect.fn("Pictures.keep")(function* (ref: string, id: string) {
	yield* (yield* Files).deleteUnder(picturesOf(ref), pictureKey(ref, id));
});

/** Deletes every picture the holder has. */
export const removeAll = Effect.fn("Pictures.removeAll")(function* (ref: string) {
	yield* (yield* Files).deleteUnder(picturesOf(ref));
});

/** What a picture that isn't there is answered, whichever way it isn't. */
const noPicture = () => refusal(404, "not_found", "No such picture.");

/**
 * A holder's picture, by its id (`CoreRpc.readPicture`). The address is one anyone can type, so an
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

/** Deletes every picture a holder has (`CoreRpc.removePicture`). */
export const removePicture = Effect.fn("Pictures.removePicture")(function* (
	space: string,
	holder: PictureHolder,
) {
	yield* removeAll(refOf(yield* Spaces, space, holder));
});
