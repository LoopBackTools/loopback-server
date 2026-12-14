// R2 as it is now and then under load, failing a read, a delete or a store it would answer the next
// time, for the cores the core's and the edge's test Workers export over it.

/** The words R2 under load rejects a call with, which no line of the core's may keep. */
export const R2_UNDER_LOAD = "We encountered an internal error. Please try again.";

/** The code R2 gives such a failure, at the end of its message. */
export const R2_UNDER_LOAD_CODE = 10_001;

/** A failure as R2 under load rejects a call with it: its action, its words and its code. */
const underLoad = (action: string) =>
	new Error(`${action}: ${R2_UNDER_LOAD} (${String(R2_UNDER_LOAD_CODE)})`);

/** The multipart uploads begun over a `flaky` bucket and neither completed nor aborted, by key. */
export const unfinished = new Set<string>();

/**
 * `bucket`, failing: the first `failures` reads it is asked for, deletes, whole stores, multipart
 * uploads begun and tries at each part of one are rejected with an error quoting `R2_UNDER_LOAD`, as
 * R2 rejects one with its own text, and it answers everything after them, and everything else, as
 * `bucket` does. Tries at completing an upload fail as many times, and the next fails once R2 has
 * completed it, as where R2's answer is lost; tries at aborting one fail as many times too.
 *
 * With `only`, nothing but the tries at that step of a multipart upload fail, so what comes before it
 * is done. With `words`, each is rejected with those, as a failure R2 gives no code for.
 */
export const flaky = (
	bucket: R2Bucket,
	failures: number,
	{ only, words }: { readonly only?: "part" | "complete"; readonly words?: string } = {},
): R2Bucket => {
	const failure = (action: string) =>
		words === undefined ? underLoad(action) : new Error(`${action}: ${words}`);

	const failed = new Map<string, number>();

	const tryOf = (counted: string) => {
		const count = (failed.get(counted) ?? 0) + 1;
		failed.set(counted, count);

		return count;
	};

	/** Whether this try at `step` fails, each counted under `counted`. */
	const fails = (step: string, counted = step) =>
		(only === undefined || only === step) && tryOf(counted) <= failures;

	const flakyUpload = (upload: R2MultipartUpload): R2MultipartUpload => ({
		key: upload.key,
		uploadId: upload.uploadId,
		uploadPart: (partNumber, value, options) =>
			fails("part", `part ${String(partNumber)}`)
				? Promise.reject(failure("uploadPart"))
				: upload.uploadPart(partNumber, value, options),
		abort: async () => {
			if (fails("abort")) {
				throw failure("abortMultipartUpload");
			}

			await upload.abort();
			unfinished.delete(upload.key);
		},
		complete: async (parts) => {
			const nth = only === "part" ? failures + 2 : tryOf("complete");

			if (nth <= failures) {
				throw failure("completeMultipartUpload");
			}

			const stored = await upload.complete(parts);
			unfinished.delete(upload.key);

			if (nth === failures + 1) {
				throw failure("completeMultipartUpload");
			}

			return stored;
		},
	});

	return {
		head: (key) => bucket.head(key),
		get: (key: string, options?: R2GetOptions) =>
			fails("reads") ? Promise.reject(failure("get")) : bucket.get(key, options),
		put: (
			key: string,
			value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
			options?: R2PutOptions,
		) => (fails("puts") ? Promise.reject(failure("put")) : bucket.put(key, value, options)),
		createMultipartUpload: async (key, options) => {
			if (fails("begun")) {
				throw failure("createMultipartUpload");
			}

			const upload = await bucket.createMultipartUpload(key, options);
			unfinished.add(key);

			return flakyUpload(upload);
		},
		resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
		delete: (keys) => (fails("deletes") ? Promise.reject(failure("delete")) : bucket.delete(keys)),
		list: (options) => bucket.list(options),
	};
};

/** What a test stages a bucket's answers with (`staging`). */
interface Staging {
	held: boolean;
	waiting: number;
	inFlight: string | undefined;
	readonly stamps: Map<string, Date>;
	partial: string | undefined;
}

/**
 * How a bucket `staged` wraps answers, as a test stages it, each one shared by the test and the core
 * over the bucket, as the test that stages it runs as a request of its own, apart from the calls it
 * stages:
 * - `held`: whether its listings wait, which a test sets and clears, and `waiting`, how many do;
 * - `inFlight`: a key the next listing leaves out, as R2 leaves out a put that hasn't committed, and
 *   every listing after shows, as once it has;
 * - `stamps`: a time each key here is listed with in place of the one R2 stored it at;
 * - `partial`: a key the next delete naming it deletes alone, and then fails, as a delete of many keys
 *   R2 applied in part.
 */
export const staging: Staging = {
	held: false,
	waiting: 0,
	inFlight: undefined,
	stamps: new Map(),
	partial: undefined,
};

/** Puts the staging back as it was before a test staged anything. */
export const unstaged = () => {
	staging.held = false;
	staging.inFlight = undefined;
	staging.stamps.clear();
	staging.partial = undefined;
};

/** Waits, 5 ms at a time, while `staging.held`. */
const released = async (): Promise<void> => {
	if (!staging.held) {
		return;
	}

	await new Promise((resolve) => {
		setTimeout(resolve, 5);
	});

	return released();
};

/**
 * A listed file at another time: only what a listing is read for, its key and its time, and what
 * every file has.
 */
const restamped = (object: R2Object, uploaded: Date): R2Object => ({
	key: object.key,
	version: object.version,
	size: object.size,
	etag: object.etag,
	httpEtag: object.httpEtag,
	checksums: object.checksums,
	uploaded,
	storageClass: object.storageClass,
	writeHttpMetadata: (headers) => {
		object.writeHttpMetadata(headers);
	},
});

/** A listing as a test stages it (`staging`): the key in flight left out, and the stamped restamped. */
const listingStaged = (listed: R2Objects): R2Objects => {
	const inFlight = staging.inFlight;
	staging.inFlight = undefined;

	const objects = listed.objects
		.filter(({ key }) => key !== inFlight)
		.map((object) => {
			const stamp = staging.stamps.get(object.key);

			return stamp === undefined ? object : restamped(object, stamp);
		});

	return { ...listed, objects };
};

/** `bucket`, answering as a test stages it (`staging`), and the rest as `bucket` does. */
export const staged = (bucket: R2Bucket): R2Bucket => ({
	head: (key) => bucket.head(key),
	get: (key: string, options?: R2GetOptions) => bucket.get(key, options),
	put: (
		key: string,
		value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
		options?: R2PutOptions,
	) => bucket.put(key, value, options),
	createMultipartUpload: (key, options) => bucket.createMultipartUpload(key, options),
	resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
	delete: async (keys) => {
		const partial = staging.partial;

		if (
			partial === undefined ||
			!(Array.isArray(keys) ? keys.includes(partial) : keys === partial)
		) {
			return bucket.delete(keys);
		}

		staging.partial = undefined;
		await bucket.delete(partial);

		throw new Error(R2_UNDER_LOAD);
	},
	list: async (options) => {
		staging.waiting += 1;

		try {
			await released();
		} finally {
			staging.waiting -= 1;
		}

		return listingStaged(await bucket.list(options));
	},
});
