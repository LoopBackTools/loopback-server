import {
	type Ask,
	askPosition,
	cursorOf,
	isNewer,
	type Position,
	reaches,
} from "@loopbacktools/contract";

/** The two lists an inbox pages through: asks still open, and asks closed. */
export type List = "open" | "recent";

/** How many asks a page holds when the caller does not say, and a snapshot's first page of each list. */
export const PAGE_SIZE = 50;

/**
 * How many pages' rows, each a page and one more, one scan behind a page of a list examines at
 * most: its own, and those it reads on through past the rows it leaves out. Past them it stops
 * short, with more to come from the last row it examined (RB-I1). A person's store runs one scan a
 * page; the workspace's store one over its old asks and one for each principal of the page's
 * reader.
 */
export const SCAN_PAGES = 4;

/**
 * A page of a list, newest first, and whether the list carries on past it: from its last item, or
 * from `stoppedAt` when it stopped short, past asks it left out, at a row it did not show.
 */
export interface Paged<A> {
	readonly items: readonly A[];
	readonly more: boolean;
	readonly stoppedAt?: Position;
}

/**
 * The newest `limit` of several newest-first sources, each ask once (an earlier source's copy wins),
 * and the position the next page starts before, or null at the end.
 *
 * A source that has more stopped where it says (its last item, or `stoppedAt`), and what it holds
 * past that may be newer than anything another source offers beyond it, so the page ends at the
 * newest such stop, even short of `limit`.
 */
export const mergeNewest = <A>(
	sources: readonly Paged<A>[],
	positionOf: (item: A) => Position,
	idOf: (item: A) => string,
	limit: number,
): { readonly items: A[]; readonly next: Position | null } => {
	const seen = new Set<string>();
	const all: A[] = [];
	for (const source of sources) {
		for (const item of source.items) {
			if (seen.has(idOf(item))) continue;
			seen.add(idOf(item));
			all.push(item);
		}
	}
	all.sort((a, b) => {
		const [pa, pb] = [positionOf(a), positionOf(b)];
		return isNewer(pa, pb) ? -1 : isNewer(pb, pa) ? 1 : 0;
	});
	let reliable = all;
	let edge: Position | null = null;
	for (const source of sources) {
		const stop = stopOf(source, positionOf);
		if (stop === undefined) continue;
		reliable = reliable.filter((item) => reaches(stop, positionOf(item)));
		if (edge === null || isNewer(stop, edge)) edge = stop;
	}
	const items = reliable.slice(0, limit);
	const last = items.at(-1);
	return { items, next: reliable.length > limit && last !== undefined ? positionOf(last) : edge };
};

/** Where a page that carries on stopped: at `stoppedAt`, or its last item; none at a list's end. */
const stopOf = <A>(paged: Paged<A>, positionOf: (item: A) => Position): Position | undefined => {
	if (!paged.more) return undefined;
	const last = paged.items.at(-1);
	return paged.stoppedAt ?? (last === undefined ? undefined : positionOf(last));
};

/** Where a list carries on after `paged`, as a cursor; absent at its end. */
export const cursorAfter = (paged: Paged<Ask>, list: List): string | undefined => {
	const stop = stopOf(paged, (ask) => askPosition(ask, list));
	return stop === undefined ? undefined : cursorOf(stop);
};
