import { MAX_ASK_BYTES } from "@loopbacktools/contract";
import type { Change } from "@loopbacktools/contract/room";
import { MAX_EDIT_INSERT_BYTES } from "@loopbacktools/contract/room";
import type { SocketEnd } from "./ends.ts";

/**
 * How many recent updates the room keeps of each document, for a client that reconnects to catch up
 * from.
 */
export const RING_SIZE = 200;

/**
 * The header a room's parent, its thread's owner's store, sets on the upgrade it builds itself to
 * say whom the room admits: no client's header ever reaches the room.
 */
export const ADMIT_HEADER = "x-loopback-room-admit";

/**
 * The most code points the name a person goes by in a room may hold: as many as the shipped gates
 * show (`NAME_MAX`, src/names.ts, which the core can't import), and few enough that whom a room
 * admits fits a socket's attachment, which holds at most 16 KiB.
 */
export const PEER_NAME_MAX = 100;

/** The name a person goes by in a room: the one they gave, cut to `PEER_NAME_MAX` code points. */
export const peerName = (name: string): string => Array.from(name).slice(0, PEER_NAME_MAX).join("");

/**
 * Whom a room's parent admits: a person, by their id and name, whether they may edit, their epoch,
 * how many pointer frames, and as many selection frames, the room relays from their socket a
 * second (`hz`, the deployment's `Budgets.roomHz`), and when their socket ends (`until`).
 */
export interface AdmitPeer {
	readonly id: string;
	readonly name: string;
	readonly kind: "person";
	readonly canEdit: boolean;
	readonly epoch: number;
	readonly hz: number;
	readonly until: SocketEnd;
}

/**
 * A socket's budget of one kind of presence frame, pointers or selections: a bucket that holds `hz`
 * tokens, a second's worth, and refills at `hz` a second, continuously. A room keeps it in memory
 * alone, never stored.
 */
export interface Bucket {
	readonly tokens: number;
	/** When it was last read, in ms since the epoch. */
	readonly at: number;
}

/** A full bucket, as of `now`: a socket's, as it is admitted. */
export const fullBucket = (hz: number, now: number): Bucket => ({ tokens: hz, at: now });

/**
 * Takes a token from a bucket as of `now`, once it has refilled for the time since it was last
 * read: the bucket after, and whether it held one to take. A frame it held none for is dropped.
 */
export const takeToken = (
	bucket: Bucket,
	hz: number,
	now: number,
): { readonly bucket: Bucket; readonly taken: boolean } => {
	const tokens = Math.min(hz, bucket.tokens + (Math.max(0, now - bucket.at) * hz) / 1000);

	return tokens >= 1
		? { bucket: { tokens: tokens - 1, at: now }, taken: true }
		: { bucket: { tokens, at: now }, taken: false };
};

/** How many times its rate a socket's pointers, selections and hellos may come to in one window. */
export const FLOOD_FACTOR = 4;

/**
 * A socket's fixed window of the pointer, selection and hello frames it sent: when it began, and
 * how many it has counted. Kept in memory alone, as a bucket is.
 */
export interface Window {
	readonly began: number;
	readonly count: number;
}

/**
 * Counts a frame as of `now`: the first opens a window, and the first a second or more after the
 * window began opens the next.
 */
export const counted = (window: Window | undefined, now: number): Window =>
	window === undefined || now - window.began >= 1000
		? { began: now, count: 1 }
		: { began: window.began, count: window.count + 1 };

/** Whether a window has counted more frames than `FLOOD_FACTOR` times the socket's rate. */
export const flooded = (window: Window, hz: number): boolean => window.count > FLOOD_FACTOR * hz;

/** Which working source: one block of one version of a thread. */
export interface DocKey {
	readonly version: number;
	readonly block: number;
}

/** The name a document goes by on the wire and in the room. */
export const docId = (key: DocKey): string => `v${key.version}.b${key.block}`;

/** The source after an edit, or why the edit was refused. */
export type Applied =
	| { readonly ok: true; readonly source: string }
	| { readonly ok: false; readonly reason: "invalid" | "too-large" };

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const isHighSurrogate = (unit: number) => unit >= 0xd8_00 && unit <= 0xdb_ff;

const isLowSurrogate = (unit: number) => unit >= 0xdc_00 && unit <= 0xdf_ff;

/** Whether an offset into a source falls between the two halves of a surrogate pair. */
const splitsPair = (source: string, offset: number): boolean =>
	offset > 0 &&
	offset < source.length &&
	isHighSurrogate(source.charCodeAt(offset - 1)) &&
	isLowSurrogate(source.charCodeAt(offset));

/**
 * Applies an edit's changes to a source. Every offset reads against the original source, so the
 * changes must be in order and not overlap, and each is a safe whole number, which the decoder's
 * check on a frame also holds. Refuses as `invalid` an edit that would bring in text
 * that isn't well formed: an insert that isn't, or an offset between the halves of a surrogate
 * pair. A source seeded with a lone surrogate still takes edits elsewhere: only what an edit brings
 * in is judged. Refuses as `too-large` one that inserts more than `MAX_EDIT_INSERT_BYTES` or leaves
 * a source over `MAX_ASK_BYTES`.
 */
export const applyChanges = (source: string, changes: ReadonlyArray<Change>): Applied => {
	let end = 0;

	for (const change of changes) {
		if (
			!Number.isSafeInteger(change.from) ||
			!Number.isSafeInteger(change.to) ||
			change.from < end ||
			change.to < change.from ||
			change.to > source.length
		) {
			return { ok: false, reason: "invalid" };
		}

		if (
			!change.insert.isWellFormed() ||
			splitsPair(source, change.from) ||
			splitsPair(source, change.to)
		) {
			return { ok: false, reason: "invalid" };
		}

		end = change.to;
	}

	let inserted = 0;

	for (const change of changes) {
		inserted += byteLength(change.insert);
	}

	if (inserted > MAX_EDIT_INSERT_BYTES) {
		return { ok: false, reason: "too-large" };
	}

	let result = "";
	let at = 0;

	for (const change of changes) {
		result += source.slice(at, change.from) + change.insert;

		at = change.to;
	}

	result += source.slice(at);

	if (byteLength(result) > MAX_ASK_BYTES) {
		return { ok: false, reason: "too-large" };
	}

	return { ok: true, source: result };
};
