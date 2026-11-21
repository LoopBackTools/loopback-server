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

const CURSOR = /^(\d+)_(.*)$/s;

/** The position a cursor names, or `undefined` for a string `cursorOf` could not have written. */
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

/**
 * Where an ask stands in a list: when it was created, in the open list, and when it closed, in the
 * list of closed asks (`recent`).
 */
export const askPosition = (ask: Placed, list: "open" | "recent"): Position => ({
	at: Date.parse(list === "open" ? ask.createdAt : (ask.closedAt ?? ask.updatedAt)),
	id: ask.id,
});
