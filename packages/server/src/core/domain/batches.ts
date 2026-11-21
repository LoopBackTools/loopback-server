/**
 * The head of a queue that one batch takes: the first item always, alone if need be, then as many
 * of the items after it as keep the batch within `count` items and `bytes`, each item as large as
 * `sizeOf` says. An item too large for any batch goes on its own, so it never holds up the queue
 * behind it. In the queue's order, stopping at the first item that doesn't fit.
 */
export const firstBatch = <A>(
	items: ReadonlyArray<A>,
	sizeOf: (item: A) => number,
	limits: { readonly count: number; readonly bytes: number },
): ReadonlyArray<A> => {
	let bytes = 0;
	let taken = 0;

	for (const item of items) {
		const size = sizeOf(item);

		if (taken > 0 && (taken >= limits.count || bytes + size > limits.bytes)) {
			break;
		}

		bytes += size;
		taken += 1;
	}

	return items.slice(0, taken);
};

/** The bytes of a value as JSON, as a batch carries it. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
export const bytesOf = <A>(value: A): number =>
	new TextEncoder().encode(JSON.stringify(value)).length;

/** How long a batch that wasn't taken waits before it is sent again, at first. */
const RETRY_FIRST_MS = 10_000;

/** How long it waits at most, as the wait doubles with each failure in a row. */
const RETRY_MOST_MS = 5 * 60_000;

/**
 * How long a queue waits to send a batch again after `failures` failures in a row: 10 s after the
 * first, doubling with each one after it, up to five minutes.
 */
export const retryAfter = (failures: number): number =>
	Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MOST_MS);
