import { Effect, Random } from "effect";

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

/** How long a batch that wasn't taken waits before it is sent again, at most, at first. */
const RETRY_FIRST_MS = 10_000;

/** How long it waits at most, as the wait doubles with each failure in a row. */
const RETRY_MOST_MS = 5 * 60_000;

/**
 * How long a queue waits to send a batch again after `failures` failures in a row: up to 10 s after
 * the first, doubling with each one after it, up to five minutes; and, by `roll`, a draw in [0, 1),
 * anywhere from just over half that back-off to all of it, so stores that failed together, as when
 * their port was down, don't all try again at once. A roll of 0 waits the whole back-off.
 */
export const retryAfter = (failures: number, roll: number): number =>
	Math.ceil(Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MOST_MS) * (1 - roll / 2));

/** How long a queue waits after `failures` failures in a row, its roll drawn from Effect's `Random`. */
export const drawRetryAfter = (failures: number): Effect.Effect<number> =>
	Effect.map(Random.next, (roll) => retryAfter(failures, roll));
