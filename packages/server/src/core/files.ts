import { Context, Data, Effect, Layer, Option, Schedule } from "effect";
import { EVENTS } from "../log/events.ts";
import { SafeMessage } from "../log/index.ts";
import { MAX_BODY_MS } from "../rpc/types.ts";
import { UploadIncomplete, UploadTooSlow } from "./domain/errors.ts";

/**
 * R2 failing a file's store, read, delete or erasure, as it does now and then under load, which is
 * tried again (`tried`) and, once its tries are spent, is a defect: nothing the client sent caused it,
 * and an R2 that keeps failing is the operator's to see. Its message is fixed text, whatever R2 said,
 * and what R2 rejected with, its `cause`, is read by its type and its code alone (`codeOf`).
 */
class FilesUnavailable extends Data.TaggedError("FilesUnavailable")<{
	readonly cause: unknown;
}> {
	static readonly [SafeMessage] = "R2 failed to store, read or delete files.";

	override get message(): string {
		return FilesUnavailable[SafeMessage];
	}
}

/**
 * R2's code for a failure, which ends its message in brackets, as `put: … (10001)`: the one part of
 * the message a line may keep, as it's a number from R2's own list. None where there isn't one.
 */
const codeOf = (cause: unknown): number | undefined => {
	const code = cause instanceof Error ? /\((\d{5})\)$/.exec(cause.message)?.[1] : undefined;

	return code === undefined ? undefined : Number(code);
};

/**
 * Runs `attempt`, a store, a read or a delete of R2's, or an erasure's run of them, and runs it again,
 * up to twice, backing off from 100 ms with jitter, if R2 rejects it, so that one transient error
 * under load passes. Each is safe to run again: a store of the same bytes at the same key changes
 * nothing, nor does a read, and a delete of what is gone does nothing. A failure past the last try
 * says R2's code for it in a line of its own, and dies, as `FilesUnavailable`.
 */
const tried = <A>(attempt: () => Promise<A>): Effect.Effect<A> =>
	Effect.tryPromise({ try: attempt, catch: (cause) => new FilesUnavailable({ cause }) }).pipe(
		Effect.retry({
			times: 2,
			schedule: Schedule.exponential("100 millis").pipe(Schedule.jittered),
		}),
		Effect.tapError(({ cause }) =>
			Effect.logWarning("R2 failed every try at a file").pipe(
				Effect.annotateLogs({ event: EVENTS.r2Failed, "loopback.r2.code": codeOf(cause) }),
			),
		),
		Effect.orDie,
	);

/**
 * The most of an upload the core holds at once, as it sends it on: R2's smallest part of a multipart
 * upload, all of which but the last must be one size. Holding a part is what lets it be tried again,
 * as the body it came from is a stream, read once. Every upload an isolate is storing holds its own,
 * whatever its file's size: forty at once in one isolate went through, measured on 26 December 2026.
 */
export const PART_BYTES = 5 * 1024 * 1024;

/** What R2 keeps with a file: its type and, for a person's, the number of their last removal. */
export interface FileNotes {
	readonly contentType: string;
	/**
	 * The number of the person's last removal as the file was on its way, 0 for someone never removed:
	 * a removal takes only a file that noted a lower number than its own (`Files.erase`). None for the
	 * workspace's own, which no removal takes.
	 */
	readonly removal?: number;
}

/** What R2 is handed with a file, in the same words whichever way it is stored. */
const optionsOf = ({ contentType, removal }: FileNotes) => ({
	httpMetadata: { contentType },
	...(removal !== undefined && { customMetadata: { removal: String(removal) } }),
});

type FileOptions = ReturnType<typeof optionsOf>;

/**
 * The number a listed file noted (`FileNotes.removal`): 0 for one that noted none, stored by code before
 * the number, so any removal takes it.
 */
const notedBy = (file: R2Object): number => Number(file.customMetadata?.["removal"] ?? 0);

/**
 * An upload's body, read a part at a time, and held to the length it was sent with and to the time each
 * part may take to arrive, and its end once every part has: a minute, as any other request's whole body
 * may (`MAX_BODY_MS`). A part comes in that on a line that sends 0.7 Mbit/s. It is each part's own, so a
 * video of 50 MB has ten of them, and the same line sends that too. Only waiting for the body counts,
 * never R2 storing what came. One that fails partway, as where its sender is cut off, ended
 * before its length: what the client sent, and no fault of the core's or R2's.
 */
interface Sent {
	/** The next `size` bytes; fails where the body ends before them, or they take too long. */
	readonly next: (size: number) => Effect.Effect<Uint8Array, UploadIncomplete | UploadTooSlow>;
	/**
	 * Fails where the body runs past its length, or doesn't end in time: read once every part is, before
	 * the file is kept.
	 */
	readonly ended: Effect.Effect<void, UploadIncomplete | UploadTooSlow>;
	/** Lets go of what is left of the body, so the stream the edge is sending it from ends. */
	readonly letGo: () => Promise<void>;
}

const readerOf = (body: ReadableStream<Uint8Array>, withinMs: number): Sent => {
	const reader = body.getReader();
	// What the last chunk read held past the part it was read for.
	let over: Uint8Array = new Uint8Array();

	/**
	 * The next `size` bytes, or fewer where the body ends first. Room is made for them as they come,
	 * doubling each time it is full, so a body that hardly sends anything holds hardly any memory. A
	 * loop, as a body may come in chunks of a byte, and a call for each would hold them all.
	 */
	const take = async (size: number): Promise<Uint8Array> => {
		let part = new Uint8Array(0);
		let at = 0;

		while (at < size) {
			if (over.byteLength === 0) {
				// oxlint-disable-next-line no-await-in-loop -- a stream's chunks come one after another
				const { done, value } = await reader.read();

				if (done) {
					break;
				}

				over = value;
			}

			const next = over.subarray(0, size - at);
			const length = at + next.byteLength;

			if (length > part.byteLength) {
				const room = Math.min(size, Math.max(length, part.byteLength * 2));
				part = new Uint8Array(part.buffer.transfer(room));
			}

			part.set(next, at);
			over = over.subarray(next.byteLength);
			at = length;
		}

		return part.subarray(0, at);
	};

	// The time ends whatever still comes: bytes that keep coming buy the part no more.
	const taken = (size: number) =>
		Effect.tryPromise({ try: () => take(size), catch: () => new UploadIncomplete() }).pipe(
			Effect.timeoutOrElse({
				duration: withinMs,
				orElse: () => Effect.fail(new UploadTooSlow()),
			}),
		);

	return {
		next: Effect.fnUntraced(function* (size: number) {
			const part = yield* taken(size);

			return part.byteLength === size ? part : yield* new UploadIncomplete();
		}),
		ended: Effect.gen(function* () {
			if ((yield* taken(1)).byteLength > 0) {
				return yield* new UploadIncomplete();
			}
		}),
		letGo: () => reader.cancel().catch(() => undefined),
	};
};

/** Stores a file of one part at most, whole, once all of it has come. */
const storeWhole = Effect.fnUntraced(function* (
	bucket: R2Bucket,
	key: string,
	sent: Sent,
	length: number,
	options: FileOptions,
) {
	const bytes = yield* sent.next(length);
	yield* sent.ended;
	yield* tried(() => bucket.put(key, bytes, options));
});

/**
 * Stores a file of more than one part by R2's multipart upload, each part tried again by itself, so
 * no more than one is held. R2 shows nothing at `key` until every part is there and the upload is
 * completed, which it is only once the body has ended where it said; any other end aborts it, tried
 * again as any call is, and leaves nothing. One R2 won't abort, or began without its answer arriving,
 * holds its parts until the bucket's own rule for unfinished uploads aborts it: Cloudflare gives each
 * new bucket one, at 7 days.
 */
const storeInParts = Effect.fnUntraced(function* (
	bucket: R2Bucket,
	key: string,
	sent: Sent,
	length: number,
	options: FileOptions,
) {
	const upload = yield* tried(() => bucket.createMultipartUpload(key, options));

	yield* Effect.gen(function* () {
		const sizes = Array.from({ length: Math.ceil(length / PART_BYTES) }, (_, index) =>
			Math.min(PART_BYTES, length - index * PART_BYTES),
		);

		const parts = yield* Effect.forEach(
			sizes,
			Effect.fnUntraced(function* (size, index) {
				const bytes = yield* sent.next(size);

				return yield* tried(() => upload.uploadPart(index + 1, bytes));
			}),
		);

		yield* sent.ended;

		yield* tried(async () => {
			try {
				await upload.complete(parts);
			} catch (error) {
				// R2 may have completed it and its answer been lost, after which it knows no such upload:
				// a file there is this one, as its key is its ticket's, which is spent once.
				if ((await bucket.head(key)) === null) {
					throw error;
				}
			}
		});
	}).pipe(Effect.onError(() => tried(() => upload.abort()).pipe(Effect.exit)));
});

/** Uploaded images, kept in R2 under the space that holds them. */
export class Files extends Context.Service<
	Files,
	{
		/**
		 * Stores exactly `length` bytes from `body`, and nothing of one that turns out longer or shorter
		 * than it declared, so the size limit holds whatever the client claims. It's read a part at a
		 * time (`PART_BYTES`), each held until R2 has it, so R2 failing one is tried again, and then a
		 * defect: nothing the client sent caused it. A part that takes too long to arrive
		 * (`MAX_BODY_MS`) ends the upload there: what is left of the body is let go, and nothing is kept.
		 */
		readonly put: (
			key: string,
			body: ReadableStream<Uint8Array>,
			length: number,
			notes: FileNotes,
		) => Effect.Effect<void, UploadIncomplete | UploadTooSlow>;
		/**
		 * Stores `bytes` only if nothing is stored at `key`: R2's own precondition (`If-None-Match: *`),
		 * so one file under a key is never replaced, and never restamped. R2 answers null where a file
		 * is already there, which is success, the first left as it was. R2 failing is tried again, and
		 * then a defect: a try after one R2 applied finds the file there.
		 */
		readonly putOnce: (key: string, bytes: Uint8Array, notes: FileNotes) => Effect.Effect<void>;
		/** Reads one file, if it is there. R2 failing it is tried again, and then a defect. */
		readonly get: (key: string) => Effect.Effect<Option.Option<ReadableStream<Uint8Array>>>;
		/**
		 * Whether a file is stored at `key`, by its head alone, never its body. R2 failing it is tried
		 * again, and then a defect.
		 */
		readonly has: (key: string) => Effect.Effect<boolean>;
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
		 * Deletes the files under `prefix` uploaded before the one at `kept`, as `deleteBefore` does,
		 * every other the caller vouches for as its own (`own`), and `held` unless it is `kept`, each
		 * wherever it was uploaded, if `held` is still the newest there but `kept` and those in `own`.
		 * Otherwise it deletes nothing, `held` included, and answers the key of the newest file there
		 * but those, one uploaded since `held` was:
		 * - with `held` there, any file uploaded after it, or the same millisecond, as R2 can't say
		 *   which came first;
		 * - with `held` null, not there, or `kept` itself, any file there at all.
		 * So no file uploaded after `held` is deleted for `kept`, whether before `kept` or after, but
		 * one vouched for, which is deleted whether uploaded before `kept` or after it. `held` is the
		 * anchor whatever is vouched for, so what was uploaded since it never stops counting, and is
		 * deleted itself whether uploaded before `kept` or after it, as `kept` stored again keeps its
		 * first time.
		 *
		 * One listing decides, and the delete takes only the keys that listing judged, never listing
		 * again: R2 has no conditional delete, so no listing and delete are one step, and a put whose
		 * file commits after that listing is never deleted, whatever time R2 stamps it with. `held` is
		 * deleted last, apart from the rest, so a run that fails partway leaves it there for the next
		 * to decide by. Once it is gone with the rest, a second run counts every file left but `kept`
		 * and those in `own` as uploaded since: it goes ahead again when there is none, and otherwise
		 * deletes nothing and answers the newest, as where the first left a file uploaded between
		 * `kept` and `held`, which no run deletes. R2 failing it is tried again, from the start, and
		 * then a defect; a try after one whose deletes R2 applied is such a second run.
		 */
		readonly deleteBeforeIfHeld: (
			prefix: string,
			kept: string,
			held: string | null,
			own: ReadonlyArray<string>,
		) => Effect.Effect<Option.Option<string>>;
		/**
		 * Deletes every file a store holds, named by its ref: for a removal of its person, those that
		 * noted a lower number than its own (`removal`), as any other was stored since they are back.
		 * Running it again finishes what a failed run left, so R2 failing it is tried again, from the
		 * start, and then a defect.
		 */
		readonly erase: (storeRef: string, removal?: number) => Effect.Effect<void>;
	}
>()("loopback/Files") {
	/** The files `bucket` holds, each part of an upload arriving within `withinMs`. */
	static readonly layer = (bucket: R2Bucket, withinMs: number = MAX_BODY_MS) =>
		Layer.succeed(
			Files,
			Files.of({
				put: Effect.fn("Files.put")(function* (
					key: string,
					body: ReadableStream<Uint8Array>,
					length: number,
					notes: FileNotes,
				) {
					const sent = readerOf(body, withinMs);
					const options = optionsOf(notes);

					yield* (
						length <= PART_BYTES
							? storeWhole(bucket, key, sent, length, options)
							: storeInParts(bucket, key, sent, length, options)
					).pipe(Effect.ensuring(Effect.promise(sent.letGo)));
				}),
				putOnce: Effect.fn("Files.putOnce")(function* (
					key: string,
					bytes: Uint8Array,
					notes: FileNotes,
				) {
					// Null is the precondition failing, a file already there, and is not read as a failure.
					yield* tried(() =>
						bucket.put(key, bytes, {
							...optionsOf(notes),
							onlyIf: new Headers({ "If-None-Match": "*" }),
						}),
					);
				}),
				get: Effect.fn("Files.get")(function* (key: string) {
					const object = yield* tried(() => bucket.get(key));

					return Option.map(Option.fromNullishOr(object), (found) => found.body);
				}),
				has: Effect.fn("Files.has")(function* (key: string) {
					return (yield* tried(() => bucket.head(key))) !== null;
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
					(prefix: string, kept: string, held: string | null, own: ReadonlyArray<string>) =>
						tried(async () => {
							const listed = await listedUnder(bucket, prefix);
							const holding = held === kept ? undefined : listed.find(({ key }) => key === held);
							const since = holding?.uploaded.getTime() ?? Number.NEGATIVE_INFINITY;
							const vouched = new Set(own);

							const newest = newestOf(
								listed.filter(
									({ key, uploaded }) =>
										key !== kept &&
										key !== held &&
										!vouched.has(key) &&
										uploaded.getTime() >= since,
								),
							);

							if (newest !== undefined) {
								return Option.some(newest.key);
							}

							const keeping = listed.find(({ key }) => key === kept);

							if (keeping === undefined) {
								return Option.none();
							}

							const until = keeping.uploaded.getTime();

							const doomed = listed.filter(
								({ key, uploaded }) =>
									key !== kept && (uploaded.getTime() < until || vouched.has(key)),
							);

							await deleteKeys(
								bucket,
								doomed.filter((file) => file !== holding),
							);

							if (holding !== undefined) {
								await bucket.delete(holding.key);
							}

							return Option.none();
						}),
				),
				erase: Effect.fn("Files.erase")((storeRef: string, removal?: number) =>
					tried(() =>
						deleteListed(
							bucket,
							filesOf(storeRef),
							(file) => removal === undefined || notedBy(file) < removal,
						),
					),
				),
			}),
		);
}

/**
 * Deletes every file under a prefix that `doomed` picks, a page of listings at a time, each listed
 * from past the last key of the one before it: listed from the start again, a page that held only
 * files it leaves would come back for good. Each is listed with what was noted with it (`FileNotes`),
 * for which R2 may list fewer to a page.
 */
const deleteListed = async (
	bucket: R2Bucket,
	prefix: string,
	doomed: (listed: R2Object) => boolean,
	after?: string,
): Promise<void> => {
	const listed = await bucket.list({
		prefix,
		limit: 1000,
		include: ["customMetadata"],
		...(after !== undefined && { startAfter: after }),
	});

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

/**
 * The newest of some files, by when R2 says each was uploaded, and of a tie the one of the later key,
 * or none of none.
 */
const newestOf = (files: ReadonlyArray<R2Object>) =>
	files.reduce<R2Object | undefined>((newest, file) => {
		if (newest === undefined) {
			return file;
		}

		const by = file.uploaded.getTime() - newest.uploaded.getTime();

		return by > 0 || (by === 0 && file.key > newest.key) ? file : newest;
	}, undefined);

/** The most keys one of R2's deletes takes. */
const DELETE_MOST = 1000;

/** Deletes the files listed, in deletes of at most `DELETE_MOST` keys, and none for none. */
const deleteKeys = async (bucket: R2Bucket, files: ReadonlyArray<R2Object>): Promise<void> => {
	const keys = files.map(({ key }) => key);

	await Promise.all(
		Array.from({ length: Math.ceil(keys.length / DELETE_MOST) }, async (_, index) =>
			bucket.delete(keys.slice(index * DELETE_MOST, (index + 1) * DELETE_MOST)),
		),
	);
};

/** Where every file a store holds lives, under one prefix: its ref's. */
export const filesOf = (storeRef: string) => `spaces/${storeRef}/`;

/** Where an upload's bytes live. */
export const fileKey = (storeRef: string, uploadId: string) =>
	`${filesOf(storeRef)}uploads/${uploadId}`;
