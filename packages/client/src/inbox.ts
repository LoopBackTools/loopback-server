import type { Ask, ServerEvent, UnknownEvent } from "@loopbacktools/contract/schema";

/** How many closed asks a snapshot carries: the size of a first page. */
export const RECENT_LIMIT = 50;

/** The inbox as a frontend renders it, kept current from the event socket. */
export interface InboxState {
	/**
	 * `connecting` until the first snapshot arrives, `live` while the socket is up, and
	 * `reconnecting` after it drops, until the next snapshot replaces everything.
	 */
	readonly status: "connecting" | "live" | "reconnecting";
	/** Open asks, newest first. */
	readonly open: readonly Ask[];
	/** Closed asks, most recently closed first. */
	readonly recent: readonly Ask[];
	/**
	 * Where each list carries on, as a cursor to pass to `history` (with `open: true` for the open
	 * list); a list absent here has no more. Set by each snapshot.
	 */
	readonly more?: { readonly open?: string; readonly recent?: string };
}

/**
 * What the event stream yields: the server's frames it can read, and the socket dropping. A frame of
 * a type this client doesn't know is skipped before it gets here.
 */
export type InboxEvent = Exclude<ServerEvent, UnknownEvent> | { readonly type: "disconnected" };

export const initialInbox: InboxState = { status: "connecting", open: [], recent: [] };

const newestFirst = (a: Ask, b: Ask) =>
	a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;

/** The inbox after one event. Pure, so any frontend can keep its own copy with it. */
export const applyEvent = (state: InboxState, event: InboxEvent): InboxState => {
	switch (event.type) {
		case "snapshot":
			return {
				status: "live",
				open: event.snapshot.open,
				recent: event.snapshot.recent,
				more: {
					...(event.snapshot.nextOpen === undefined ? {} : { open: event.snapshot.nextOpen }),
					...(event.snapshot.nextRecent === undefined ? {} : { recent: event.snapshot.nextRecent }),
				},
			};
		case "disconnected":
			return state.status === "connecting" ? state : { ...state, status: "reconnecting" };
		case "ask.opened":
		case "ask.updated": {
			const { ask } = event;
			const open = state.open.filter((item) => item.id !== ask.id);
			const recent = state.recent.filter((item) => item.id !== ask.id);
			return ask.status === "closed"
				? { ...state, open, recent: [ask, ...recent] }
				: { ...state, open: [...open, ask].toSorted(newestFirst), recent };
		}
	}
};

/** Open asks waiting on the person rather than on an agent. */
export const awaitingHuman = (state: InboxState): readonly Ask[] =>
	state.open.filter((ask) => ask.status === "awaiting_human");
