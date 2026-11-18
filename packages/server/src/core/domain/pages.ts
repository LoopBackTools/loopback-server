import { type Ask, cursorOf, isNewer, type Position } from "@loopbacktools/contract";

/** The two lists an inbox pages through: asks still open, and asks closed. */
export type List = "open" | "recent";

/** How many asks a page holds when the caller does not say, and a snapshot's first page of each list. */
export const PAGE_SIZE = 50;

/** A page of a list, newest first, and whether the list carries on past it. */
export interface Paged<A> {
	readonly items: readonly A[];
	readonly more: boolean;
}

/**
 * The newest `limit` of several newest-first sources, each ask once (an earlier source's copy wins),
 * and the position the next page starts before, or null at the end.
 *
 * A source that has more stopped at its last item, and what it holds past that may be newer than
 * anything another source offers beyond it, so the page ends at the newest such stop.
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
	let cut = false;
	for (const source of sources) {
		const last = source.items.at(-1);
		if (!source.more || last === undefined) continue;
		const stop = positionOf(last);
		const kept = reliable.filter((item) => {
			const position = positionOf(item);
			return position.at === stop.at && position.id === stop.id ? true : isNewer(position, stop);
		});
		if (kept.length < reliable.length) cut = true;
		reliable = kept;
	}
	const items = reliable.slice(0, limit);
	const carriesOn = cut || reliable.length > limit || sources.some((source) => source.more);
	const last = items.at(-1);
	return { items, next: carriesOn && last !== undefined ? positionOf(last) : null };
};

/** Where an ask stands in a list: when it was created while open, closed once closed. */
export const askPosition = (ask: Ask, list: List): Position => ({
	at: Date.parse(list === "open" ? ask.createdAt : (ask.closedAt ?? ask.updatedAt)),
	id: ask.id,
});

/** Where a list carries on after `paged`, as a cursor; absent at its end. */
export const cursorAfter = (paged: Paged<Ask>, list: List): string | undefined => {
	const last = paged.items.at(-1);
	return paged.more && last !== undefined ? cursorOf(askPosition(last, list)) : undefined;
};
