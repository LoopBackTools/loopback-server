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
		 * Deletes every file under `prefix`, but the one at `kept` when it names one. Running it again
		 * finishes what a failed run left, so R2 failing it is tried again, from the start, and then a
		 * defect.
		 */
		readonly deleteUnder: (prefix: string, kept?: string) => Effect.Effect<void>;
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
				deleteUnder: Effect.fn("Files.deleteUnder")((prefix: string, kept?: string) =>
					tried(() => eraseUnder(bucket, prefix, kept)),
				),
				erase: Effect.fn("Files.erase")((storeRef: string) =>
					tried(() => eraseUnder(bucket, filesOf(storeRef))),
				),
			}),
		);
}

/**
 * Deletes every file under a prefix but `kept`, a page of listings at a time, each listed from past
 * the last key of the one before it: listed from the start again, a page that held only the file
 * kept would come back for good.
 */
const eraseUnder = async (
	bucket: R2Bucket,
	prefix: string,
	kept?: string,
	after?: string,
): Promise<void> => {
	const listed = await bucket.list(
		after === undefined ? { prefix, limit: 1000 } : { prefix, limit: 1000, startAfter: after },
	);

	const doomed = listed.objects.flatMap(({ key }) => (key === kept ? [] : [key]));

	if (doomed.length > 0) {
		await bucket.delete(doomed);
	}

	const last = listed.objects.at(-1)?.key;

	if (listed.truncated && last !== undefined) {
		await eraseUnder(bucket, prefix, kept, last);
	}
};

/** Where every file a store holds lives, under one prefix: its ref's. */
export const filesOf = (storeRef: string) => `spaces/${storeRef}/`;

/** Where an upload's bytes live. */
export const fileKey = (storeRef: string, uploadId: string) =>
	`${filesOf(storeRef)}uploads/${uploadId}`;
