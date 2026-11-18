import type { Ask, Block } from "@loopbacktools/contract";
import { Clock, Effect, Option } from "effect";
import { type AskRecord, blocksProblem, type Shows, toAsk, uploadsIn } from "../domain/ask.ts";
import { AskNotFound, ContentInvalid } from "../domain/errors.ts";
import { Host } from "./services.ts";
import { AskStore, UploadStore } from "./store.ts";

/**
 * What every operation on a space's asks shares: the time, finding an ask, showing it as the wire
 * has it, telling every inbox it changed, and checking the uploads it shows are held.
 */

export const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

export const findAsk = Effect.fnUntraced(function* (askId: string) {
	const store = yield* AskStore;
	const found = yield* store.find(askId);
	if (Option.isNone(found)) return yield* new AskNotFound({ askId });
	return found.value;
});

/**
 * Whether an agent polling the ask as a background task still shows as following it at `at`. The
 * lease the store holds in memory says, and the stored end when it holds none.
 */
export const followed = (host: Host["Service"], record: AskRecord, at: string) => {
	const lease = host.leases.get(record.id);
	return lease !== undefined
		? lease > Date.parse(at)
		: record.followedUntil !== null && record.followedUntil > at;
};

/**
 * Whether an agent is waiting on the ask: blocked on it over a wait socket, or polling it as a task.
 * Both are read from what survives the space hibernating: its open sockets, and its storage.
 */
const isWaiting = Effect.fnUntraced(function* (record: AskRecord) {
	const host = yield* Host;
	return host.waiters(record.id) > 0 || followed(host, record, yield* now);
});

/** The ask in its wire shape, with its thread, its owner and whether an agent is waiting on it. */
export const view = Effect.fnUntraced(function* (record: AskRecord) {
	const store = yield* AskStore;
	const host = yield* Host;
	return toAsk(record, yield* store.thread(record.id), yield* isWaiting(record), host.owner());
});

export const announce = Effect.fnUntraced(function* (type: "ask.opened" | "ask.updated", ask: Ask) {
	const host = yield* Host;
	yield* host.broadcast({ type, ask });
});

/**
 * Every upload an ask shows, in its blocks or as a picture choice, must be one this space holds, of
 * the kind what shows it takes: an image in an image block or a choice, a video in a video block.
 */
export const checkUploads = Effect.fnUntraced(function* (shown: readonly Shows[]) {
	const uploads = yield* UploadStore;
	for (const { uploadId, kind } of shown) {
		const upload = yield* uploads.find(uploadId);
		if (Option.isNone(upload) || upload.value.status !== "stored") {
			return yield* new ContentInvalid({
				reason: `No uploaded ${kind} "${uploadId}". Upload it with create_upload first.`,
			});
		}
		const held = upload.value.contentType.startsWith("video/") ? "video" : "image";
		if (held !== kind) {
			return yield* new ContentInvalid({
				reason: `"${uploadId}" is ${held === "video" ? "a video" : "an image"}: show it in ${held === "video" ? "a video" : "an image"} block.`,
			});
		}
	}
});

/**
 * What a set of blocks shows must be fit to show: every upload one this space holds, of the kind
 * its block takes, and every image's regions within it (`blocksProblem`).
 */
export const checkBlocks = Effect.fnUntraced(function* (blocks: readonly Block[]) {
	const problem = blocksProblem(blocks);
	if (problem !== undefined) return yield* new ContentInvalid({ reason: problem });
	yield* checkUploads(uploadsIn(blocks));
});
