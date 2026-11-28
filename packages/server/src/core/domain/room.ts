import type { Change } from "@loopbacktools/contract/room";
import { MAX_EDIT_INSERT_BYTES } from "@loopbacktools/contract/room";

import { MAX_ASK_BYTES } from "./ask.ts";

/** How many recent updates the room keeps of each document, for a client that reconnects to catch up from. */
export const RING_SIZE = 200;

/**
 * The header a room's parent, its thread's owner's store, sets on the upgrade it builds itself to
 * say whom the room admits: no client's header ever reaches the room.
 */
export const ADMIT_HEADER = "x-loopback-room-admit";

/** Whom a room's parent admits: a person, by their id and name, whether they may edit, and their epoch. */
export interface AdmitPeer {
	readonly id: string;
	readonly name: string;
	readonly kind: "person";
	readonly canEdit: boolean;
	readonly epoch: number;
}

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

/**
 * Applies an edit's changes to a source. Every offset reads against the original source, so the
 * changes must be in order and not overlap. Refuses an edit that inserts more than
 * `MAX_EDIT_INSERT_BYTES` or leaves a source over `MAX_ASK_BYTES`.
 */
export const applyChanges = (source: string, changes: ReadonlyArray<Change>): Applied => {
	let end = 0;

	for (const change of changes) {
		if (change.from < end || change.to < change.from || change.to > source.length) {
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
