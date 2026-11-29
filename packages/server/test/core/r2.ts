// R2 as it is now and then under load, failing a read or a delete it would answer the next time,
// for the cores the core's and the edge's test Workers export over it.

/** The words R2 under load rejects a read or a delete with, which no line of the core's may keep. */
export const R2_UNDER_LOAD = "We encountered an internal error. Please try again.";

/**
 * `bucket`, failing: the first `failures` reads it is asked for, and the first `failures` deletes,
 * are rejected with an error quoting `R2_UNDER_LOAD`, as R2 rejects one with its own text, and it
 * answers everything after them, and everything else, as `bucket` does.
 */
export const flaky = (bucket: R2Bucket, failures: number): R2Bucket => {
	const failed = { reads: 0, deletes: 0 };

	const fails = (counted: "reads" | "deletes") => {
		failed[counted] += 1;

		return failed[counted] <= failures;
	};

	return {
		head: (key) => bucket.head(key),
		get: (key: string, options?: R2GetOptions) =>
			fails("reads") ? Promise.reject(new Error(R2_UNDER_LOAD)) : bucket.get(key, options),
		put: (
			key: string,
			value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
			options?: R2PutOptions,
		) => bucket.put(key, value, options),
		createMultipartUpload: (key, options) => bucket.createMultipartUpload(key, options),
		resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
		delete: (keys) =>
			fails("deletes") ? Promise.reject(new Error(R2_UNDER_LOAD)) : bucket.delete(keys),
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
