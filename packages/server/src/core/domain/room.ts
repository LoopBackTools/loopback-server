import { MAX_ASK_BYTES } from "./ask.ts";

/** The most text one edit may insert, in UTF-8 bytes, so a single frame cannot grow a source by much. */
export const MAX_EDIT_INSERT_BYTES = 32 * 1024;

/** The most one client frame may hold, in bytes. */
export const MAX_FRAME_BYTES = 64 * 1024;

/** How many recent updates the ring keeps, across all documents. */
export const RING_SIZE = 200;

/** Which working source: one block of one version of a thread. */
export interface DocKey {
	readonly version: number;
	readonly block: number;
}

/** The name a document goes by on the wire and in the ring. */
export const docId = (key: DocKey): string => `v${key.version}.b${key.block}`;

/**
 * One replacement in a document's source. Offsets are UTF-16 positions into the source before the
 * edit, as a CodeMirror ChangeSet's JSON gives them.
 */
export interface Change {
	readonly from: number;
	readonly to: number;
	readonly insert: string;
}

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

/** An accepted edit as it is handed on to every client. `rev` is the revision after the update. */
export interface Update {
	readonly doc: string;
	readonly rev: number;
	readonly changes: ReadonlyArray<Change>;
	readonly says: string;
	readonly by: string;
	readonly client: string;
}

/**
 * The most recent updates, oldest first, so a client that reconnects can catch up from the revision
 * it last saw instead of taking the whole source again. It holds at most `size` updates across all
 * documents.
 */
export class Ring {
	private readonly updates: Array<Update> = [];

	constructor(private readonly size = RING_SIZE) {}

	push(update: Update): void {
		this.updates.push(update);

		if (this.updates.length > this.size) {
			this.updates.shift();
		}
	}

	/**
	 * The updates to a document after `rev`, in order, or `undefined` when the ring no longer holds
	 * the update after `rev` and the client has to take the whole source.
	 */
	since(doc: string, rev: number): ReadonlyArray<Update> | undefined {
		const mine = this.updates.filter((update) => update.doc === doc);
		const first = mine[0];

		if (first === undefined || first.rev > rev + 1) {
			return undefined;
		}

		return mine.filter((update) => update.rev > rev);
	}
}
