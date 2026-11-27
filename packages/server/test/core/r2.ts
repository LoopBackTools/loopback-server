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

/**
 * Whether the listings of a bucket `listingsHeld` wraps wait: a test holds them, and lets them go;
 * and how many are waiting. A flag the listings read, not a promise they wait on, as the test that
 * lets them go runs as a request of its own, apart from the calls whose listings wait.
 */
export const listings = { held: false, waiting: 0 };

/** Waits, 5 ms at a time, while `listings.held`. */
const released = async (): Promise<void> => {
	if (!listings.held) {
		return;
	}

	await new Promise((resolve) => {
		setTimeout(resolve, 5);
	});

	return released();
};

/** `bucket`, its listings waiting while a test holds them (`listings`), and the rest as `bucket`'s. */
export const listingsHeld = (bucket: R2Bucket): R2Bucket => ({
	head: (key) => bucket.head(key),
	get: (key: string, options?: R2GetOptions) => bucket.get(key, options),
	put: (
		key: string,
		value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
		options?: R2PutOptions,
	) => bucket.put(key, value, options),
	createMultipartUpload: (key, options) => bucket.createMultipartUpload(key, options),
	resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
	delete: (keys) => bucket.delete(keys),
	list: async (options) => {
		listings.waiting += 1;

		try {
			await released();
		} finally {
			listings.waiting -= 1;
		}

		return bucket.list(options);
	},
});
