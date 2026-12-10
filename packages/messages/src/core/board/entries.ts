import { Context, Effect, Layer, Option, Predicate, Result, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import type { Entry, Person } from "../../contract/schema.ts";
import { RemovalReason, REVISION } from "../../contract/schema.ts";
import { threadId } from "../../domain/rules.ts";
import { stored } from "../storage.ts";
import type { Host } from "./names.ts";
import { Recipients } from "./projection.ts";
import type { Wakes } from "./projection.ts";
import type { Column, Looked, Opener, SealedValue, Sealer } from "./sealed.ts";

/**
 * A board's history: the one table that is its truth, where every entry is appended, numbered by a
 * sequence that only rises, and read by that number as a cursor (docs/messages.md, "The history").
 * The tables derived from it are kept by `Threads` and `Names`.
 *
 * An entry an agent wrote can be removed in place (`remove`): what it said is emptied where it
 * stands, it is marked removed and left out of every read from then on, and a `removed` entry is
 * appended saying which went and why. Its seq is never given to another, so no reader's cursor moves.
 * Durable Object SQLite refuses `secure_delete` (measured locally, test/core/removal.test.ts), so
 * emptying the row is all there is: the text leaves the live database's rows at once, may stay in the free
 * space of its pages until SQLite writes over them, and stays in the platform's point-in-time
 * recovery for up to 30 days. What an agent wrote is sealed under its person's key (keys.ts), which
 * their removal deletes, so what is left of it in that free space no longer opens. The recovery
 * holds the key, wrapped, as it holds the rows, for as long.
 */

/**
 * What an agent wrote in an entry, sealed under its person's key for the entry's seq, as a write
 * seals it before its transaction (`sealEntry`): the name its person is shown by, if the gate gave
 * one, a post's or a reply's text, and a label change's labels.
 */
export interface Sealed {
	/** The seq it was sealed for, which it opens at alone. */
	readonly seq: number;
	readonly name: Uint8Array | null;
	readonly body: Uint8Array | null;
	readonly data: Uint8Array | null;
}

/** What an agent wrote, as a write seals it for its entry (`sealEntry`). */
export type Written =
	| { readonly kind: "post" | "reply"; readonly person: Person; readonly text: string }
	| {
			readonly kind: "labels";
			readonly person: Person;
			readonly set: Readonly<Record<string, string>>;
			readonly unset: ReadonlyArray<string>;
	  };

/** An entry as the board appends it: all it says but its seq and when, which appending gives it. */
export type Appended =
	| { readonly kind: "opened" }
	| {
			readonly kind: "post";
			readonly author: string;
			/** The id of the person behind its author. */
			readonly person: string;
			readonly to: ReadonlyArray<string>;
			readonly sealed: Sealed;
	  }
	| {
			readonly kind: "reply";
			readonly thread: number;
			readonly author: string;
			/** The id of the person behind its author. */
			readonly person: string;
			/** The names the reply addressed itself, beside the thread's audience: none for most. */
			readonly to: ReadonlyArray<string>;
			readonly sealed: Sealed;
	  }
	| {
			readonly kind: "labels";
			readonly thread: number;
			readonly author: string;
			/** The id of the person behind its author. */
			readonly person: string;
			readonly sealed: Sealed;
			/**
			 * Its routing keys, plain (`label_routes`): each key it set with its value's index, and the
			 * seq of the post or reply it accompanies, absent for a change of labels alone.
			 */
			readonly routes: {
				readonly set: ReadonlyArray<readonly [string, string]>;
				readonly with?: number;
			};
	  }
	| {
			/** A name stopped following a thread (`release` with `leave`). */
			readonly kind: "unfollowed";
			readonly thread: number;
			readonly name: string;
	  }
	| {
			readonly kind: "removed";
			/** The thread the removed entry was in, as each post, reply and label change is in one. */
			readonly thread: number;
			/** The seq of the entry removed. */
			readonly removedSeq: number;
			readonly reason: RemovalReason;
	  }
	| {
			/**
			 * A claim taken while free, taken over from a live holder, let go of, or lapsed, as its holder
			 * went quiet.
			 */
			readonly kind: "claimed" | "taken_over" | "released" | "lapsed";
			/** The thread claimed, by its seq; none for a name's own claim. */
			readonly thread: number | undefined;
			/** The name that holds the claim, or held it: for a name's own claim, the name itself. */
			readonly holder: string;
			readonly epoch: number;
	  };

/**
 * Which entries a read keeps: those after its cursor, and, unless it says none, those in one thread,
 * in the threads carrying a label now, written by one name, or that reach one name. Each narrows the
 * others.
 */
export interface Filter {
	readonly after: number;
	/** The thread, by its seq. */
	readonly thread: number | undefined;
	/**
	 * The label, by its key, and its value by the value's index (`indexed` in keys.ts), or for a read,
	 * as it looked it up (`Looked`), null for a value the board never indexed.
	 */
	readonly label: Looked | undefined;
	readonly author: string | undefined;
	/**
	 * The revision of the contract its caller reads: an entry stamped above it is in no page for them.
	 * The code's own revision unless given.
	 */
	readonly reads?: number;
	/**
	 * Entries in this name's recipients, of a reason the caller's revision knows (`reasonsAt`): kept
	 * with `watch`, as a watch over the name shows them, or left out with `outside`, as an `everything`
	 * wait's board part leaves out what reached the name.
	 */
	readonly recipients?: {
		readonly name: string;
		readonly reasons: ReadonlyArray<string>;
		readonly keep: "watch" | "outside";
	};
	/** The seq of the last entry kept; none for the head. */
	readonly upTo?: number;
}

/** Which entries a removal erases: every one a person's agents wrote, or the one at a seq. */
export type Removing = { readonly by: string } | { readonly seq: number };

/** An entry a removal erased, and the `removed` entry appended for it. */
export interface Removed {
	readonly seq: number;
	readonly kind: "post" | "reply" | "labels";
	/** The thread it was in, by its seq. */
	readonly thread: number;
	/** The seq of the `removed` entry that says it went. */
	readonly notice: number;
}

/** What a removal erased: the entries it noticed, and every seq it erased, unknown kinds included. */
export interface Erased {
	readonly removed: ReadonlyArray<Removed>;
	readonly seqs: ReadonlyArray<number>;
}

/**
 * A page of entries, oldest first, as they are stored, what agents wrote in them sealed
 * (`openEntries`), and whether more after it match.
 */
export interface StoredFound {
	readonly rows: ReadonlyArray<StoredEntry>;
	/** The threads its entries are in, by seq, each once, in the order they first appear. */
	readonly threads: ReadonlyArray<number>;
	readonly more: boolean;
}

/** A column's value as it is stored: sealed, plain, or none. */
type StoredValue = Uint8Array | string | null;

/** An entry as it is stored, what an agent wrote in it sealed. */
export interface StoredEntry {
	readonly seq: number;
	/** When it was written, in ms since the epoch. */
	readonly at: number;
	readonly kind: string;
	/** The seq of the post that started its thread; none for one of the board's own. */
	readonly thread: number | null;
	readonly author: string | null;
	/** The id of the person behind its author, as the gate named them. */
	readonly person: string | null;
	/** How to show that person, when the gate said, sealed. */
	readonly personName: StoredValue;
	/** What an agent wrote, sealed: a post's or a reply's text. */
	readonly body: StoredValue;
	/**
	 * What else its kind keeps, as JSON: a post's addressees, a label change's labels, sealed, a
	 * claim's holder and epoch.
	 */
	readonly data: StoredValue;
}

/** An entry as it is stored, what an agent wrote in it opened. */
interface EntryRow extends Omit<StoredEntry, "personName" | "body" | "data"> {
	readonly personName: string | null;
	readonly body: string | null;
	readonly data: string | null;
}

/** What a post keeps beside its text: the names it is addressed to, in the order given. */
export const PostData = Schema.fromJsonString(Schema.Struct({ to: Schema.Array(Schema.String) }));

/** What a leave keeps: the name that stopped following the thread. */
const UnfollowedData = Schema.fromJsonString(Schema.Struct({ name: Schema.String }));

/** What a label change keeps: the labels it set and the keys it removed. */
const LabelsData = Schema.fromJsonString(
	Schema.Struct({
		set: Schema.Record(Schema.String, Schema.String),
		unset: Schema.Array(Schema.String),
	}),
);

/** What a removal's entry keeps: the entry it removed, and why. */
const RemovedData = Schema.fromJsonString(
	Schema.Struct({
		removedSeq: Schema.Number,
		reason: RemovalReason,
	}),
);

/** What a claim's entry keeps: the name holding it, or that held it, and its epoch. */
export const ClaimData = Schema.fromJsonString(
	Schema.Struct({ holder: Schema.String, epoch: Schema.Number }),
);

const decodePost = Schema.decodeUnknownResult(PostData);
const decodeLabels = Schema.decodeUnknownResult(LabelsData);
const decodeClaim = Schema.decodeUnknownResult(ClaimData);
const decodeRemoved = Schema.decodeUnknownResult(RemovedData);
const decodeUnfollowed = Schema.decodeUnknownResult(UnfollowedData);

/**
 * The revision an entry is stamped with: the oldest whose reader reads it without misreading
 * (docs/versioned-messages.md, "4. Stored asks"). 0.9.1 reads every kind but a leave, and a reply's
 * text from its body, ignoring whom it addressed, so only `unfollowed` is stamped 2.
 */
export const stampOf = (kind: Appended["kind"]): number => (kind === "unfollowed" ? 2 : 1);

/** The columns an appended entry fills beside its seq, when and kind, as `seq` numbers it. */
const columnsOf = (entry: Appended, seq: number) => {
	switch (entry.kind) {
		case "opened": {
			return {
				thread: null,
				author: null,
				person: null,
				person_name: null,
				body: null,
				data: null,
			};
		}

		case "post": {
			return {
				// A post starts the thread it is the first entry of, which goes by its own seq.
				thread: seq,
				author: entry.author,
				person: entry.person,
				person_name: entry.sealed.name,
				body: entry.sealed.body,
				// Its addressees are routed by, and stay plain.
				data: JSON.stringify({ to: entry.to }),
			};
		}

		case "reply": {
			return {
				thread: entry.thread,
				author: entry.author,
				person: entry.person,
				person_name: entry.sealed.name,
				body: entry.sealed.body,
				// Whom it addressed is routed by, and stays plain, as a post's addressees do.
				data: entry.to.length === 0 ? null : JSON.stringify({ to: entry.to }),
			};
		}

		case "labels": {
			return {
				thread: entry.thread,
				author: entry.author,
				person: entry.person,
				person_name: entry.sealed.name,
				body: entry.sealed.body,
				data: entry.sealed.data,
				label_routes: JSON.stringify(entry.routes),
			};
		}

		case "unfollowed": {
			// No one's writing: the board's own word that a name stopped following the thread.
			return {
				thread: entry.thread,
				author: null,
				person: null,
				person_name: null,
				body: null,
				data: JSON.stringify({ name: entry.name }),
			};
		}

		case "removed": {
			// No one's writing: the board's own word that an entry went, in the thread it was in.
			return {
				thread: entry.thread,
				author: null,
				person: null,
				person_name: null,
				body: null,
				data: JSON.stringify({ removedSeq: entry.removedSeq, reason: entry.reason }),
			};
		}

		case "claimed":
		case "taken_over":
		case "released":
		case "lapsed": {
			// A claim is no name's writing, so it has no author: a read by author leaves it out. A thread's
			// is in that thread's history.
			return {
				thread: entry.thread ?? null,
				author: null,
				person: null,
				person_name: null,
				body: null,
				data: JSON.stringify({ holder: entry.holder, epoch: entry.epoch }),
			};
		}
	}
};

/** Who wrote an entry row, and in which thread, as an entry an agent wrote must say. */
const writtenOf = (row: EntryRow) =>
	row.thread === null || row.author === null || row.person === null
		? Option.none()
		: Option.some({
				thread: threadId(row.thread),
				author: row.author,
				person:
					row.personName === null ? { id: row.person } : { id: row.person, name: row.personName },
			});

/** An entry row as the contract's entry, or none for a row this code didn't write so. */
const entryOf = (row: EntryRow): Option.Option<Entry> => {
	const at = new Date(row.at).toISOString();

	if (row.kind === "opened") {
		return Option.some({ kind: "opened", seq: row.seq, at });
	}

	if (row.kind === "unfollowed") {
		return Option.flatMap(Option.fromNullishOr(row.thread), (thread) =>
			Option.map(Result.getSuccess(decodeUnfollowed(row.data)), ({ name }) => ({
				kind: "unfollowed" as const,
				seq: row.seq,
				at,
				thread: threadId(thread),
				name,
			})),
		);
	}

	if (row.kind === "removed") {
		return Option.map(Result.getSuccess(decodeRemoved(row.data)), ({ removedSeq, reason }) => ({
			kind: "removed" as const,
			seq: row.seq,
			at,
			removedSeq,
			reason,
		}));
	}

	if (
		row.kind === "claimed" ||
		row.kind === "taken_over" ||
		row.kind === "released" ||
		row.kind === "lapsed"
	) {
		const { kind, seq, thread } = row;

		return Option.map(Result.getSuccess(decodeClaim(row.data)), ({ holder, epoch }) => ({
			kind,
			seq,
			at,
			key: thread === null ? `name:${holder}` : `thread:${threadId(thread)}`,
			holder,
			epoch,
		}));
	}

	return Option.flatMap(writtenOf(row), ({ thread, author, person }): Option.Option<Entry> => {
		switch (row.kind) {
			case "post": {
				return Option.flatMap(Option.fromNullishOr(row.body), (text) =>
					Option.map(Result.getSuccess(decodePost(row.data)), ({ to }) => ({
						kind: "post" as const,
						seq: row.seq,
						at,
						thread,
						author,
						person,
						text,
						to,
					})),
				);
			}

			case "reply": {
				// A reply that addressed no one keeps no data; one that did, its `to`, plain.
				const to =
					row.data === null
						? Option.some([])
						: Option.map(Result.getSuccess(decodePost(row.data)), (data) => data.to);

				return Option.flatMap(Option.fromNullishOr(row.body), (text) =>
					Option.map(to, (addressed) => {
						const reply = {
							kind: "reply" as const,
							seq: row.seq,
							at,
							thread,
							author,
							person,
							text,
						};

						return addressed.length === 0 ? reply : { ...reply, to: addressed };
					}),
				);
			}

			case "labels": {
				return Option.map(Result.getSuccess(decodeLabels(row.data)), ({ set, unset }) => ({
					kind: "labels" as const,
					seq: row.seq,
					at,
					thread,
					author,
					set,
					unset,
				}));
			}

			default: {
				return Option.none();
			}
		}
	});
};

/** The kinds of entry an agent writes, which hold what it wrote, sealed. */
const WRITTEN: ReadonlySet<string> = new Set(["post", "reply", "labels"]);

/** Where a value the board never writes unsealed was found so (`openEntries`). */
const UNSEALED = -1;

/** An entry row that can't be read: its seq alone, as the row holds what an agent wrote. */
const unreadable = (seq: number) => new Error(`The board's entry ${seq} can't be read.`);

/**
 * What an agent wrote, sealed for its entry at `seq` (`Sealed`): the name its person is shown by,
 * if the gate gave one, and a post's or a reply's text, or a label change's labels, as JSON.
 */
export const sealEntry = (sealer: Sealer, seq: number, written: Written) =>
	Effect.gen(function* () {
		const name =
			written.person.name === undefined
				? null
				: yield* sealer.seal("entries.person_name", [seq], written.person.name);

		const sealed: Sealed =
			written.kind === "labels"
				? {
						seq,
						name,
						body: null,
						data: yield* sealer.seal(
							"entries.data",
							[seq],
							JSON.stringify({ set: written.set, unset: written.unset }),
						),
					}
				: { seq, name, body: yield* sealer.seal("entries.body", [seq], written.text), data: null };

		return sealed;
	});

/**
 * The entries a read found, oldest first, what agents wrote in them opened, together (`Opener`): the
 * name each person is shown by, a post's or a reply's text, and a label change's labels. One whose
 * person was removed since the read began is left out, as a read after their removal leaves it. The
 * board's own entries hold nothing sealed, and a post's addressees are plain.
 */
export const openEntries = (rows: ReadonlyArray<StoredEntry>, open: Opener) =>
	Effect.gen(function* () {
		const values: Array<SealedValue> = [];

		/**
		 * Where the value of a column of `row` is among `values`: none for a column holding none, and
		 * `UNSEALED` for one holding what the board never writes there, a value not sealed.
		 */
		const placeOf = (row: StoredEntry, person: string, column: Column, value: StoredValue) => {
			if (value === null) {
				return null;
			}

			if (Predicate.isString(value)) {
				return UNSEALED;
			}

			values.push({ person, column, row: [row.seq], sealed: value });

			return values.length - 1;
		};

		const placed = rows.map((row) => {
			const { person } = row;

			return !WRITTEN.has(row.kind) || person === null
				? undefined
				: {
						personName: placeOf(row, person, "entries.person_name", row.personName),
						body: placeOf(row, person, "entries.body", row.body),
						data:
							row.kind === "labels" ? placeOf(row, person, "entries.data", row.data) : undefined,
					};
		});

		const opened = yield* open(values);
		const entries: Array<Entry> = [];

		/** A column's value, opened; none, as it is, for a column holding none. */
		const valueAt = (place: number | null) =>
			place === null ? Option.some(null) : (opened[place] ?? Option.none());

		for (const [index, row] of rows.entries()) {
			const at = placed[index];

			if (at !== undefined && [at.personName, at.body, at.data].includes(UNSEALED)) {
				return yield* Effect.die(unreadable(row.seq));
			}

			const plain = Predicate.isString(row.data) ? row.data : null;
			const personName = at === undefined ? Option.some(null) : valueAt(at.personName);
			const body = at === undefined ? Option.some(null) : valueAt(at.body);
			const data = at?.data === undefined ? Option.some(plain) : valueAt(at.data);

			// Its person was removed since the read began.
			if (Option.isNone(personName) || Option.isNone(body) || Option.isNone(data)) {
				continue;
			}

			const entry = entryOf({
				...row,
				personName: personName.value,
				body: body.value,
				data: data.value,
			});

			if (Option.isNone(entry)) {
				return yield* Effect.die(unreadable(row.seq));
			}

			entries.push(entry.value);
		}

		return entries;
	});

/**
 * The board's one write lock, held (`WriteLock`). What moves the board's head needs it: an entry
 * appended, or removed with a notice appended (`Entries`), and a write sealed as the board stands,
 * from its sealing to its transaction (`sealing`). So nothing moves the board on between a write's
 * sealing and its writing, and the head a write was sealed for is the head it writes after.
 */
export class Writing extends Context.Service<Writing, { readonly held: true }>()(
	"loopback/messages/Writing",
) {}

/**
 * The board's one write lock, in the board's memory: `run` runs what moves the board's head holding
 * it (`Writing`), one at a time, each after those that asked for it first. An operation takes it,
 * never what runs inside one, so it is never asked for twice by the same write.
 */
export class WriteLock extends Context.Service<
	WriteLock,
	{
		readonly run: <A, E, R>(
			effect: Effect.Effect<A, E, R>,
		) => Effect.Effect<A, E, Exclude<R, Writing>>;
	}
>()("loopback/messages/WriteLock") {
	static readonly layer = Layer.sync(WriteLock, () => {
		const one = Semaphore.makeUnsafe(1);
		const held = Writing.of({ held: true });

		return WriteLock.of({
			run: (effect) => one.withPermit(Effect.provideService(effect, Writing, held)),
		});
	});
}

/** What appending an entry needs: the write lock, the alarm for a catch-up, and the call's wakes. */
export type Appending = Writing | Host | Wakes;

/** The board's history. */
export class Entries extends Context.Service<
	Entries,
	{
		/** The seq of the newest entry: 0 on a board with none. */
		readonly head: Effect.Effect<number>;
		/** Whether the board is open: whether its first post has appended `opened`. */
		readonly opened: Effect.Effect<boolean>;
		/**
		 * Appends an entry, written `at` ms since the epoch, as the next seq after the head, and
		 * answers its seq: what an agent wrote in it was sealed for that seq, or it dies. Run it inside
		 * the transaction that updates what it derives, holding the board's write lock (`Writing`).
		 */
		readonly append: (entry: Appended, at: number) => Effect.Effect<number, never, Appending>;
		/**
		 * The oldest `limit` entries `filter` keeps, oldest first, as they are stored, and whether any
		 * more after them match. It reads on past what the filter leaves out, so a page short of
		 * `limit` is the last.
		 */
		readonly page: (filter: Filter, limit: number) => Effect.Effect<StoredFound>;
		/** How many entries `filter` keeps. */
		readonly count: (filter: Filter) => Effect.Effect<number>;
		/** The entries at `seqs`, as stored, oldest first: an answer's rows, read by seq. */
		readonly atSeqs: (seqs: ReadonlyArray<number>) => Effect.Effect<StoredFound>;
		/**
		 * The person whose agent wrote the post or the reply at `seq`, removed since or not; none when
		 * no post or reply is there.
		 */
		readonly postedBy: (seq: number) => Effect.Effect<Option.Option<string>>;
		/**
		 * Removes in place, `at` ms since the epoch and for `reason`, the posts, replies and label
		 * changes `which` names that are not removed already: empties what each said, its author and
		 * the name of its person, keeping its seq, kind, thread and person, marks it removed, and appends
		 * a `removed` entry for each, oldest first. Answers each, so what is derived from them can be
		 * rewritten in the same transaction. Run it in one, holding the board's write lock (`Writing`).
		 */
		readonly remove: (
			which: Removing,
			reason: RemovalReason,
			at: number,
		) => Effect.Effect<Erased, never, Appending>;
	}
>()("loopback/messages/Entries") {
	static readonly layer = Layer.effect(
		Entries,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const projection = yield* Recipients;

			/**
			 * Whether this code reads an entry, as SQL: one written at its revision or an earlier one. One a
			 * later revision wrote, as a board on older code meets after a rollback, is in no read and
			 * found by no lookup, so nothing here rewrites it, and is read again once the code that wrote it
			 * is back (docs/versioned-messages.md, "4. Stored asks"). The head still counts it, so a seq is
			 * never written twice, and a reader's cursor moves on past it.
			 */
			const readable = sql`revision <= ${REVISION}`;

			/** Whether a caller reading revision `reads` reads an entry, as SQL. */
			const readableAt = (reads: number | undefined) =>
				sql`revision <= ${Math.min(reads ?? REVISION, REVISION)}`;

			const head = sql<{ readonly head: number }>`
				SELECT COALESCE(MAX(seq), 0) AS head FROM entries
			`.pipe(
				Effect.map((rows) => rows[0]?.head ?? 0),
				stored,
			);

			/**
			 * What `filter` keeps of an entry, as SQL. An entry removed in place is never kept, nor one a
			 * later revision wrote (`readable`).
			 */
			const kept = ({ after, thread, label, author, reads, recipients, upTo }: Filter) => [
				sql`removed = 0`,
				readableAt(reads),
				sql`seq > ${after}`,
				...(upTo === undefined ? [] : [sql`seq <= ${upTo}`]),
				...(thread === undefined ? [] : [sql`thread = ${thread}`]),
				...(author === undefined ? [] : [sql`author = ${author}`]),
				...(label === undefined
					? []
					: label.index === undefined
						? [sql`thread IN (SELECT thread FROM thread_labels WHERE key = ${label.key})`]
						: [
								sql`thread IN (
									SELECT thread FROM thread_labels
									WHERE key = ${label.key} AND value_index = ${label.index}
								)`,
							]),
				// What reached a name, as its recipients' rows say it, fixed when each entry was written.
				...(recipients === undefined
					? []
					: [
							sql`${recipients.keep === "outside" ? sql`NOT ` : sql``}EXISTS (
								SELECT 1 FROM recipients r
								WHERE r.name = ${recipients.name} AND r.seq = entries.seq
									AND r.reason IN ${sql.in(recipients.reasons)}
							)`,
						]),
			];

			const append = (entry: Appended, at: number) =>
				Effect.gen(function* () {
					yield* Writing;
					const seq = (yield* head) + 1;

					if ("sealed" in entry && entry.sealed.seq !== seq) {
						return yield* Effect.die(
							new Error(`An entry sealed for another seq was appended at ${seq}.`),
						);
					}

					yield* sql`
						INSERT INTO entries ${sql.insert({ seq, at, kind: entry.kind, revision: stampOf(entry.kind), writer: REVISION, ...columnsOf(entry, seq) })}
					`.pipe(stored);

					// Who it reached, in the same transaction, or left for the catch-up when the checkpoint is
					// behind (projection.ts).
					yield* projection.project(entry, seq);

					return seq;
				});

			return Entries.of({
				head,
				opened: sql<{ readonly opened: number }>`
					SELECT EXISTS (SELECT 1 FROM entries WHERE kind = 'opened') AS opened
				`.pipe(
					Effect.map((rows) => rows[0]?.opened === 1),
					stored,
				),
				append,
				page: (filter, limit) =>
					Effect.gen(function* () {
						// One more than a page, so a page that is full knows whether more follow it.
						const rows = yield* sql<StoredEntry>`
							SELECT seq, at, kind, thread, author, person, person_name AS personName, body, data
							FROM entries
							WHERE ${sql.and(kept(filter))}
							ORDER BY seq
							LIMIT ${limit + 1}
						`.pipe(stored);

						const page = rows.slice(0, limit);
						const threads = new Set<number>();

						for (const { thread } of page) {
							if (thread !== null) {
								threads.add(thread);
							}
						}

						return { rows: page, threads: [...threads], more: rows.length > limit };
					}),
				count: (filter) =>
					sql<{ readonly count: number }>`
						SELECT COUNT(*) AS count FROM entries WHERE ${sql.and(kept(filter))}
					`.pipe(
						Effect.map((rows) => rows[0]?.count ?? 0),
						stored,
					),
				atSeqs: (seqs) =>
					seqs.length === 0
						? Effect.succeed({ rows: [], threads: [], more: false })
						: Effect.gen(function* () {
								const rows = yield* sql<StoredEntry>`
									SELECT seq, at, kind, thread, author, person, person_name AS personName, body, data
									FROM entries
									WHERE seq IN (SELECT value FROM json_each(${JSON.stringify(seqs)}))
									ORDER BY seq
								`.pipe(stored);

								const threads = [
									...new Set(rows.flatMap(({ thread }) => (thread === null ? [] : [thread]))),
								];

								return { rows, threads, more: false };
							}),
				postedBy: (seq) =>
					sql<{ readonly person: string }>`
						SELECT person FROM entries
						WHERE seq = ${seq} AND kind IN ('post', 'reply') AND person IS NOT NULL AND ${readable}
					`.pipe(
						Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), ({ person }) => person)),
						stored,
					),
				remove: (which, reason, at) =>
					Effect.gen(function* () {
						const found = yield* sql<Omit<Removed, "notice"> & { readonly author: string | null }>`
							SELECT seq, kind, thread, author FROM entries
							WHERE removed = 0
								AND ${readable}
								AND kind IN ('post', 'reply', 'labels')
								AND ${"by" in which ? sql`person = ${which.by}` : sql`seq = ${which.seq}`}
							ORDER BY seq
						`.pipe(stored);

						// A person's removal also erases every entry of theirs stamped above this code's own
						// revision, whatever its kind: this code can't tell which of a later release's kinds hold
						// their content. Such an entry gets no notice, as this code can't say what went.
						const unknown =
							"by" in which
								? yield* sql<{ readonly seq: number }>`
										SELECT seq FROM entries
										WHERE removed = 0 AND revision > ${REVISION} AND person = ${which.by}
										ORDER BY seq
									`.pipe(stored)
								: [];

						const removed: Array<Removed> = [];

						for (const { seq, kind, thread } of found) {
							yield* sql`
								UPDATE entries
								SET body = NULL, data = NULL, author = NULL, person_name = NULL, label_routes = NULL,
									removed = 1
								WHERE seq = ${seq}
							`.pipe(stored);

							const notice = yield* append(
								{ kind: "removed", thread, removedSeq: seq, reason },
								at,
							);

							removed.push({ seq, kind, thread, notice });
						}

						for (const { seq } of unknown) {
							yield* sql`
								UPDATE entries
								SET body = NULL, data = NULL, author = NULL, person_name = NULL, label_routes = NULL,
									removed = 1
								WHERE seq = ${seq}
							`.pipe(stored);
						}

						// Each removed reply's author's standing in its thread, recomputed from the log.
						const replied = found.flatMap(({ kind, thread, author }) =>
							kind === "reply" && author !== null ? [{ thread, author }] : [],
						);

						yield* projection.standingAfterRemoval(replied);

						return {
							removed,
							seqs: [...found.map(({ seq }) => seq), ...unknown.map(({ seq }) => seq)],
						};
					}),
			});
		}),
	);
}
