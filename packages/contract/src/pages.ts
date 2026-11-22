/**
 * Where a list of asks stands: a position is when an ask was last put in order (created while it is
 * open, closed once it is closed, in ms) and its id, and a list runs newest first. A cursor is that
 * position written `<at>_<id>`, documented and not opaque, so a client can compare the cursors of
 * two feeds. `<at>_` with no id means "before this moment".
 */
export interface Position {
	readonly at: number;
	readonly id: string;
}

/** The cursor that names a position. */
export const cursorOf = (position: Position): string => `${position.at}_${position.id}`;

/** A cursor as `cursorOf` writes one: a moment in ms, with no leading zero, and an id. */
const CURSOR = /^(0|[1-9]\d*)_(.*)$/s;

/**
 * The position a cursor names, or `undefined` for a string `cursorOf` could not have written, as
 * one whose moment has a leading zero: `050_x` would name the moment `50_x` does, which it never
 * writes.
 */
export const positionOf = (cursor: string): Position | undefined => {
	const match = CURSOR.exec(cursor);

	if (match === null) {
		return undefined;
	}

	const at = Number(match[1]);

	return Number.isSafeInteger(at) ? { at, id: match[2] ?? "" } : undefined;
};

/** Whether `a` comes before `b` in a list: later first, and for the same moment, the greater id. */
export const isNewer = (a: Position, b: Position): boolean =>
	a.at !== b.at ? a.at > b.at : a.id > b.id;

/**
 * Whether a list that stops at `stop` holds `position`: the stop itself, and everything newer. A
 * page, or a merge of pages, that carries on past `stop` shows only these, so it skips nothing
 * that lies before the stop.
 */
export const reaches = (stop: Position, position: Position): boolean =>
	(position.at === stop.at && position.id === stop.id) || isNewer(position, stop);

/** What an ask's position is read from: its id and its times, as every revision's asks carry them. */
export interface Placed {
	readonly id: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt?: string | undefined;
}

/** The two lists an inbox pages through: asks still open, and asks closed (`recent`). */
export type List = "open" | "recent";

/**
 * How many asks a page of a list holds when its caller doesn't say, and how many of each list a
 * snapshot starts from: a client that loads a page's worth finds out whether the list carries on.
 */
export const PAGE_SIZE = 50;

/**
 * Where an ask stands in a list: when it was created, in the open list, and when it closed, in the
 * list of closed asks (`recent`).
 */
export const askPosition = (ask: Placed, list: List): Position => ({
	at: Date.parse(list === "open" ? ask.createdAt : (ask.closedAt ?? ask.updatedAt)),
	id: ask.id,
});
