import { askPosition, cursorOf, isNewer, reaches } from "@loopbacktools/contract";
import type { Ask, Position, Snapshot } from "@loopbacktools/contract";
import { bytesOf } from "./batches.ts";

/** The two lists an inbox pages through: asks still open, and asks closed. */
export type List = "open" | "recent";

/** How many asks a page holds when the caller does not say, and a snapshot's first page of each list. */
export const PAGE_SIZE = 50;

/**
 * The most bytes of JSON an inbox socket's first frame holds, under the limit measured on the
 * platform. Cloudflare documents 32 MiB for a WebSocket message a Worker receives
 * (developers.cloudflare.com/workers/runtime-apis/websockets/ and
 * durable-objects/platform/limits/, read 2026-11-20), and no limit for one it sends: this is half
 * that, 16 MiB, until the rehearsal's check of what is delivered (Task 9's check 8) sets it, lower
 * if it must be.
 */
export const FIRST_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * How many pages' rows, each a page and one more, one scan behind a page of a list examines at
 * most: its own, and those it reads on through past the rows it leaves out. Past them it stops
 * short, with more to come from the last row it examined (RB-I1). A person's store runs one scan a
 * page; the workspace's store one for each principal of the page's reader.
 */
export const SCAN_PAGES = 4;

/**
 * A page of a list, newest first, and whether the list carries on past it: from its last item, or
 * from `stoppedAt` when it stopped short, past asks it left out, at a row it did not show.
 */
export interface Paged<A> {
	readonly items: ReadonlyArray<A>;
	readonly more: boolean;
	readonly stoppedAt?: Position;
}

/** A merged page: its items, and the position the next page starts before, or null at the end. */
interface Merged<A> {
	readonly items: Array<A>;
	readonly next: Position | null;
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
	sources: ReadonlyArray<Paged<A>>,
	positionOf: (item: A) => Position,
	idOf: (item: A) => string,
	limit: number,
): Merged<A> => {
	const seen = new Set<string>();
	const all: Array<A> = [];

	for (const source of sources) {
		for (const item of source.items) {
			if (seen.has(idOf(item))) {
				continue;
			}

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

		if (stop === undefined) {
			continue;
		}

		reliable = reliable.filter((item) => reaches(stop, positionOf(item)));

		if (edge === null || isNewer(stop, edge)) {
			edge = stop;
		}
	}

	const items = reliable.slice(0, limit);
	const last = items.at(-1);

	return { items, next: reliable.length > limit && last !== undefined ? positionOf(last) : edge };
};

/** Where a page that carries on stopped: at `stoppedAt`, or its last item; none at a list's end. */
const stopOf = <A>(paged: Paged<A>, positionOf: (item: A) => Position): Position | undefined => {
	if (!paged.more) {
		return undefined;
	}

	const last = paged.items.at(-1);

	return paged.stoppedAt ?? (last === undefined ? undefined : positionOf(last));
};

/** Where a list carries on after `paged`, as a cursor; absent at its end. */
export const cursorAfter = (paged: Paged<Ask>, list: List): string | undefined => {
	const stop = stopOf(paged, (ask) => askPosition(ask, list));

	return stop === undefined ? undefined : cursorOf(stop);
};

/** Where a list starts, newest first: a cursor on it pages the whole list. */
const LIST_START: Position = { at: Number.MAX_SAFE_INTEGER, id: "" };

const asksOf = (list: ReadonlyArray<number>, kept: number) =>
	list.slice(0, kept).reduce((sum, size) => sum + size, Math.max(kept - 1, 0));

/**
 * The first frame an inbox socket is sent, `{ type: "snapshot", snapshot }`, from a page of each
 * list, held to `bound` bytes of JSON: the open list is kept from its newest ask while the frame
 * holds it, and then the closed list from the bytes left. A list kept whole keeps its page's
 * cursor. A list cut short carries its cursor on the last ask kept, or on its start when it keeps
 * none, so the inbox pages on from there (`more`) without skipping an ask. Each ask is measured
 * once; what else the frame holds, its cursors included, is measured whole for each count tried.
 */
export const boundedSnapshot = (
	opened: Paged<Ask>,
	recent: Paged<Ask>,
	bound: number = FIRST_FRAME_BYTES,
): Snapshot => {
	const lists = { open: opened, recent } as const;
	const sizes = { open: opened.items.map(bytesOf), recent: recent.items.map(bytesOf) };

	/** A list's cursor once `kept` of its page's asks are kept. */
	const cursor = (list: List, kept: number): string | undefined => {
		const { items } = lists[list];

		if (kept === items.length) {
			return cursorAfter(lists[list], list);
		}

		const last = items[kept - 1];

		return cursorOf(last === undefined ? LIST_START : askPosition(last, list));
	};

	const framed = (open: number, closed: number, asks: boolean): Snapshot => {
		const nextOpen = cursor("open", open);
		const nextRecent = cursor("recent", closed);

		const lists = {
			open: asks ? opened.items.slice(0, open) : [],
			recent: asks ? recent.items.slice(0, closed) : [],
		};

		const opens = nextOpen === undefined ? lists : { ...lists, nextOpen };

		return nextRecent === undefined ? opens : { ...opens, nextRecent };
	};

	/** The frame's bytes with `open` and `closed` asks kept: its frame and cursors, then each ask. */
	const bytes = (open: number, closed: number) => {
		return (
			bytesOf({ type: "snapshot", snapshot: framed(open, closed, false) }) +
			asksOf(sizes.open, open) +
			asksOf(sizes.recent, closed)
		);
	};

	let open = 0;

	while (open < opened.items.length && bytes(open + 1, 0) <= bound) {
		open += 1;
	}

	let closed = 0;

	while (closed < recent.items.length && bytes(open, closed + 1) <= bound) {
		closed += 1;
	}

	return framed(open, closed, true);
};
