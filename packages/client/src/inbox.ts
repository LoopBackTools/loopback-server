import { askKey, askPosition, isNewer, positionOf, reaches } from "@loopbacktools/contract";
import type { List } from "@loopbacktools/contract";
import type {
	Ask,
	AskPage,
	Feed,
	ServerEvent,
	UnknownEvent,
	VersionEvent,
} from "@loopbacktools/contract/schema";
import type { ApiError } from "./errors.ts";

/** The inbox as a frontend renders it, kept current from the event socket. */
export interface InboxState {
	/**
	 * `connecting` until the first snapshot arrives, `live` while the socket is up, and
	 * `reconnecting` after it drops, until the next snapshot replaces everything. `stopped` once a
	 * refusal no wait would change ended its reconnects (`refusal`): it holds what it last heard, and
	 * hears nothing more until it is followed again. An inbox following both feeds is `live` once
	 * both are, `reconnecting` while either is, and `stopped` once either has.
	 */
	readonly status: "connecting" | "live" | "reconnecting" | "stopped";
	/** Why it has stopped, once it has. */
	readonly refusal?: ApiError;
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
	/**
	 * The asks a feed heard of past where each list stops, by `askKey`: those the lists leave out
	 * until a page holds them, each as it was heard last, so an ask open beside the lists stays
	 * current as the feed hears it. An inbox made from both feeds (`mergeInboxes`) holds them; a
	 * feed's own (`applyEvent`) lists all it heard, and holds none.
	 */
	readonly heard: ReadonlyMap<string, Ask>;
	/**
	 * The people whose asks are paused, and until when, as a feed last said: the person's own, and
	 * anyone's who shares asks with them. One whose time has come carries on (`pausedUntil`).
	 */
	readonly paused: ReadonlyMap<string, string>;
}

/**
 * What the event stream yields: the server's frames it can read, the socket dropping, and, last of
 * all, the refusal that ended its reconnects. A frame of a type this client doesn't know is skipped
 * before it gets here, and one saying which code serves the inbox is the client's `update`'s, and
 * goes there instead.
 */
export type InboxEvent =
	| Exclude<ServerEvent, UnknownEvent | VersionEvent>
	| { readonly type: "disconnected" }
	| { readonly type: "stopped"; readonly refusal: ApiError };

/** An event, with the feed it came on: an inbox follows both, each on a socket of its own. */
export type FeedEvent = InboxEvent & { readonly feed: Feed };

/** The pages loaded past each list's snapshot, newest first, and where each list carries on. */
export interface PagedAsks {
	readonly open?: AskPage;
	readonly recent?: AskPage;
}

/** What a feed's own inbox heard past a stop: nothing, as it lists all it heard. */
const NOTHING_HEARD: ReadonlyMap<string, Ask> = new Map();

/** Nobody's asks paused, until a feed says whose are. */
const NO_ONE_PAUSED: ReadonlyMap<string, string> = new Map();

export const initialInbox: InboxState = {
	status: "connecting",
	open: [],
	recent: [],
	heard: NOTHING_HEARD,
	paused: NO_ONE_PAUSED,
};

/** Where each list carries on, naming only the lists that do. */
const carriesOn = (
	open: string | undefined,
	recent: string | undefined,
): NonNullable<InboxState["more"]> => {
	const opens = open === undefined ? {} : { open };

	return recent === undefined ? opens : { ...opens, recent };
};

/**
 * A list in order, as the server orders it: newest first by position (`askPosition`), created for
 * the open list and closed for the rest, and for the same moment the greater id first.
 */
const inOrder = (asks: ReadonlyArray<Ask>, list: List) =>
	asks.toSorted((a, b) => {
		const [pa, pb] = [askPosition(a, list), askPosition(b, list)];

		return isNewer(pa, pb) ? -1 : isNewer(pb, pa) ? 1 : 0;
	});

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
				heard: NOTHING_HEARD,
				paused: new Map((event.paused ?? []).map(({ owner, until }) => [owner, until])),
			};
		case "paused": {
			const paused = new Map(state.paused);

			if (event.until === undefined) {
				paused.delete(event.owner);
			} else {
				paused.set(event.owner, event.until);
			}

			return { ...state, paused };
		}

		case "disconnected":
			return state.status === "connecting" ? state : { ...state, status: "reconnecting" };
		case "stopped":
			return { ...state, status: "stopped", refusal: event.refusal };
		case "ask.opened":
		case "ask.updated": {
			const { ask } = event;
			const key = askKey(ask);
			const open = state.open.filter((item) => askKey(item) !== key);
			const recent = state.recent.filter((item) => askKey(item) !== key);

			if (ask.status !== "closed") {
				return { ...state, open: inOrder([...open, ask], "open"), recent };
			}

			// One the person archived leaves their recent asks, as it leaves the snapshot's, and one
			// they unarchived comes back where it closed.
			if (ask.archivedAt !== undefined) {
				return { ...state, open, recent };
			}

			return { ...state, open, recent: inOrder([ask, ...recent], "recent") };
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
 * lies between, and is kept meanwhile in `heard`.
 */
export const mergeInboxes = (
	own: InboxState,
	workspace: InboxState,
	paged: PagedAsks,
): InboxState => {
	const refusal = own.refusal ?? workspace.refusal;

	const status =
		own.status === "stopped" || workspace.status === "stopped"
			? "stopped"
			: own.status === "live" && workspace.status === "live"
				? "live"
				: own.status === "reconnecting" || workspace.status === "reconnecting"
					? "reconnecting"
					: "connecting";

	const latest = new Map<string, Ask>();

	for (const asks of [
		own.open,
		own.recent,
		own.heard.values(),
		workspace.open,
		workspace.recent,
		workspace.heard.values(),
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

	const [open, recent] = [moreOf("open"), moreOf("recent")];
	const stops = { open, recent };

	/** Whether an ask is in its list, open or `recent` by whether it is closed, down to its stop. */
	const inList = (ask: Ask) => {
		const list = ask.status === "closed" ? "recent" : "open";
		const more = stops[list];
		const stop = more === undefined ? undefined : positionOf(more);

		return stop === undefined || reaches(stop, askPosition(ask, list));
	};

	const shown = asks.filter(inList);

	const merged: InboxState = {
		status,
		open: inOrder(
			shown.filter((ask) => ask.status !== "closed"),
			"open",
		),
		recent: inOrder(
			shown.filter((ask) => ask.status === "closed"),
			"recent",
		),
		more: carriesOn(open, recent),
		heard: new Map(asks.flatMap((ask) => (inList(ask) ? [] : [[askKey(ask), ask] as const]))),
		// The own feed says of the person alone, and the workspace's of everyone else.
		paused: new Map([...workspace.paused, ...own.paused]),
	};

	return refusal === undefined ? merged : { ...merged, refusal };
};

/**
 * When the pause someone's asks are in at `now`, in ms, ends by itself, or nothing when they are in
 * none: nothing on one can be moved on until then.
 */
export const pausedUntil = (
	state: Pick<InboxState, "paused">,
	owner: string,
	now: number,
): string | undefined => {
	const until = state.paused.get(owner);

	return until !== undefined && Date.parse(until) > now ? until : undefined;
};
