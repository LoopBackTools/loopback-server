/**
 * The head of a queue that one batch takes: the first item always, alone if need be, then as many
 * of the items after it as keep the batch within `count` items and `bytes`, each item as large as
 * `sizeOf` says. An item too large for any batch goes on its own, so it never holds up the queue
 * behind it. In the queue's order, stopping at the first item that doesn't fit.
 */
export const firstBatch = <A>(
	items: readonly A[],
	sizeOf: (item: A) => number,
	limits: { readonly count: number; readonly bytes: number },
): readonly A[] => {
	let bytes = 0;
	let taken = 0;
	for (const item of items) {
		const size = sizeOf(item);
		if (taken > 0 && (taken >= limits.count || bytes + size > limits.bytes)) break;
		bytes += size;
		taken += 1;
	}
	return items.slice(0, taken);
};
