import { Context, Data, Effect, Layer, Option, Schedule } from "effect";
import { SafeMessage } from "../log/index.ts";
import { UploadIncomplete } from "./domain/errors.ts";

/**
 * R2 failing a file's read, delete or erasure, as it does now and then under load, which is tried
 * again (`tried`) and, once its tries are spent, is a defect: nothing the client sent caused it, and
 * an R2 that keeps failing is the operator's to see. Its message is fixed text, whatever R2 said,
 * and what R2 rejected with, its `cause`, is read by its type alone.
 */
class FilesUnavailable extends Data.TaggedError("FilesUnavailable")<{
	readonly cause: unknown;
}> {
	static readonly [SafeMessage] = "R2 failed to read or delete files.";

	override get message(): string {
		return FilesUnavailable[SafeMessage];
	}
}

/**
 * Runs `attempt`, a read or a delete of R2's, or an erasure's run of them, and runs it again, up to
 * twice, backing off from 100 ms with jitter, if R2 rejects it, so that one transient error under
 * load passes. Each is safe to run again: a read changes nothing, and a delete of what is gone does
 * nothing. A failure past the last try dies, as `FilesUnavailable`.
 */
const tried = <A>(attempt: () => Promise<A>): Effect.Effect<A> =>
	Effect.tryPromise({ try: attempt, catch: (cause) => new FilesUnavailable({ cause }) }).pipe(
		Effect.retry({
			times: 2,
			schedule: Schedule.exponential("100 millis").pipe(Schedule.jittered),
		}),
		Effect.orDie,
	);

/** Uploaded images, kept in R2 under the space that holds them. */
export class Files extends Context.Service<
	Files,
	{
		/**
		 * Stores exactly `length` bytes from `body`. A body that turns out longer or shorter than it
		 * declared is refused by the stream itself, so the size limit holds whatever the client claims.
		 * R2 failing is a defect: nothing the client sent caused it. It isn't tried again, as a read
		 * or a delete is (`tried`): the body is a stream, which the try that failed has spent.
		 */
		readonly put: (
			key: string,
			body: ReadableStream<Uint8Array>,
			length: number,
			contentType: string,
		) => Effect.Effect<void, UploadIncomplete>;
		/** Reads one file, if it is there. R2 failing it is tried again, and then a defect. */
		readonly get: (key: string) => Effect.Effect<Option.Option<ReadableStream<Uint8Array>>>;
		/** Deletes one file, if it is there. R2 failing it is tried again, and then a defect. */
		readonly delete: (key: string) => Effect.Effect<void>;
		/**
		 * Deletes every file under `prefix`. Running it again finishes what a failed run left, so R2
		 * failing it is tried again, from the start, and then a defect.
		 */
		readonly deleteUnder: (prefix: string) => Effect.Effect<void>;
		/**
		 * Deletes every file under `prefix` that R2 says was uploaded before the one at `kept`, and
		 * none if nothing is there. So of puts that race under one prefix, each then keeping its own,
		 * the one uploaded last stays, in whatever order their deletes run, and none deletes another
		 * uploaded after it; one uploaded the same millisecond stays too, until a later put's delete.
		 * Running it again finishes what a failed run left, so R2 failing it is tried again, from the
		 * start, and then a defect.
		 */
		readonly deleteBefore: (prefix: string, kept: string) => Effect.Effect<void>;
		/**
		 * Deletes as `deleteBefore` does, if `held` is still the newest file under `prefix` but `kept`,
		 * and answers whether it did. It deletes nothing, and answers false, when some other file there
		 * was uploaded since `held` was, or the same millisecond, as R2 can't say which came first; with
		 * `held` null, not there, or `kept` itself, when any other file is there. So no file uploaded
		 * after `held` is deleted for `kept`, whether it was uploaded before `kept` or after. Once
		 * `held` is gone with the rest before `kept`, a second run finds nothing else there and answers
		 * true again. A file uploaded after the listing that decides is uploaded after `kept`, which
		 * the delete leaves. R2 failing it is tried again, from the start, and then a defect.
		 */
		readonly deleteBeforeIfHeld: (
			prefix: string,
			kept: string,
			held: string | null,
		) => Effect.Effect<boolean>;
		/**
		 * Deletes every file a store holds, named by its ref. Running it again finishes what a failed
		 * run left, so R2 failing it is tried again, from the start, and then a defect.
		 */
		readonly erase: (storeRef: string) => Effect.Effect<void>;
	}
>()("loopback/Files") {
	static readonly layer = (bucket: R2Bucket) =>
		Layer.succeed(
			Files,
			Files.of({
				put: Effect.fn("Files.put")(function* (
					key: string,
					body: ReadableStream<Uint8Array>,
					length: number,
					contentType: string,
				) {
					const sized = new FixedLengthStream(length);
					// A wrong length fails both the pipe and R2's put, as R2 failing does, so what the
					// body itself did decides whose fault it was.
					let seen = 0;
					let ended = false;

					const counted = body.pipeThrough(
						new TransformStream<Uint8Array, Uint8Array>({
							transform: (chunk, controller) => {
								seen += chunk.byteLength;
								controller.enqueue(chunk);
							},
							flush: () => {
								ended = true;
							},
						}),
					);

					const [stored, piped] = yield* Effect.promise(() =>
						Promise.allSettled([
							bucket.put(key, sized.readable, { httpMetadata: { contentType } }),
							counted.pipeTo(sized.writable),
						]),
					);

					if (seen > length || (ended && seen !== length)) {
						return yield* new UploadIncomplete();
					}

					if (stored.status === "rejected") {
						return yield* Effect.die(stored.reason);
					}

					if (piped.status === "rejected") {
						return yield* Effect.die(piped.reason);
					}
				}),
				get: Effect.fn("Files.get")(function* (key: string) {
					const object = yield* tried(() => bucket.get(key));

					return Option.map(Option.fromNullishOr(object), (found) => found.body);
				}),
				delete: Effect.fn("Files.delete")((key: string) => tried(() => bucket.delete(key))),
				deleteUnder: Effect.fn("Files.deleteUnder")((prefix: string) =>
					tried(() => deleteListed(bucket, prefix, () => true)),
				),
				deleteBefore: Effect.fn("Files.deleteBefore")((prefix: string, kept: string) =>
					tried(async () => {
						const keeping = await bucket.head(kept);

						if (keeping === null) {
							return;
						}

						const until = keeping.uploaded.getTime();
						await deleteListed(bucket, prefix, ({ uploaded }) => uploaded.getTime() < until);
					}),
				),
				deleteBeforeIfHeld: Effect.fn("Files.deleteBeforeIfHeld")(
					(prefix: string, kept: string, held: string | null) =>
						tried(async () => {
							const listed = await listedUnder(bucket, prefix);
							const holding = held === kept ? undefined : listed.find(({ key }) => key === held);
							const since = holding?.uploaded.getTime() ?? Number.NEGATIVE_INFINITY;

							const changed = listed.some(
								({ key, uploaded }) => key !== kept && key !== held && uploaded.getTime() >= since,
							);

							if (changed) {
								return false;
							}

							const keeping = listed.find(({ key }) => key === kept);

							if (keeping !== undefined) {
								const until = keeping.uploaded.getTime();
								await deleteListed(bucket, prefix, ({ uploaded }) => uploaded.getTime() < until);
							}

							return true;
						}),
				),
				erase: Effect.fn("Files.erase")((storeRef: string) =>
					tried(() => deleteListed(bucket, filesOf(storeRef), () => true)),
				),
			}),
		);
}

/**
 * Deletes every file under a prefix that `doomed` picks, a page of listings at a time, each listed
 * from past the last key of the one before it: listed from the start again, a page that held only
 * files it leaves would come back for good.
 */
const deleteListed = async (
	bucket: R2Bucket,
	prefix: string,
	doomed: (listed: R2Object) => boolean,
	after?: string,
): Promise<void> => {
	const listed = await bucket.list(
		after === undefined ? { prefix, limit: 1000 } : { prefix, limit: 1000, startAfter: after },
	);

	const keys = listed.objects.filter(doomed).map(({ key }) => key);

	if (keys.length > 0) {
		await bucket.delete(keys);
	}

	const last = listed.objects.at(-1)?.key;

	if (listed.truncated && last !== undefined) {
		await deleteListed(bucket, prefix, doomed, last);
	}
};

/**
 * Every file under a prefix, a page of listings at a time, each listed from past the last key of the
 * one before it.
 */
const listedUnder = async (
	bucket: R2Bucket,
	prefix: string,
	after?: string,
): Promise<ReadonlyArray<R2Object>> => {
	const listed = await bucket.list(
		after === undefined ? { prefix, limit: 1000 } : { prefix, limit: 1000, startAfter: after },
	);

	const last = listed.objects.at(-1)?.key;

	return listed.truncated && last !== undefined
		? [...listed.objects, ...(await listedUnder(bucket, prefix, last))]
		: listed.objects;
};

/** Where every file a store holds lives, under one prefix: its ref's. */
export const filesOf = (storeRef: string) => `spaces/${storeRef}/`;

/** Where an upload's bytes live. */
export const fileKey = (storeRef: string, uploadId: string) =>
	`${filesOf(storeRef)}uploads/${uploadId}`;
