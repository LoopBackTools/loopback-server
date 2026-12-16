import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { Fragment } from "effect/sql/Statement";
import { RECEIPT_KEEP_MS } from "../../domain/limits.ts";
import { reasonsAt } from "../../domain/recipients.ts";
import type { Reason } from "../../domain/recipients.ts";
import { stored } from "../storage.ts";
import type { Indexed } from "./keys.ts";
import type { Looked } from "./sealed.ts";

/**
 * What each name is owed, and the answers that hand it over (docs/messages.md, "Acknowledging"): what
 * reached a name stays owed until acknowledged. Every answer for a name that shows anything has a
 * receipt naming exactly its rows, and `ack` acknowledges exactly one answer. What later rules read of
 * each hand-over (how, at which revision, whether it was shown again or pointed out) is kept on the
 * owed row, so no rule reads a receipt that may have expired.
 *
 * Every query that counts, wakes on, answers or shows owed rows uses one predicate (`owedTo`): an owed
 * row of a reason the caller's revision knows, whose entry isn't removed, is readable at that
 * revision, and can still be opened, its person's key not shredded.
 *
 * An answer is opened after its transaction, so a removal can land between: one left with nothing to
 * show is withdrawn before anyone sees it (`withdraw`), every change its forming made undone where
 * nothing has changed it since, and the call forms its answer again past it (waits.ts, `pastOf`).
 */

/** Who a call for a name is: the name, its holder's epoch and person, and the revision it reads. */
export interface Holding {
	readonly name: string;
	readonly epoch: number;
	readonly person: string;
	/** The revision of the contract the caller reads. */
	readonly reads: number;
}

/** How an answer was handed: a held wait's answer, a read for the name, or a wait task's result. */
export type How = "held" | "read" | "task";

/** What a read for a name narrows what it shows to. */
export interface ReadFilter {
	readonly thread?: number | undefined;
	readonly label?: Looked | undefined;
	readonly author?: string | undefined;
}

/**
 * The form of a call for a name: a read, which shows every owed row its filter keeps, marked; or a
 * wait, which shows rows never handed to this holder, and with a known `ack`, once each, rows last
 * handed to it held or read; an r1 caller's wait or read takes the form without `ack`, and is never
 * counted to. A wait kept as a `task` isn't completed by what there is only to point out: its agent
 * waits again as soon as one is answered, before it has finished what that answer showed.
 */
export type Form =
	| {
			readonly kind: "read";
			readonly filter: ReadFilter;
			readonly limit: number;
			readonly r1: boolean;
	  }
	| {
			readonly kind: "wait";
			readonly label: Indexed | undefined;
			readonly repeats: boolean;
			readonly r1: boolean;
			readonly task: boolean;
	  };

/** Whether a form narrows what it shows: a wait by its label, a read by any of its filter. */
const filtered = (form: Form) =>
	form.kind === "wait"
		? form.label !== undefined
		: Object.values(form.filter).some((value) => value !== undefined);

/** Whom a row was shown to before, and not acknowledged by. */
export type ShownBefore = "this_holder" | "earlier_holder";

/** One row an answer shows: its seq, why it reached the name, and whom it was shown to before. */
export interface Shown {
	readonly seq: number;
	readonly reason: Reason;
	readonly shownBefore?: ShownBefore;
}

/** A row's last hand-over, as an answer found it before handing the row over itself. */
export interface Handover {
	readonly seq: number;
	readonly epoch: number | null;
	readonly receipt: string | null;
	readonly how: string | null;
	readonly reads: number | null;
	readonly repeated: number | null;
}

/**
 * What forming an answer for a name changed, so that one withdrawn before anyone saw it leaves
 * nothing behind (`withdraw`): the receipt it made, if it showed rows, and the name's last receipt
 * before it; each row it handed over, as the row stood before; and each row it pointed out, with the
 * mark it had before.
 */
export interface Marked {
	readonly name: string;
	readonly epoch: number;
	readonly receipt: string | undefined;
	readonly lastReceipt: string | null;
	readonly handed: ReadonlyArray<Handover>;
	readonly pointed: ReadonlyArray<{ readonly seq: number; readonly repeated: number | null }>;
}

/** What an answer for a name came to, before its entries are opened. */
export interface Formed {
	readonly rows: ReadonlyArray<Shown>;
	readonly more: boolean;
	readonly owed?: number;
	readonly outside?: number;
	readonly inResults?: number;
	readonly unacknowledged?: number;
	readonly stillUnacknowledged?: number;
	readonly reported?: number;
	/** Its own receipt, when it shows rows. */
	readonly receipt?: string;
	/** What forming it changed, to withdraw it by; never part of the page. */
	readonly marked: Marked;
}

/** What an `ack` came to: whether the receipt was one this board takes. */
export interface Acked {
	readonly known: boolean;
}

/** The counts a claim gives: what is owed to the name, and how many of those were shown before. */
export interface Counted {
	readonly waiting: number;
	readonly repeats: number;
}

/** Crockford's base32, without the letters it leaves out. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A new receipt: 8 characters of Crockford base32, 40 random bits, opaque. Made outside any
 * transaction; the board draws another on the rare collision with one it keeps.
 */
export const newReceipt = (): string =>
	[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => CROCKFORD[byte % 32]).join("");

/** The board's owed rows, receipts and the rules that bound them. */
export class Owed extends Context.Service<
	Owed,
	{
		/**
		 * What every call for a name runs first, in its first transaction: the r1 rule, deleting what
		 * this holder was handed by r1 calls before this one, then the acknowledgement of `ack`, if it
		 * passed one. Any `ack` marks the holder as one whose client acknowledges.
		 */
		readonly begin: (
			holding: Holding,
			ack: string | undefined,
			now: number,
		) => Effect.Effect<Acked | undefined>;
		/**
		 * The answer `form` gives `holding` now, handed over `how` when it shows rows, with its own
		 * receipt, one of `receipts` the board doesn't keep yet: its rows, oldest first, its counts, and
		 * the rows it points out marked so. With `past`, it shows only rows after that seq, as an answer
		 * reading on past a page that opened to nothing does; its counts stay the name's.
		 */
		readonly form: (
			holding: Holding,
			form: Form,
			how: How,
			receipts: readonly [string, string],
			now: number,
			past?: number,
		) => Effect.Effect<Formed>;
		/**
		 * Takes back the answer whose forming changed `marked`, as one that opened to nothing and was
		 * never seen is: its receipt goes, the name's last receipt is what it was again, and each row it
		 * handed over or pointed out stands as it did before, where nothing else has changed it since.
		 */
		readonly withdraw: (marked: Marked) => Effect.Effect<void>;
		/**
		 * Whether the wait `form` would answer anything now: rows to show, or, unless it is kept as a
		 * task, rows to point out.
		 */
		readonly answerable: (holding: Holding, form: Form) => Effect.Effect<boolean>;
		/**
		 * The receipt an answer that shows nothing hands back: the last its holder acknowledged, while
		 * kept, found among the holders still holding (`holders_holding`).
		 */
		readonly handBack: (holding: Holding, now: number) => Effect.Effect<string | undefined>;
		/** How many rows owed to the name haven't been handed to this holder yet. */
		readonly unshown: (holding: Holding) => Effect.Effect<number>;
		/** What a claim counts: what is owed to the name, and how many were shown before. */
		readonly counted: (name: string, reads: number) => Effect.Effect<Counted>;
		/** Keeps the empty receipt `id` an r2 claim's answer gives, as the holder's starting receipt. */
		readonly claimReceipt: (holding: Holding, id: string, now: number) => Effect.Effect<void>;
		/**
		 * The rules at a holder's end, run beside every `names.end`, before it, reading the holding row
		 * first: rows handed to it at r1 go, and when it never passed `ack`, every row handed to it but
		 * those of the name's most recent answer.
		 */
		readonly judge: (name: string) => Effect.Effect<void>;
		/** Moves `name`'s handed-through mark, never back (`names.cursor`). */
		readonly handedThrough: (name: string, checkpoint: number) => Effect.Effect<void>;
		/** The rows of the receipt `receipt`, of a reason `reads` knows, whose entries stand. */
		readonly rowsOf: (receipt: string, reads: number) => Effect.Effect<ReadonlyArray<Shown>>;
		/**
		 * Deletes every receipt made or last acknowledged at `before` or earlier, with its rows, and
		 * answers when the oldest left was; none with none left.
		 */
		readonly expire: (before: number) => Effect.Effect<number | null>;
		/** Just before the oldest row owed to `name` of a reason `reads` knows; none when none is owed. */
		readonly oldest: (name: string, reads: number) => Effect.Effect<number | null>;
		/** Whether `name` is owed a row of a reason `reads` knows in any of `threads`. */
		readonly owesIn: (name: string, threads: ReadonlyArray<number>) => Effect.Effect<boolean>;
		/** The open wait of the holder of `name` at `epoch`, while it holds; none for none. */
		readonly openCallOf: (name: string, epoch: number) => Effect.Effect<string | null>;
		/** Makes `id` the open wait of the holder of `name` at `epoch`. */
		readonly keepOpenCall: (name: string, epoch: number, id: string) => Effect.Effect<void>;
	}
>()("loopback/messages/Owed") {
	static readonly layer = Layer.effect(
		Owed,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const none = sql`0`;
			const all = sql`1`;

			/** The one predicate: rows owed to `name` that a caller reading `reads` can be shown. */
			const owedTo = (name: string, reads: number) => sql`
				o.name = ${name}
				AND o.reason IN ${sql.in(reasonsAt(reads))}
				AND e.removed = 0
				AND e.revision <= ${reads}
				AND EXISTS (SELECT 1 FROM person_keys k WHERE k.person = e.person)
			`;

			/** Threads carrying a label, as a wait keeps it or a read looked it up. */
			const carrying = (label: {
				readonly key: string;
				readonly index?: string | null | undefined;
			}) =>
				label.index === null
					? none
					: label.index === undefined
						? sql`e.thread IN (SELECT thread FROM thread_labels WHERE key = ${label.key})`
						: sql`e.thread IN (
								SELECT thread FROM thread_labels WHERE key = ${label.key} AND value_index = ${label.index}
							)`;

			/** What a call's filter keeps, as SQL. */
			const filterOf = (form: Form): Fragment => {
				if (form.kind === "wait") {
					return form.label === undefined ? all : carrying(form.label);
				}

				const { thread, label, author } = form.filter;

				return sql.and([
					all,
					...(thread === undefined ? [] : [sql`e.thread = ${thread}`]),
					...(label === undefined ? [] : [carrying(label)]),
					...(author === undefined ? [] : [sql`e.author = ${author}`]),
				]);
			};

			/** Never handed to this holder: never handed, or handed to an earlier one, or by older code. */
			const neverHanded = (epoch: number) =>
				sql`(o.handed_epoch IS NULL OR o.handed_epoch < ${epoch})`;

			/** Handed to this holder held or read, and not yet shown again or pointed out to it. */
			const showAgain = (epoch: number) => sql`(
				o.handed_epoch = ${epoch} AND o.handed_how IN ('held', 'read')
				AND (o.repeated_epoch IS NULL OR o.repeated_epoch <> ${epoch})
			)`;

			/** What the call shows. */
			const answerableBy = (holding: Holding, form: Form) =>
				form.kind === "read" && !form.r1
					? filterOf(form)
					: sql`(${filterOf(form)} AND (${neverHanded(holding.epoch)}${
							form.kind === "wait" && form.repeats && !form.r1
								? sql` OR ${showAgain(holding.epoch)}`
								: sql``
						}))`;

			/** Handed to this holder and not yet pointed out or shown again, and not shown by this call. */
			const pointable = (holding: Holding, form: Form) => sql`(
				o.handed_epoch = ${holding.epoch}
				AND (o.repeated_epoch IS NULL OR o.repeated_epoch <> ${holding.epoch})
				AND NOT ${answerableBy(holding, form)}
			)`;

			/** Handed to this holder, pointed out or shown again already, and not shown by this call. */
			const counted = (holding: Holding, form: Form) => sql`(
				o.handed_epoch = ${holding.epoch} AND o.repeated_epoch = ${holding.epoch}
				AND NOT ${answerableBy(holding, form)}
			)`;

			/** Outside the call's filter: never handed to this holder for a wait, any for a read. */
			const outsideOf = (holding: Holding, form: Form) =>
				form.kind === "read"
					? sql`NOT ${filterOf(form)}`
					: sql`(NOT ${filterOf(form)} AND ${neverHanded(holding.epoch)})`;

			const flag = (fragment: Fragment) =>
				sql`COALESCE(SUM(CASE WHEN ${fragment} THEN 1 ELSE 0 END), 0)`;

			const begin = (holding: Holding, ack: string | undefined, now: number) =>
				Effect.gen(function* () {
					// The r1 rule: what this holder was handed by r1 calls before this one, acknowledged as r1
					// meant, one call later.
					yield* sql`
						DELETE FROM owed
						WHERE name = ${holding.name} AND handed_epoch = ${holding.epoch} AND handed_reads = 1
					`.pipe(stored);

					if (ack === undefined) {
						return undefined;
					}

					yield* sql`
						UPDATE holders SET acked = 1
						WHERE name = ${holding.name} AND epoch = ${holding.epoch} AND ended_at IS NULL
					`.pipe(stored);

					const found = yield* sql<{ readonly id: string }>`
						SELECT id FROM receipts
						WHERE id = ${ack} AND name = ${holding.name} AND person = ${holding.person}
							AND made_at > ${now - RECEIPT_KEEP_MS}
					`.pipe(stored);

					if (found.length === 0) {
						return { known: false };
					}

					yield* sql`
						DELETE FROM owed
						WHERE name = ${holding.name} AND seq IN (SELECT seq FROM receipt_rows WHERE receipt = ${ack})
					`.pipe(stored);
					yield* sql`UPDATE receipts SET made_at = ${now} WHERE id = ${ack}`.pipe(stored);
					yield* sql`
						UPDATE holders SET last_acked = ${ack}
						WHERE name = ${holding.name} AND epoch = ${holding.epoch} AND ended_at IS NULL
					`.pipe(stored);

					return { known: true };
				});

			const handedThrough = (name: string, checkpoint: number) =>
				sql`
					UPDATE names SET cursor = MAX(cursor, MIN(${checkpoint}, COALESCE((
						SELECT MIN(o.seq) - 1 FROM owed o JOIN entries e ON e.seq = o.seq
						WHERE ${owedTo(name, 1)} AND o.handed_epoch IS NULL
					), ${checkpoint})))
					WHERE name = ${name}
				`.pipe(Effect.asVoid, stored);

			const form = (
				holding: Holding,
				given: Form,
				how: How,
				receipts: readonly [string, string],
				now: number,
				past?: number,
			) =>
				Effect.gen(function* () {
					const scope = owedTo(holding.name, holding.reads);
					const answerable = answerableBy(holding, given);
					const limit = given.kind === "read" ? given.limit : 100;
					const after = past === undefined ? sql`` : sql` AND o.seq > ${past}`;

					const [counts] = yield* sql<{
						readonly owed: number;
						readonly answerable: number;
						readonly outside: number;
						readonly inResults: number;
						readonly unacknowledged: number;
						readonly still: number;
					}>`
						SELECT COUNT(*) AS owed,
							${flag(answerable)} AS answerable,
							${flag(outsideOf(holding, given))} AS outside,
							${flag(sql`${pointable(holding, given)} AND o.handed_how = 'task'`)} AS inResults,
							${flag(sql`${pointable(holding, given)} AND o.handed_how <> 'task'`)} AS unacknowledged,
							${flag(counted(holding, given))} AS still
						FROM owed o JOIN entries e ON e.seq = o.seq
						WHERE ${scope}
					`.pipe(stored);

					const page = yield* sql<{
						readonly seq: number;
						readonly reason: Reason;
						readonly handedEpoch: number | null;
						readonly handedReceipt: string | null;
						readonly handedHow: string | null;
						readonly handedReads: number | null;
						readonly repeated: number | null;
					}>`
						SELECT o.seq, o.reason, o.handed_epoch AS handedEpoch, o.handed_receipt AS handedReceipt,
							o.handed_how AS handedHow, o.handed_reads AS handedReads, o.repeated_epoch AS repeated
						FROM owed o JOIN entries e ON e.seq = o.seq
						WHERE ${scope} AND ${answerable}${after}
						ORDER BY o.seq
						LIMIT ${limit}
					`.pipe(stored);

					const rows: Array<Shown> = page.map(({ seq, reason, handedEpoch }) =>
						handedEpoch === null
							? { seq, reason }
							: {
									seq,
									reason,
									shownBefore: handedEpoch === holding.epoch ? "this_holder" : "earlier_holder",
								},
					);

					const more = (counts?.answerable ?? 0) > rows.length;
					const r1 = given.r1;
					const isWait = given.kind === "wait";

					const pointing =
						isWait && !r1 ? (counts?.inResults ?? 0) + (counts?.unacknowledged ?? 0) : 0;

					let pointed: Marked["pointed"] = [];

					// Pointed out now, once per row per holder.
					if (pointing > 0) {
						pointed = yield* sql<{ readonly seq: number; readonly repeated: number | null }>`
							SELECT o.seq, o.repeated_epoch AS repeated FROM owed o JOIN entries e ON e.seq = o.seq
							WHERE ${scope} AND ${pointable(holding, given)}
						`.pipe(stored);
						yield* sql`
							UPDATE owed SET repeated_epoch = ${holding.epoch}
							WHERE name = ${holding.name} AND seq IN (
								SELECT o.seq FROM owed o JOIN entries e ON e.seq = o.seq
								WHERE ${scope} AND ${pointable(holding, given)}
							)
						`.pipe(stored);
					}

					let receipt: string | undefined;
					let lastReceipt: string | null = null;

					if (rows.length > 0) {
						const taken = yield* sql<{ readonly id: string }>`
							SELECT id FROM receipts WHERE id IN ${sql.in([...receipts])}
						`.pipe(stored);

						receipt = receipts.find((id) => !taken.some((row) => row.id === id));

						if (receipt === undefined) {
							return yield* Effect.die(new Error("Both receipts drawn for an answer were taken."));
						}

						yield* sql`
							INSERT INTO receipts ${sql.insert({
								id: receipt,
								name: holding.name,
								person: holding.person,
								epoch: holding.epoch,
								how,
								reads: holding.reads,
								made_at: now,
							})}
						`.pipe(stored);
						yield* sql`
							INSERT INTO receipt_rows (receipt, seq, reason, shown_before)
							SELECT ${receipt}, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
							FROM json_each(${JSON.stringify(rows.map(({ seq, reason, shownBefore }) => [seq, reason, shownBefore ?? null]))})
						`.pipe(stored);
						// Handed over: a row shown again to a wait is marked so, as one pointed out is; a read
						// leaves the mark as it was.
						yield* sql`
							UPDATE owed SET
								handed_epoch = ${holding.epoch},
								handed_receipt = ${receipt},
								handed_how = ${how},
								handed_reads = ${holding.reads},
								repeated_epoch = CASE
									WHEN ${how === "read" ? 0 : 1} = 1 AND handed_epoch = ${holding.epoch} THEN ${holding.epoch}
									ELSE repeated_epoch
								END
							WHERE name = ${holding.name} AND seq IN (SELECT seq FROM receipt_rows WHERE receipt = ${receipt})
						`.pipe(stored);

						const [named] = yield* sql<{ readonly last: string | null }>`
							SELECT last_receipt AS last FROM names WHERE name = ${holding.name}
						`.pipe(stored);

						lastReceipt = named?.last ?? null;
						yield* sql`UPDATE names SET last_receipt = ${receipt} WHERE name = ${holding.name}`.pipe(
							stored,
						);
					}

					const marked: Marked = {
						name: holding.name,
						epoch: holding.epoch,
						receipt,
						lastReceipt,
						handed:
							receipt === undefined
								? []
								: page.map(
										({ seq, handedEpoch, handedReceipt, handedHow, handedReads, repeated }) => ({
											seq,
											epoch: handedEpoch,
											receipt: handedReceipt,
											how: handedHow,
											reads: handedReads,
											repeated,
										}),
									),
						pointed,
					};

					if (r1) {
						return { rows, more, marked };
					}

					const reported = isWait && rows.length === 0 && pointing > 0 ? pointing : 0;

					const outside = filtered(given) ? (counts?.outside ?? 0) : 0;
					const inResults = reported === 0 && isWait ? (counts?.inResults ?? 0) : 0;
					const unacknowledged = reported === 0 && isWait ? (counts?.unacknowledged ?? 0) : 0;
					const still = isWait ? (counts?.still ?? 0) : 0;

					// Each part is said only when it counts something.
					const total: Formed = { rows, more, owed: counts?.owed ?? 0, marked };
					const withOutside: Formed = outside > 0 ? { ...total, outside } : total;
					const withInResults: Formed = inResults > 0 ? { ...withOutside, inResults } : withOutside;

					const withUnacknowledged: Formed =
						unacknowledged > 0 ? { ...withInResults, unacknowledged } : withInResults;

					const withStill: Formed =
						still > 0 ? { ...withUnacknowledged, stillUnacknowledged: still } : withUnacknowledged;

					const withReported: Formed = reported > 0 ? { ...withStill, reported } : withStill;

					const formed: Formed =
						receipt === undefined ? withReported : { ...withReported, receipt };

					return formed;
				});

			const withdraw = (marked: Marked) =>
				Effect.gen(function* () {
					if (marked.receipt !== undefined && marked.handed.length > 0) {
						const handed = JSON.stringify(
							marked.handed.map(({ seq, epoch, receipt, how, reads, repeated }) => [
								seq,
								epoch,
								receipt,
								how,
								reads,
								repeated,
							]),
						);

						yield* sql`
							UPDATE owed SET
								handed_epoch = j.epoch, handed_receipt = j.receipt, handed_how = j.how,
								handed_reads = j.reads, repeated_epoch = j.repeated
							FROM (
								SELECT json_extract(value, '$[0]') AS seq, json_extract(value, '$[1]') AS epoch,
									json_extract(value, '$[2]') AS receipt, json_extract(value, '$[3]') AS how,
									json_extract(value, '$[4]') AS reads, json_extract(value, '$[5]') AS repeated
								FROM json_each(${handed})
							) j
							WHERE owed.name = ${marked.name} AND owed.seq = j.seq
								AND owed.handed_receipt = ${marked.receipt}
						`.pipe(stored);
					}

					if (marked.pointed.length > 0) {
						const pointed = JSON.stringify(
							marked.pointed.map(({ seq, repeated }) => [seq, repeated]),
						);

						yield* sql`
							UPDATE owed SET repeated_epoch = j.repeated
							FROM (
								SELECT json_extract(value, '$[0]') AS seq, json_extract(value, '$[1]') AS repeated
								FROM json_each(${pointed})
							) j
							WHERE owed.name = ${marked.name} AND owed.seq = j.seq
								AND owed.repeated_epoch = ${marked.epoch}
						`.pipe(stored);
					}

					if (marked.receipt !== undefined) {
						yield* sql`DELETE FROM receipt_rows WHERE receipt = ${marked.receipt}`.pipe(stored);
						yield* sql`DELETE FROM receipts WHERE id = ${marked.receipt}`.pipe(stored);
						yield* sql`
							UPDATE names SET last_receipt = ${marked.lastReceipt}
							WHERE name = ${marked.name} AND last_receipt = ${marked.receipt}
						`.pipe(stored);
					}
				});

			const answerable = (holding: Holding, given: Form) =>
				Effect.gen(function* () {
					const scope = owedTo(holding.name, holding.reads);
					const shows = answerableBy(holding, given);

					const points =
						given.kind === "wait" && !given.r1 && !given.task ? pointable(holding, given) : none;

					const [found] = yield* sql<{ readonly any: number }>`
						SELECT EXISTS (
							SELECT 1 FROM owed o JOIN entries e ON e.seq = o.seq
							WHERE ${scope} AND (${shows} OR ${points})
						) AS any
					`.pipe(stored);

					return found?.any === 1;
				});

			const handBack = (holding: Holding, now: number) =>
				sql<{ readonly receipt: string | null }>`
					SELECT h.last_acked AS receipt FROM holders h
					JOIN receipts r ON r.id = h.last_acked AND r.made_at > ${now - RECEIPT_KEEP_MS}
					WHERE h.name = ${holding.name} AND h.epoch = ${holding.epoch} AND h.ended_at IS NULL
				`.pipe(
					Effect.map((rows) => rows[0]?.receipt ?? undefined),
					stored,
				);

			const unshown = (holding: Holding) =>
				sql<{ readonly n: number }>`
					SELECT COUNT(*) AS n FROM owed o JOIN entries e ON e.seq = o.seq
					WHERE ${owedTo(holding.name, holding.reads)} AND ${neverHanded(holding.epoch)}
				`.pipe(
					Effect.map((rows) => rows[0]?.n ?? 0),
					stored,
				);

			const countedFor = (name: string, reads: number) =>
				sql<{ readonly waiting: number; readonly repeats: number }>`
					SELECT COUNT(*) AS waiting, ${flag(sql`o.handed_epoch IS NOT NULL`)} AS repeats
					FROM owed o JOIN entries e ON e.seq = o.seq
					WHERE ${owedTo(name, reads)}
				`.pipe(
					Effect.map((rows) => ({
						waiting: rows[0]?.waiting ?? 0,
						repeats: rows[0]?.repeats ?? 0,
					})),
					stored,
				);

			const claimReceipt = (holding: Holding, id: string, now: number) =>
				Effect.gen(function* () {
					yield* sql`
						INSERT INTO receipts ${sql.insert({
							id,
							name: holding.name,
							person: holding.person,
							epoch: holding.epoch,
							how: "claim",
							reads: holding.reads,
							made_at: now,
						})}
					`.pipe(stored);
					yield* sql`
						UPDATE holders SET last_acked = ${id}
						WHERE name = ${holding.name} AND epoch = ${holding.epoch} AND ended_at IS NULL
					`.pipe(stored);
				});

			const judge = (name: string) =>
				Effect.gen(function* () {
					const holding = yield* sql<{ readonly epoch: number; readonly acked: number | null }>`
						SELECT epoch, acked FROM holders WHERE name = ${name} AND ended_at IS NULL
					`.pipe(stored);

					if (holding.length === 0) {
						return;
					}

					const [named] = yield* sql<{ readonly last: string | null }>`
						SELECT last_receipt AS last FROM names WHERE name = ${name}
					`.pipe(stored);

					const last = named?.last ?? null;

					for (const { epoch, acked } of holding) {
						yield* sql`
							DELETE FROM owed
							WHERE name = ${name} AND handed_epoch = ${epoch}
								AND (handed_reads = 1 OR (${acked} IS NULL AND handed_receipt IS NOT ${last}))
						`.pipe(stored);
					}
				});

			const rowsOf = (receipt: string, reads: number) =>
				sql<{
					readonly seq: number;
					readonly reason: Reason;
					readonly shownBefore: ShownBefore | null;
				}>`
					SELECT r.seq, r.reason, r.shown_before AS shownBefore
					FROM receipt_rows r JOIN entries e ON e.seq = r.seq
					WHERE r.receipt = ${receipt} AND r.reason IN ${sql.in(reasonsAt(reads))}
						AND e.removed = 0 AND e.revision <= ${reads}
					ORDER BY r.seq
				`.pipe(
					Effect.map((rows) =>
						rows.map(({ seq, reason, shownBefore }): Shown =>
							shownBefore === null ? { seq, reason } : { seq, reason, shownBefore },
						),
					),
					stored,
				);

			const expire = (before: number) =>
				Effect.gen(function* () {
					yield* sql`
						DELETE FROM receipt_rows WHERE receipt IN (SELECT id FROM receipts WHERE made_at <= ${before})
					`.pipe(stored);
					yield* sql`DELETE FROM receipts WHERE made_at <= ${before}`.pipe(stored);

					const [oldest] = yield* sql<{ readonly at: number | null }>`
						SELECT MIN(made_at) AS at FROM receipts
					`.pipe(stored);

					return oldest?.at ?? null;
				});

			const oldest = (name: string, reads: number) =>
				sql<{ readonly seq: number | null }>`
					SELECT MIN(o.seq) - 1 AS seq FROM owed o JOIN entries e ON e.seq = o.seq
					WHERE ${owedTo(name, reads)}
				`.pipe(
					Effect.map((rows) => rows[0]?.seq ?? null),
					stored,
				);

			const owesIn = (name: string, threads: ReadonlyArray<number>) =>
				sql<{ readonly any: number }>`
					SELECT EXISTS (
						SELECT 1 FROM owed o JOIN entries e ON e.seq = o.seq
						WHERE o.name = ${name} AND e.removed = 0
							AND e.thread IN (SELECT value FROM json_each(${JSON.stringify(threads)}))
					) AS any
				`.pipe(
					Effect.map((rows) => rows[0]?.any === 1),
					stored,
				);

			const openCallOf = (name: string, epoch: number) =>
				sql<{ readonly call: string | null }>`
					SELECT open_call AS call FROM holders WHERE name = ${name} AND epoch = ${epoch} AND ended_at IS NULL
				`.pipe(
					Effect.map((rows) => rows[0]?.call ?? null),
					stored,
				);

			const keepOpenCall = (name: string, epoch: number, id: string) =>
				sql`
					UPDATE holders SET open_call = ${id} WHERE name = ${name} AND epoch = ${epoch} AND ended_at IS NULL
				`.pipe(Effect.asVoid, stored);

			return Owed.of({
				owesIn,
				openCallOf,
				keepOpenCall,
				begin,
				form,
				withdraw,
				answerable,
				handBack,
				unshown,
				counted: countedFor,
				claimReceipt,
				judge,
				handedThrough,
				rowsOf,
				expire,
				oldest,
			});
		}),
	);
}
