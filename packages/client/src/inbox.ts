import { askKey, askPosition, isNewer, positionOf, reaches } from "@loopbacktools/contract";
import type { Ask, AskPage, Feed, ServerEvent, UnknownEvent } from "@loopbacktools/contract/schema";

/** How many closed asks a snapshot carries: the size of a first page. */
export const RECENT_LIMIT = 50;

/** The inbox as a frontend renders it, kept current from the event socket. */
export interface InboxState {
	/**
	 * `connecting` until the first snapshot arrives, `live` while the socket is up, and
	 * `reconnecting` after it drops, until the next snapshot replaces everything. An inbox following
	 * both feeds is `live` once both are, and `reconnecting` while either is.
	 */
	readonly status: "connecting" | "live" | "reconnecting";
	/**
	 * Open asks, newest first. One the person snoozed is among them, with `snoozedUntil`: hide it
	 * until then.
	 */
	readonly open: ReadonlyArray<Ask>;
	/** Closed asks, most recently closed first, but for those the person archived. */
	readonly recent: ReadonlyArray<Ask>;
	/**
	 * Where each list carries on, as a cursor to pass to `list` (with `open: true` for the open
	 * list); a list absent here has no more. Set by each snapshot, and by each page the client's
	 * `more` loads.
	 */
	readonly more?: { readonly open?: string; readonly recent?: string };
}

/**
 * What the event stream yields: the server's frames it can read, and the socket dropping. A frame of
 * a type this client doesn't know is skipped before it gets here.
 */
export type InboxEvent = Exclude<ServerEvent, UnknownEvent> | { readonly type: "disconnected" };

/** An event, with the feed it came on: an inbox follows both, each on a socket of its own. */
export type FeedEvent = InboxEvent & { readonly feed: Feed };

/** The pages loaded past each list's snapshot, newest first, and where each list carries on. */
export interface PagedAsks {
	readonly open?: AskPage;
	readonly recent?: AskPage;
}

/** The two lists an inbox pages through. */
type List = "open" | "recent";

export const initialInbox: InboxState = { status: "connecting", open: [], recent: [] };

/** Where each list carries on, naming only the lists that do. */
const carriesOn = (
	open: string | undefined,
	recent: string | undefined,
): NonNullable<InboxState["more"]> => {
	const opens = open === undefined ? {} : { open };

	return recent === undefined ? opens : { ...opens, recent };
};

const newestFirst = (a: Ask, b: Ask) =>
	a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;

const lastClosedFirst = (a: Ask, b: Ask) => {
	const [x, y] = [a.closedAt ?? "", b.closedAt ?? ""];

	return x < y ? 1 : x > y ? -1 : 0;
};

/**
 * The inbox after one event. Pure, so any frontend can keep its own copy with it. An ask is matched
 * by its owner and id (`askKey`), as two people's asks can share an id.
 */
export const applyEvent = (state: InboxState, event: InboxEvent): InboxState => {
	switch (event.type) {
		case "snapshot":
			return {
				status: "live",
				open: event.snapshot.open,
				recent: event.snapshot.recent,
				more: carriesOn(event.snapshot.nextOpen, event.snapshot.nextRecent),
			};
		case "disconnected":
			return state.status === "connecting" ? state : { ...state, status: "reconnecting" };
		case "ask.opened":
		case "ask.updated": {
			const { ask } = event;
			const key = askKey(ask);
			const open = state.open.filter((item) => askKey(item) !== key);
			const recent = state.recent.filter((item) => askKey(item) !== key);

			if (ask.status !== "closed") {
				return { ...state, open: [...open, ask].toSorted(newestFirst), recent };
			}

			// One the person archived leaves their recent asks, as it leaves the snapshot's, and one
			// they unarchived comes back where it closed.
			if (ask.archivedAt !== undefined) {
				return { ...state, open, recent };
			}

			return { ...state, open, recent: [ask, ...recent].toSorted(lastClosedFirst) };
		}

		case "ask.removed": {
			// One shared with the person that no longer is leaves wherever it was.
			const key = askKey({ id: event.askId, owner: event.owner });

			return {
				...state,
				open: state.open.filter((item) => askKey(item) !== key),
				recent: state.recent.filter((item) => askKey(item) !== key),
			};
		}
	}
};

/** A list in order, newest first by position: created for the open list, closed for the rest. */
const inOrder = (asks: ReadonlyArray<Ask>, list: List) =>
	asks.toSorted((a, b) => {
		const [pa, pb] = [askPosition(a, list), askPosition(b, list)];

		return isNewer(pa, pb) ? -1 : isNewer(pb, pa) ? 1 : 0;
	});

/** The newer of two cursors: the one a list carries on from to load what neither has loaded. */
const newerCursor = (a: string | undefined, b: string | undefined) => {
	if (a === undefined || b === undefined) {
		return a ?? b;
	}

	const [pa, pb] = [positionOf(a), positionOf(b)];

	return pa !== undefined && pb !== undefined && isNewer(pb, pa) ? b : a;
};

/**
 * One inbox from both feeds and the pages loaded past them. Each ask, by its owner and id
 * (`askKey`), is shown once: the copy with the later `updatedAt`, a feed's over a page's when they
 * tie, since a feed hears every change. It is in the open list while open and in `recent` once
 * closed, wherever an older copy of it is. Each list carries on from the last page loaded for it,
 * once one is; until then from the newer of the feeds' cursors, which is where neither has loaded
 * past. A list stops there (`reaches`), as the server's merge of the two stores does: an ask a feed
 * holds or heard of past that point waits for the page that holds it, so the list never skips what
 * lies between.
 */
export const mergeInboxes = (
	own: InboxState,
	workspace: InboxState,
	paged: PagedAsks,
): InboxState => {
	const status =
		own.status === "live" && workspace.status === "live"
			? "live"
			: own.status === "reconnecting" || workspace.status === "reconnecting"
				? "reconnecting"
				: "connecting";

	const latest = new Map<string, Ask>();

	for (const asks of [
		own.open,
		own.recent,
		workspace.open,
		workspace.recent,
		paged.open?.items ?? [],
		paged.recent?.items ?? [],
	]) {
		for (const ask of asks) {
			const key = askKey(ask);
			const held = latest.get(key);

			if (held === undefined || Date.parse(ask.updatedAt) > Date.parse(held.updatedAt)) {
				latest.set(key, ask);
			}
		}
	}

	const asks = [...latest.values()];

	const moreOf = (list: List) => {
		const page = paged[list];

		return page === undefined
			? newerCursor(own.more?.[list], workspace.more?.[list])
			: page.nextBefore;
	};

	/** A list's asks in order, down to where it carries on. */
	const listed = (list: List, more: string | undefined) => {
		const stop = more === undefined ? undefined : positionOf(more);

		return inOrder(
			asks.filter(
				(ask) =>
					(ask.status === "closed") === (list === "recent") &&
					(stop === undefined || reaches(stop, askPosition(ask, list))),
			),
			list,
		);
	};

	const [open, recent] = [moreOf("open"), moreOf("recent")];

	return {
		status,
		open: listed("open", open),
		recent: listed("recent", recent),
		more: carriesOn(open, recent),
	};
};

/** Open asks waiting on the person rather than on an agent. */
export const awaitingHuman = (state: InboxState): ReadonlyArray<Ask> =>
	state.open.filter((ask) => ask.status === "awaiting_human");
