import { Clock, Context, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import type { Entry, Page } from "../../contract/schema.ts";
import { WaitInput } from "../../contract/schema.ts";
import { checkHolder } from "../../domain/claims.ts";
import { reasonsAt } from "../../domain/recipients.ts";
import { CursorAhead, NameNotHeld } from "../../domain/errors.ts";
import { CATCH_UP_CHUNK, READ_PAGE, sweptAt, WAIT_TASK_KEEP_MS } from "../../domain/limits.ts";
import { EVENTS } from "../../log/index.ts";
import { stored, transaction } from "../storage.ts";
import { Waiting } from "../waiting.ts";
import type { Opening, WaitFor } from "../waiting.ts";
import { Entries } from "./entries.ts";
import type { Filter, StoredFound } from "./entries.ts";
import { Following } from "./live.ts";
import { indexedOf, keptFilterOf, Keys, openPage } from "./keys.ts";
import type { Indexed, SealedPage, ToldPage } from "./keys.ts";
import type { Opener } from "./sealed.ts";
import { Listing } from "./listing.ts";
import { Host } from "./host.ts";
import {
	authorOf,
	Caller,
	hearFrom,
	Names,
	newToken,
	ThisBoard,
	tokenHash,
	WriteRate,
} from "./names.ts";
import type { TokenHash } from "./names.ts";
import { People } from "./people.ts";
import { newReceipt, Owed } from "./owed.ts";
import type { Form, Formed, Holding, How, Marked, Shown } from "./owed.ts";
import { noWakes, Recipients, Wakes } from "./projection.ts";
import type { Woke } from "./projection.ts";
import { Threads } from "./threads.ts";

/**
 * A board's waits (docs/messages.md, "Waking"), which its operations table serves (operations.ts):
 * what a wait for a name answers, from what the name is owed (owed.ts), as a held wait looks
 * (`waited`) and as a wait task is started, checked and answered (`startWait`, `checkWait`,
 * `waitResult`), with the tasks the board keeps (`WaitTasks`); what a wait's socket finds as the
 * board opens it (`opening`); one open wait per holder, a newer r2 wait replacing an older; the
 * catch-up a call runs first (`catchUp`); and the waking of every open wait, and the sending of every
 * live socket, that what a call wrote reaches (`drain`).
 */

/** A wait task as it is stored. */
interface TaskRow {
	readonly id: string;
	readonly person: string;
	readonly name: string | null;
	readonly epoch: number;
	readonly after: number;
	readonly everything: number;
	readonly label: string | null;
	readonly upTo: number | null;
	readonly createdAt: number;
	readonly completedAt: number | null;
	readonly cancelledAt: number | null;
	readonly answersRepeats: number | null;
	readonly ackUnknown: number | null;
	readonly afterIgnored: number | null;
	readonly replacedAt: number | null;
	readonly receipt: string | null;
	readonly answer: string | null;
}

/** A wait task: what it waits for, its form, and its times and its stored answer. */
export interface WaitTask {
	readonly waitFor: WaitFor;
	readonly upTo: number | null;
	readonly createdAt: number;
	readonly completedAt: number | null;
	readonly cancelledAt: number | null;
	readonly afterIgnored: boolean;
	readonly ackUnknown: boolean;
	readonly replacedAt: number | null;
	readonly receipt: string | null;
	readonly answer: string | null;
}

/** A wait task's form, as it starts: whether it passed a known `ack`, an unknown one, and `after`. */
export interface TaskForm {
	readonly repeats: boolean;
	readonly ackUnknown: boolean;
	readonly afterIgnored: boolean;
}

/** A board's wait tasks, kept a day from when each was started (`WAIT_TASK_KEEP_MS`). */
export class WaitTasks extends Context.Service<
	WaitTasks,
	{
		readonly start: (
			id: string,
			waitFor: WaitFor,
			form: TaskForm,
			at: number,
		) => Effect.Effect<void>;
		readonly find: (
			id: string,
			person: string,
			since: number,
		) => Effect.Effect<Option.Option<WaitTask>>;
		/** Whether the board keeps a task `id`: a held call's id is no task's. */
		readonly keeps: (id: string) => Effect.Effect<boolean>;
		readonly complete: (id: string, upTo: number, at: number) => Effect.Effect<void>;
		readonly cancel: (id: string, at: number) => Effect.Effect<void>;
		/** Marks the task `id` replaced, unless it was fetched or cancelled, completing it if it works. */
		readonly replace: (id: string, upTo: number, at: number) => Effect.Effect<void>;
		/** Keeps the task's answer, formed at its first fetch, and its receipt, if it showed rows. */
		readonly answered: (
			id: string,
			answer: string,
			receipt: string | undefined,
		) => Effect.Effect<void>;
		/** Lets go of the task's answer `answer`, while it is the one kept, as a fetch withdrawing it does. */
		readonly withdraw: (id: string, answer: string) => Effect.Effect<void>;
		/**
		 * Runs `effect`, a fetch of the task `id`'s result, after every other fetch of it before it has
		 * ended, so none reads the answer another is still forming or withdrawing: one at a time per
		 * task, in the board's memory.
		 */
		readonly fetching: (
			id: string,
		) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
		readonly expire: (before: number) => Effect.Effect<number | null>;
		readonly forget: (person: string) => Effect.Effect<void>;
	}
>()("loopback/messages/WaitTasks") {
	static readonly layer = Layer.effect(
		WaitTasks,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			/** Each task a fetch is under way for: its one permit, and how many fetches hold or wait on it. */
			const fetches = new Map<string, { readonly one: Semaphore.Semaphore; holders: number }>();

			const fetching =
				(id: string) =>
				<A, E, R>(effect: Effect.Effect<A, E, R>) =>
					Effect.acquireUseRelease(
						Effect.sync(() => {
							const fetch = fetches.get(id) ?? { one: Semaphore.makeUnsafe(1), holders: 0 };

							fetch.holders += 1;
							fetches.set(id, fetch);

							return fetch;
						}),
						({ one }) => one.withPermit(effect),
						(fetch) =>
							Effect.sync(() => {
								fetch.holders -= 1;

								if (fetch.holders === 0) {
									fetches.delete(id);
								}
							}),
					);

			return WaitTasks.of({
				fetching,
				start: (id, { name, epoch, person, after, everything, label }, form, at) =>
					sql`
						INSERT INTO wait_tasks ${sql.insert({
							id,
							person,
							name,
							epoch,
							after,
							everything: everything ? 1 : 0,
							label,
							created_at: at,
							answers_repeats: form.repeats ? 1 : null,
							ack_unknown: form.ackUnknown ? 1 : null,
							after_ignored: form.afterIgnored ? 1 : null,
						})}
					`.pipe(Effect.asVoid, stored),
				find: (id, person, since) =>
					sql<TaskRow>`
						SELECT id, person, name, epoch, after, everything, label, up_to AS upTo,
							created_at AS createdAt, completed_at AS completedAt, cancelled_at AS cancelledAt,
							answers_repeats AS answersRepeats, ack_unknown AS ackUnknown,
							after_ignored AS afterIgnored, replaced_at AS replacedAt, receipt, answer
						FROM wait_tasks WHERE id = ${id} AND person = ${person} AND created_at > ${since}
					`.pipe(
						Effect.map((rows) =>
							Option.map(Option.fromNullishOr(rows[0]), (row): WaitTask => {
								const passed =
									row.answersRepeats === 1 ? "known" : row.ackUnknown === 1 ? "unknown" : undefined;

								const waits: WaitFor = {
									name: row.name,
									epoch: row.epoch,
									person: row.person,
									after: row.after,
									everything: row.everything === 1,
									label: row.label,
									openCall: row.id,
								};

								return {
									waitFor: passed === undefined ? waits : { ...waits, passedAck: passed },
									upTo: row.upTo,
									createdAt: row.createdAt,
									completedAt: row.completedAt,
									cancelledAt: row.cancelledAt,
									afterIgnored: row.afterIgnored === 1,
									ackUnknown: row.ackUnknown === 1,
									replacedAt: row.replacedAt,
									receipt: row.receipt,
									answer: row.answer,
								};
							}),
						),
						stored,
					),
				keeps: (id) =>
					sql`SELECT 1 FROM wait_tasks WHERE id = ${id}`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),
				complete: (id, upTo, at) =>
					sql`
						UPDATE wait_tasks SET up_to = ${upTo}, completed_at = ${at}
						WHERE id = ${id} AND up_to IS NULL AND cancelled_at IS NULL
					`.pipe(Effect.asVoid, stored),
				cancel: (id, at) =>
					sql`
						UPDATE wait_tasks SET cancelled_at = ${at}
						WHERE id = ${id} AND up_to IS NULL AND cancelled_at IS NULL
					`.pipe(Effect.asVoid, stored),
				replace: (id, upTo, at) =>
					sql`
						UPDATE wait_tasks SET replaced_at = ${at}, up_to = COALESCE(up_to, ${upTo}),
							completed_at = COALESCE(completed_at, ${at})
						WHERE id = ${id} AND answer IS NULL AND cancelled_at IS NULL
					`.pipe(Effect.asVoid, stored),
				answered: (id, answer, receipt) =>
					sql`
						UPDATE wait_tasks SET answer = ${answer}, receipt = ${receipt ?? null}
						WHERE id = ${id} AND answer IS NULL
					`.pipe(Effect.asVoid, stored),
				withdraw: (id, answer) =>
					sql`
						UPDATE wait_tasks SET answer = NULL, receipt = NULL WHERE id = ${id} AND answer = ${answer}
					`.pipe(Effect.asVoid, stored),
				expire: (before) =>
					Effect.andThen(
						sql`DELETE FROM wait_tasks WHERE created_at <= ${before}`.pipe(stored),
						sql<{ readonly oldest: number | null }>`
							SELECT MIN(created_at) AS oldest FROM wait_tasks
						`.pipe(
							Effect.map((rows) => rows[0]?.oldest ?? null),
							stored,
						),
					),
				forget: (person) =>
					sql`DELETE FROM wait_tasks WHERE person = ${person}`.pipe(Effect.asVoid, stored),
			});
		}),
	);
}

/** Whether the claim a wait waits as holds at `now`, for its own person (`checkHolder`). */
const claimOf = ({ name, epoch, person }: WaitFor, now: number) =>
	name === null
		? Effect.void
		: Effect.gen(function* () {
				const state = yield* (yield* Names).find(name);

				yield* checkHolder(
					Option.getOrUndefined(state),
					{ epoch, person },
					person,
					now,
					(yield* Host).lease,
				);
			});

/** The label a wait's thread must carry, as the wait keeps it (`keptLabel`). */
const labelOf = ({ label }: WaitFor) => (label === null ? undefined : indexedOf(label));

/** The holder a call for a name is made as: its name, epoch, person, token's hash, and its reads. */
export const holdingOf = (hash: TokenHash) =>
	Effect.gen(function* () {
		const { person, reads } = yield* Caller;
		const { name, state } = yield* authorOf(hash);
		const holding: Holding = { name, epoch: state.epoch, person: person.id, reads };

		return { holding, state };
	});

/** Whether the board is still bringing older entries up to date: its checkpoint behind its head. */
export const behind = Effect.gen(function* () {
	const checkpoint = yield* (yield* Recipients).checkpoint;

	return checkpoint < (yield* (yield* Entries).head);
});

/** Whether a thread, as it stands, carries a label as a wait keeps it. */
const carries = (labels: ReadonlyMap<string, { readonly index: string }>, label: Indexed) => {
	const carried = labels.get(label.key);

	return carried !== undefined && (label.index === undefined || carried.index === label.index);
};

/**
 * Wakes every open wait what a call wrote reaches (`Woke`), once it is written, and sends the live
 * sockets what it added: a name's wait when it was owed a row, with no label or in a thread carrying
 * its label; a label wait of a name owed a row in a thread whose labels changed; every `everything`
 * wait when the head moved. A wait that wakes and finds nothing waits on. Either that can't is logged
 * once, and the write stands.
 */
export const drain = (woke: Woke) =>
	Effect.gen(function* () {
		if (woke.owed.size === 0 && woke.labelled.size === 0 && !woke.moved) {
			return;
		}

		const threads = new Set([...woke.labelled, ...woke.threads]);

		for (const of of woke.owed.values()) {
			for (const thread of of) {
				threads.add(thread);
			}
		}

		const standing = new Map(
			(yield* (yield* Threads).standing([...threads])).map((thread) => [thread.id, thread.labels]),
		);

		const owed = yield* Owed;

		yield* (yield* Waiting).wake((waitFor) =>
			Effect.gen(function* () {
				const label = labelOf(waitFor);

				// A wait on everything wakes on anything written, in a thread carrying its label if it
				// gives one.
				if (
					waitFor.everything &&
					woke.moved &&
					(label === undefined ||
						[...woke.threads].some((thread) => carries(standing.get(thread) ?? new Map(), label)))
				) {
					return true;
				}

				if (waitFor.name === null) {
					return false;
				}

				const reached = woke.owed.get(waitFor.name);

				if (reached !== undefined) {
					if (label === undefined) {
						return true;
					}

					if ([...reached].some((thread) => carries(standing.get(thread) ?? new Map(), label))) {
						return true;
					}
				}

				if (label === undefined || woke.labelled.size === 0) {
					return false;
				}

				const labelled = [...woke.labelled].filter((thread) =>
					carries(standing.get(thread) ?? new Map(), label),
				);

				return labelled.length > 0 && (yield* owed.owesIn(waitFor.name, labelled));
			}),
		);

		if (woke.moved) {
			yield* (yield* Following).push;
		}
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.logError("A board couldn't wake the waits a write matched", cause).pipe(
				Effect.annotateLogs({ event: EVENTS.wakeFailed }),
			),
		),
	);

/** What one chunk of the catch-up came to: the board caught up after it, still behind, or it failed. */
export type CatchUpRun = "caught_up" | "behind" | "failed";

/**
 * One chunk of the catch-up, before a call for a name, a claim, an acknowledgement or a watch of a
 * name: in a transaction of its own, outside the write lock, then its wakes drained. One that fails
 * is logged with the entries it was projecting, the first and the last, and the call answers the
 * prefix it has, saying the board is behind; a run of them stops there.
 */
export const catchUp = Effect.gen(function* () {
	const woke = noWakes();
	const recipients = yield* Recipients;
	const entries = yield* Entries;

	const run = yield* transaction(recipients.chunk).pipe(
		Effect.provideService(Wakes, woke),
		Effect.map((chunk): CatchUpRun => (chunk.caughtUp ? "caught_up" : "behind")),
		Effect.catchCause((cause) =>
			Effect.gen(function* () {
				// Read once the chunk rolled back, so from the checkpoint it started at; a failure to read
				// them leaves them out of the line.
				const range = yield* Effect.all([recipients.checkpoint, entries.head]).pipe(
					Effect.map(([through, head]) => ({
						"loopback.entry.first_seq": through + 1,
						"loopback.entry.last_seq": Math.min(head, through + CATCH_UP_CHUNK),
					})),
					Effect.catchCause(() => Effect.succeed({})),
				);

				yield* Effect.logError("A board's catch-up couldn't project a chunk", cause).pipe(
					Effect.annotateLogs({ event: EVENTS.catchUpFailed, ...range }),
				);

				const failed: CatchUpRun = "failed";

				return failed;
			}),
		),
	);

	yield* drain(woke);

	return run;
});

/** The ids an answer may take as its receipt: two, drawn outside any transaction. */
export const drawReceipts = () => Effect.sync(() => [newReceipt(), newReceipt()] as const);

/** The board part of an `everything` wait: what it found, and the board cursor its next wait passes. */
interface BoardPart {
	readonly found: StoredFound;
	readonly after: number;
}

/**
 * The board part of an `everything` wait: entries after its cursor, leaving out what reached its name,
 * and the cursor to wait after next, its last entry's when more follow. One that leaves out what
 * reached a name reads no further than the lesser of the head and the checkpoint, as a watch over a
 * name does (`follow`): an entry the catch-up hasn't reached has no recipients yet, so it would show
 * here, then again, unmarked, as owed once the catch-up reached it. Its cursor is then that point,
 * never before its own.
 */
const boardPart = (waitFor: WaitFor, reads: number, label: Indexed | undefined) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const head = yield* entries.head;

		const filter: Filter = {
			after: waitFor.after,
			thread: undefined,
			label,
			author: undefined,
			reads,
		};

		const reached =
			waitFor.name === null || reads < 2
				? head
				: Math.min(head, yield* (yield* Recipients).checkpoint);

		const found = yield* entries.page(
			waitFor.name === null || reads < 2
				? filter
				: {
						...filter,
						upTo: reached,
						recipients: { name: waitFor.name, reasons: reasonsAt(reads), keep: "outside" },
					},
			READ_PAGE,
		);

		const last = found.rows.at(-1)?.seq;

		const part: BoardPart = {
			found,
			after: found.more && last !== undefined ? last : Math.max(waitFor.after, reached),
		};

		return part;
	});

/**
 * The form of a wait for a name, by what it passed: a known `ack` shows held and read rows again; and
 * by what its open call is: the id of a task the board keeps, or a held call's, which it keeps no task
 * of.
 */
const waitForm = (waitFor: WaitFor, reads: number) =>
	Effect.gen(function* () {
		const task =
			waitFor.openCall !== undefined && (yield* (yield* WaitTasks).keeps(waitFor.openCall));

		const form: Form = {
			kind: "wait",
			label: labelOf(waitFor),
			repeats: waitFor.passedAck === "known",
			r1: reads < 2,
			task,
		};

		return form;
	});

/** What an answer for a name holds beside its entries, before they are opened. */
export interface Answering {
	readonly formed: Formed | undefined;
	readonly board: StoredFound | undefined;
	readonly head: number;
	readonly fields: Partial<Page>;
}

/**
 * The sealed page of an answer: its owed rows' entries first, then the board part's, as stored, with
 * their threads as they stand. An owed row's entry is read as the caller reads it (`atSeqs`).
 */
export const sealedOf = (
	owedSeqs: ReadonlyArray<number>,
	board: StoredFound | undefined,
	head: number,
) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const owed = yield* entries.atSeqs(owedSeqs, (yield* Caller).reads);
		const rows = [...owed.rows, ...(board?.rows ?? [])];
		const threads = [...new Set([...owed.threads, ...(board?.threads ?? [])])];

		const page: SealedPage = {
			found: { rows, threads, more: board?.more ?? false },
			threads: yield* (yield* Threads).standing(threads),
			head,
		};

		return page;
	});

/** Each post's and reply's `reached`, from the rows an answer showed. */
const annotated = (
	entries: ReadonlyArray<Entry>,
	rows: ReadonlyArray<Shown>,
): ReadonlyArray<Entry> => {
	const bySeq = new Map(rows.map((row) => [row.seq, row]));

	return entries.map((entry) => {
		const row = bySeq.get(entry.seq);

		if (row === undefined || (entry.kind !== "post" && entry.kind !== "reply")) {
			return entry;
		}

		const reached =
			row.shownBefore === undefined
				? { reason: row.reason }
				: { reason: row.reason, shownBefore: row.shownBefore };

		return { ...entry, reached };
	});
};

/**
 * An answer for a name as its transaction left it, before it is opened: its sealed page, the owed
 * rows it shows, what it says beside them, its board part's last entry, and what forming it changed,
 * to withdraw it by (`Owed.withdraw`); none for an answer that formed nothing for a name.
 */
export interface Unopened {
	readonly sealed: SealedPage;
	readonly rows: ReadonlyArray<Shown>;
	readonly fields: Partial<Page>;
	readonly boardLast: number | undefined;
	readonly marked: Marked | undefined;
}

/**
 * The answer's page, opened after its transaction with the opener taken before it, as a board read's
 * is (`boardPage`), so a person removed in between is left out, never a defect; its rows marked and
 * its counts said.
 */
export const openedAnswer = ({ sealed, rows, fields }: Unopened, open: Opener, r1: boolean) =>
	Effect.gen(function* () {
		const opened = yield* openPage(sealed, open);

		if (r1) {
			return fields.more === undefined ? opened : { ...opened, more: fields.more };
		}

		const page: ToldPage = { ...opened, ...fields, entries: annotated(opened.entries, rows) };

		return page;
	});

/** What a formed answer says beside its rows, as the page's fields. */
export const fieldsOf = (formed: Formed): Partial<Page> => {
	const { rows: _rows, marked: _marked, ...fields } = formed;

	return fields;
};

/**
 * Where an answer for a name reads on from, past a page that opened to nothing: after its last owed
 * row and after its board part's last entry, each as far as any page read so far reached; and what
 * forming the answer it withdraws changed.
 */
export interface Past {
	readonly owed: number | undefined;
	readonly board: number | undefined;
	readonly marked: Marked | undefined;
}

/**
 * Where to read on from rather than give `page`, opened from `unopened`: past it, when its opening
 * left out every entry of a page that held some, as a person removed between its transaction and its
 * opening leaves it (keys.ts, `readOnAfter`, says the same of a board read); none for any other page,
 * which is the answer. Given, such a page would say nothing is owed while the rest of what is owed
 * waits behind it. Its owed rows and its board part read on after their last, so each page read moves
 * on, and the reading ends by the head.
 */
export const pastOf = (
	unopened: Unopened,
	page: Page,
	before: Past | undefined,
): Past | undefined =>
	page.entries.length > 0 || unopened.sealed.found.rows.length === 0
		? undefined
		: {
				owed: unopened.rows.at(-1)?.seq ?? before?.owed,
				board: unopened.boardLast ?? before?.board,
				marked: unopened.marked,
			};

/** Takes back the answer a reading on passes (`Owed.withdraw`), in the caller's transaction. */
export const withdrawing = ({ marked }: Past) =>
	marked === undefined ? Effect.void : Effect.flatMap(Owed, (owed) => owed.withdraw(marked));

/**
 * One answer to a wait, formed now by its form and handed over `how`: the owed part, and for an
 * `everything` wait the board part, with every count, the receipt it hands back when it shows
 * nothing and passed `ack`, and its flags. A wait as no name answers the board part alone. With
 * `past`, each part reads on after where an answer that opened to nothing left it. Run it in the
 * call's transaction.
 */
const answerWait = (
	waitFor: WaitFor,
	holding: Holding | undefined,
	how: How,
	receipts: readonly [string, string],
	now: number,
	past: Past | undefined,
) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const owed = yield* Owed;
		const { reads } = yield* Caller;
		const head = yield* entries.head;
		const r1 = reads < 2;
		const label = labelOf(waitFor);

		const formed =
			holding === undefined || (r1 && waitFor.everything)
				? undefined
				: yield* owed.form(
						holding,
						yield* waitForm(waitFor, reads),
						how,
						receipts,
						now,
						past?.owed,
					);

		const from: WaitFor = past?.board === undefined ? waitFor : { ...waitFor, after: past.board };
		const part = waitFor.everything ? yield* boardPart(from, reads, label) : undefined;
		const board = part?.found;
		const shows = (formed?.rows.length ?? 0) > 0;

		if (formed !== undefined && shows) {
			yield* owed.handedThrough(waitFor.name ?? "", yield* (yield* Recipients).checkpoint);
		}

		const handBack =
			holding !== undefined && !shows && waitFor.passedAck !== undefined && !r1
				? yield* owed.handBack(holding, now)
				: undefined;

		const formedFields: Partial<Page> =
			formed === undefined ? { more: board?.more ?? false } : fieldsOf(formed);

		const handed: Partial<Page> =
			handBack === undefined ? formedFields : { ...formedFields, receipt: handBack };

		const placed: Partial<Page> =
			part !== undefined && formed !== undefined ? { ...handed, boardAfter: part.after } : handed;

		const fields: Partial<Page> =
			holding !== undefined && !r1 && (yield* behind) ? { ...placed, behind: true } : placed;

		const answering: Answering = { formed, board, head, fields };

		return answering;
	});

/** An answer to a wait, sealed in its transaction, ready to open (`Unopened`). */
const unopenedOf = (answering: Answering) =>
	Effect.gen(function* () {
		const rows = answering.formed?.rows ?? [];

		const unopened: Unopened = {
			sealed: yield* sealedOf(
				rows.map(({ seq }) => seq),
				answering.board,
				answering.head,
			),
			rows,
			fields: answering.fields,
			boardLast: answering.board?.rows.at(-1)?.seq,
			marked: answering.formed?.marked,
		};

		return unopened;
	});

/**
 * Whether a wait would answer anything now: its replacement, rows to show, rows to point out unless it
 * is kept as a task, or a board entry.
 */
const answerable = (waitFor: WaitFor, reads: number) =>
	Effect.gen(function* () {
		if (waitFor.name !== null && waitFor.openCall !== undefined && reads >= 2) {
			const open = yield* (yield* Owed).openCallOf(waitFor.name, waitFor.epoch);

			if (open !== null && open !== waitFor.openCall) {
				return true;
			}
		}

		if (waitFor.name !== null && !(reads < 2 && waitFor.everything)) {
			const holding: Holding = {
				name: waitFor.name,
				epoch: waitFor.epoch,
				person: waitFor.person,
				reads,
			};

			if (yield* (yield* Owed).answerable(holding, yield* waitForm(waitFor, reads))) {
				return true;
			}
		}

		if (waitFor.everything) {
			const board = yield* boardPart(waitFor, reads, labelOf(waitFor));

			return board.found.rows.length > 0;
		}

		return false;
	});

/** What a look for a held wait takes: the wait, and, after its first look, its call's id and form. */
export const WaitedArguments = Schema.Struct({
	...WaitInput.fields,
	openCall: Schema.optionalKey(Schema.String),
	passedAck: Schema.optionalKey(Schema.Literals(["known", "unknown"])),
});

/** The page a replaced wait answers: nothing, with no receipt. */
const replacedPage = (head: number): Page => ({
	entries: [],
	threads: [],
	head,
	more: false,
	replaced: true,
});

/**
 * Makes `id` the holder's open wait, replacing its older one, as a newer r2 wait does: a working or
 * unfetched wait task is replaced. Answers whether one was, so its waits are woken after the commit.
 */
const supersede = (holding: Holding, id: string, now: number) =>
	Effect.gen(function* () {
		const owed = yield* Owed;
		const previous = yield* owed.openCallOf(holding.name, holding.epoch);

		yield* owed.keepOpenCall(holding.name, holding.epoch, id);

		if (previous === null || previous === id) {
			return false;
		}

		yield* (yield* WaitTasks).replace(previous, yield* (yield* Entries).head, now);

		return true;
	});

/**
 * What the wait `input` waits for, on this board, for the caller: as the name its holder token holds,
 * on what it is owed, and with `everything` on anything written after its board cursor; or, with no
 * token, on everything after `after` or the head. A wait as no name that isn't on everything is
 * `NameNotHeld`; a board cursor beyond the head is `CursorAhead`. An ignored `after`, on a wait for a
 * name alone, is never refused.
 */
const waitOf = (input: typeof WaitInput.Type, label: string | null, held: TokenHash | undefined) =>
	Effect.gen(function* () {
		const { person, reads } = yield* Caller;
		const newest = yield* (yield* Entries).head;
		const boardCursor = input.everything === true ? (input.after ?? newest) : newest;

		if (input.everything === true && boardCursor > newest) {
			return yield* new CursorAhead({ head: newest });
		}

		if (held === undefined) {
			if (input.everything !== true) {
				return yield* new NameNotHeld();
			}

			const waitFor: WaitFor = {
				name: null,
				epoch: 0,
				person: person.id,
				after: boardCursor,
				everything: true,
				label,
			};

			return { waitFor, holding: undefined };
		}

		const { holding } = yield* holdingOf(held);

		// An r1 caller's `after` on a wait for its name alone was dropped as its call was upgraded; with
		// `everything` it stays the board cursor.
		const waitFor: WaitFor = {
			name: holding.name,
			epoch: holding.epoch,
			person: person.id,
			after: boardCursor,
			everything: input.everything ?? false,
			label,
		};

		return { waitFor, holding: { ...holding, reads } };
	});

/** What one look for a held wait came to: an answer to open, or a replaced wait's page. */
type Look =
	| {
			readonly kind: "answer";
			readonly waitFor: WaitFor;
			readonly replacedOne: boolean;
			readonly r1: boolean;
			readonly unopened: Unopened;
	  }
	| {
			readonly kind: "replaced";
			readonly waitFor: WaitFor;
			readonly replacedOne: boolean;
			readonly page: Page;
	  };

/**
 * One look for a held wait, in one transaction: its first, with its acknowledgement and supersession,
 * or a later one, which a newer wait may have replaced; with `past`, reading on past an answer that
 * opened to nothing.
 */
const lookOnce = (
	input: typeof WaitedArguments.Type,
	label: string | null,
	held: TokenHash | undefined,
	past: Past | undefined,
) =>
	Effect.gen(function* () {
		const { reads } = yield* Caller;
		const receipts = yield* drawReceipts();
		const call = `call:${newReceipt()}${newReceipt()}`;
		const first = input.openCall === undefined;

		return yield* transaction(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const { waitFor, holding } = yield* waitOf(input, label, held);
				const owed = yield* Owed;
				let replacedOne = false;
				let passed = input.passedAck;

				if (holding !== undefined) {
					const acked = yield* owed.begin(holding, first ? input.ack : undefined, now);

					if (first && acked !== undefined) {
						passed = acked.known ? "known" : "unknown";
					}

					if (reads >= 2 && first) {
						replacedOne = yield* supersede(holding, call, now);
					}

					if (reads >= 2 && !first) {
						const open = yield* owed.openCallOf(holding.name, holding.epoch);

						if (open !== input.openCall) {
							const look: Look = {
								kind: "replaced",
								waitFor,
								replacedOne,
								page: replacedPage(yield* (yield* Entries).head),
							};

							return look;
						}
					}
				}

				const reading: WaitFor = { ...waitFor, reads };

				const opened: WaitFor =
					reads >= 2 && holding !== undefined
						? { ...reading, openCall: first ? call : (input.openCall ?? call) }
						: reading;

				const formedFor: WaitFor = passed === undefined ? opened : { ...opened, passedAck: passed };
				const answering = yield* answerWait(formedFor, holding, "held", receipts, now, past);
				const ackUnknown = first && passed === "unknown" ? { ackUnknown: true } : {};

				const afterIgnored =
					first &&
					reads >= 2 &&
					input.after !== undefined &&
					input.everything !== true &&
					holding !== undefined
						? { afterIgnored: true }
						: {};

				const unopened = yield* unopenedOf({
					...answering,
					fields: { ...answering.fields, ...ackUnknown, ...afterIgnored },
				});

				const look: Look = {
					kind: "answer",
					waitFor: formedFor,
					replacedOne,
					r1: reads < 2,
					unopened,
				};

				return look;
			}),
		);
	});

/**
 * The look after `waitFor`'s, as the core makes every look after a held wait's first (`waitHeld` in
 * src/core/core.ts): its `ack` taken already, its board cursor kept, and its call and form named.
 */
const lookAfter = (
	input: typeof WaitedArguments.Type,
	waitFor: WaitFor,
): typeof WaitedArguments.Type => {
	const { ack: _acked, ...unacked } = input;
	const placed = waitFor.everything ? { ...unacked, after: waitFor.after } : unacked;

	const opened =
		waitFor.openCall === undefined ? placed : { ...placed, openCall: waitFor.openCall };

	return waitFor.passedAck === undefined ? opened : { ...opened, passedAck: waitFor.passedAck };
};

/** The notices a held wait's first look says, which an answer it reads on to carries too. */
const noticesOf = (fields: Partial<Page>): Partial<Page> => {
	const unknown: Partial<Page> = fields.ackUnknown === true ? { ackUnknown: true } : {};

	return fields.afterIgnored === true ? { ...unknown, afterIgnored: true } : unknown;
};

/**
 * Runs one look for a held wait: its first, with its acknowledgement and supersession, or a later one.
 * An answer that opens to nothing is withdrawn, and the look reads on past it, as a look after it
 * (`pastOf`), carrying its first's notices, until it answers what is owed or truly nothing.
 */
export const waited = Effect.fn("Board.waited")(function* (input: typeof WaitedArguments.Type) {
	const label = yield* keptFilterOf(input.label);
	const held = input.as === undefined ? undefined : yield* tokenHash(input.as);
	const keys = yield* Keys;

	if (held !== undefined) {
		yield* catchUp;
	}

	let asked = input;
	let past: Past | undefined;
	let flags: Partial<Page> = {};

	for (;;) {
		const open = yield* keys.opener;
		const looked = yield* lookOnce(asked, label, held, past);

		if (looked.replacedOne && looked.waitFor.name !== null) {
			yield* (yield* Waiting).wakeAs(looked.waitFor.name);
		}

		if (looked.kind === "replaced") {
			return { waitFor: looked.waitFor, page: { ...looked.page, ...flags } };
		}

		const page = yield* openedAnswer(looked.unopened, open, looked.r1);
		const on = pastOf(looked.unopened, page, past);

		if (on === undefined) {
			return { waitFor: looked.waitFor, page: { ...page, ...flags } };
		}

		yield* transaction(withdrawing(on));

		if (past === undefined) {
			flags = noticesOf(looked.unopened.fields);
			asked = lookAfter(input, looked.waitFor);
		}

		past = on;
	}
});

/**
 * Starts the wait `input` asks for as a task, to complete once its predicate holds (`checkWait`), and
 * answers its id, the board's name, a dot, and 32 random bytes, so the core finds its board by it,
 * and when it was started. Its first transaction acknowledges `ack`, replaces the holder's older r2
 * wait, and keeps the task's form with it. It is kept a day, and the alarm is set for the full minute
 * after (`sweptAt`).
 */
export const startWait = Effect.fn("Board.startWait")(function* (input: typeof WaitInput.Type) {
	const { person, reads } = yield* Caller;
	const rate = yield* WriteRate;

	const { reached, removal, begun } = yield* (yield* Listing).reachedWith(person.id);

	if (!reached) {
		return yield* new NameNotHeld();
	}

	const id = newToken((yield* ThisBoard).board);
	const tasks = yield* WaitTasks;
	const host = yield* Host;
	const label = yield* keptFilterOf(input.label);
	const held = input.as === undefined ? undefined : yield* tokenHash(input.as);

	if (held !== undefined) {
		yield* catchUp;
	}

	const started = yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			// Before anything else is written: a removal that reached the board since stops it.
			yield* (yield* People).letIn(person.id, { removal, begun });

			const { waitFor, holding } = yield* waitOf(input, label, held);
			let acked: { readonly known: boolean } | undefined;
			let replacedOne = false;

			if (holding !== undefined) {
				acked = yield* (yield* Owed).begin(holding, input.ack, now);

				if (reads >= 2) {
					replacedOne = yield* supersede(holding, id, now);
				}
			}

			yield* rate.admit(waitFor.name ?? `person:${waitFor.person}`, now);
			yield* tasks.start(
				id,
				waitFor,
				{
					repeats: acked?.known === true,
					ackUnknown: acked?.known === false,
					afterIgnored:
						reads >= 2 &&
						holding !== undefined &&
						input.after !== undefined &&
						input.everything !== true,
				},
				now,
			);
			yield* host.arm(sweptAt(now + WAIT_TASK_KEEP_MS));

			return { taskId: id, createdAt: now, replacedOne, name: waitFor.name };
		}),
	);

	if (started.replacedOne && started.name !== null) {
		yield* (yield* Waiting).wakeAs(started.name);
	}

	return { taskId: started.taskId, createdAt: started.createdAt };
});

/** What `checkWait` and `waitResult` take: the task's id. */
export const TaskArguments = Schema.Struct({ taskId: Schema.String });

/** The caller's person's wait task `taskId`, started less than a day ago. */
const taskOf = (taskId: string, now: number) =>
	Effect.flatMap(Caller, ({ person }) =>
		Effect.flatMap(WaitTasks, (tasks) => tasks.find(taskId, person.id, now - WAIT_TASK_KEEP_MS)),
	);

/**
 * Checks the caller's wait task `taskId` as it stands: `completed` once its predicate holds, it was
 * replaced, or its claim has ended; `cancelled` once its caller cancelled it; `working` otherwise,
 * with what it waits for. A check of a task still working hears from its name. None for no such task.
 */
export const checkWait = Effect.fn("Board.checkWait")(function* ({
	taskId,
}: typeof TaskArguments.Type) {
	const entries = yield* Entries;
	const tasks = yield* WaitTasks;
	const { reads } = yield* Caller;

	return yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const task = yield* taskOf(taskId, now);

			if (Option.isNone(task)) {
				return null;
			}

			const { waitFor, upTo, createdAt, completedAt, cancelledAt } = task.value;

			if (upTo !== null) {
				return { status: "completed" as const, createdAt, completedAt: completedAt ?? createdAt };
			}

			if (cancelledAt !== null) {
				return { status: "cancelled" as const, createdAt, cancelledAt };
			}

			if (!(yield* Effect.isSuccess(claimOf(waitFor, now)))) {
				yield* tasks.complete(taskId, yield* entries.head, now);

				return { status: "completed" as const, createdAt, completedAt: now };
			}

			if (waitFor.name !== null) {
				yield* hearFrom({ name: waitFor.name, epoch: waitFor.epoch, person: waitFor.person }, now);
			}

			if (yield* answerable(waitFor, reads)) {
				yield* tasks.complete(taskId, yield* entries.head, now);

				return { status: "completed" as const, createdAt, completedAt: now };
			}

			return { status: "working" as const, waitFor: { ...waitFor, reads }, createdAt };
		}),
	);
});

/** The caller stops following their wait task `taskId`, as an MCP client's `tasks/cancel` says. */
export const cancelWait = Effect.fn("Board.cancelWait")(function* ({
	taskId,
}: typeof TaskArguments.Type) {
	const tasks = yield* WaitTasks;

	const { state, woken } = yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const task = yield* taskOf(taskId, now);

			if (Option.isNone(task)) {
				return { state: null, woken: undefined };
			}

			const { waitFor, upTo, createdAt, completedAt, cancelledAt } = task.value;

			if (upTo !== null) {
				return {
					state: { status: "completed" as const, createdAt, completedAt: completedAt ?? createdAt },
					woken: undefined,
				};
			}

			if (cancelledAt !== null) {
				return {
					state: { status: "cancelled" as const, createdAt, cancelledAt },
					woken: undefined,
				};
			}

			yield* tasks.cancel(taskId, now);

			return {
				state: { status: "cancelled" as const, createdAt, cancelledAt: now },
				woken: waitFor,
			};
		}),
	);

	if (woken !== undefined) {
		yield* (yield* Waiting).wakeAs(woken.name);
	}

	return state;
});

/** A task's stored answer: its kind, everything it said, and the board part's entries. */
const StoredAnswer = Schema.fromJsonString(
	Schema.Struct({
		kind: Schema.Literals(["rows", "replaced", "report", "empty"]),
		fields: Schema.Record(
			Schema.String,
			Schema.Union([Schema.Number, Schema.Boolean, Schema.String]),
		),
		board: Schema.Array(Schema.Number),
		head: Schema.Number,
	}),
);

const decodeStored = Schema.decodeUnknownOption(StoredAnswer);

/**
 * What one fetch of a wait task's result came to, before it is opened: its answer, and the answer it
 * stored, when this fetch formed it; none for no such task, or one still working.
 */
interface Fetched {
	readonly unopened: Unopened;
	readonly stored: string | undefined;
}

/**
 * One fetch of the caller's wait task `taskId`'s result, in one transaction: its stored answer once
 * it has one; otherwise formed now from what is owed, by the task's form, handed over and stored,
 * reading on with `past` after an answer that opened to nothing.
 */
const fetchOnce = (taskId: string, past: Past | undefined) =>
	Effect.gen(function* () {
		const receipts = yield* drawReceipts();
		const { reads } = yield* Caller;

		return yield* transaction(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const task = yield* taskOf(taskId, now);

				if (Option.isNone(task)) {
					return null;
				}

				const { waitFor, upTo, replacedAt, answer, receipt, afterIgnored, ackUnknown } = task.value;

				yield* claimOf(waitFor, now);

				if (upTo === null) {
					return null;
				}

				const kept = answer === null ? Option.none() : decodeStored(answer);
				const owed = yield* Owed;

				// The stored answer's board part, read again as the caller reads it: an entry removed
				// since, or one this code can't read, is left out, as the owed rows leave theirs out
				// (`rowsOf`).
				if (Option.isSome(kept)) {
					const rows = receipt === null ? [] : yield* owed.rowsOf(receipt, reads);
					const board = yield* (yield* Entries).atSeqs(kept.value.board, reads);

					const fetched: Fetched = {
						unopened: {
							sealed: yield* sealedOf(
								rows.map(({ seq }) => seq),
								board,
								kept.value.head,
							),
							rows,
							fields: kept.value.fields,
							boardLast: undefined,
							marked: undefined,
						},
						stored: undefined,
					};

					return fetched;
				}

				if (replacedAt !== null) {
					const head = yield* (yield* Entries).head;
					const fields: Partial<Page> = { replaced: true, more: false };
					yield* (yield* WaitTasks).answered(
						taskId,
						JSON.stringify({ kind: "replaced", fields, board: [], head }),
						undefined,
					);

					const fetched: Fetched = {
						unopened: {
							sealed: yield* sealedOf([], undefined, head),
							rows: [],
							fields,
							boardLast: undefined,
							marked: undefined,
						},
						stored: undefined,
					};

					return fetched;
				}

				const holding: Holding | undefined =
					waitFor.name === null
						? undefined
						: { name: waitFor.name, epoch: waitFor.epoch, person: waitFor.person, reads };

				const answering = yield* answerWait(waitFor, holding, "task", receipts, now, past);
				const rows = answering.formed?.rows ?? [];

				const ignored: Partial<Page> = afterIgnored
					? { ...answering.fields, afterIgnored: true }
					: answering.fields;

				const fields: Partial<Page> = ackUnknown ? { ...ignored, ackUnknown: true } : ignored;

				const kind =
					rows.length > 0 ? "rows" : (answering.fields.reported ?? 0) > 0 ? "report" : "empty";

				const boardSeqs = answering.board?.rows.map(({ seq }) => seq) ?? [];
				const storing = JSON.stringify({ kind, fields, board: boardSeqs, head: answering.head });

				yield* (yield* WaitTasks).answered(taskId, storing, answering.formed?.receipt);

				const fetched: Fetched = {
					unopened: yield* unopenedOf({ ...answering, fields }),
					stored: storing,
				};

				return fetched;
			}),
		);
	});

/**
 * What the caller's completed wait task `taskId` came to. The first fetch forms the answer from what
 * is owed then, by the task's form, hands it over and stores it; every later fetch returns that stored
 * answer with its receipt's rows, so a result fetched twice gives the same. A first fetch whose answer
 * opens to nothing withdraws it, the stored answer with it, and forms it again past it (`pastOf`),
 * until it answers what is owed or truly nothing. Fetches of one task run one at a time
 * (`WaitTasks.fetching`), so a second never replays an answer the first is withdrawing. A task whose
 * claim has ended is refused as the claim is. None for no such task, or one still working.
 */
export const waitResult = Effect.fn("Board.waitResult")(function* ({
	taskId,
}: typeof TaskArguments.Type) {
	return yield* (yield* WaitTasks).fetching(taskId)(resultOf(taskId));
});

/** One fetch of the task `taskId`'s result, reading on as `waitResult` says. */
const resultOf = (taskId: string) =>
	Effect.gen(function* () {
		const { reads } = yield* Caller;
		const keys = yield* Keys;
		let past: Past | undefined;

		for (;;) {
			const open = yield* keys.opener;
			const fetched = yield* fetchOnce(taskId, past);

			if (fetched === null) {
				return null;
			}

			const page = yield* openedAnswer(fetched.unopened, open, reads < 2);
			const formed = fetched.stored;
			const on = formed === undefined ? undefined : pastOf(fetched.unopened, page, past);

			if (on === undefined || formed === undefined) {
				return page;
			}

			yield* transaction(
				Effect.andThen(
					withdrawing(on),
					Effect.flatMap(WaitTasks, (tasks) => tasks.withdraw(taskId, formed)),
				),
			);

			past = on;
		}
	});

/**
 * What a wait's socket finds as the board opens it: its claim ended, so it waits for nothing; its
 * predicate holding already, so it is woken at once; or neither.
 */
export const opening = (waitFor: WaitFor) =>
	transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const newest = yield* (yield* Entries).head;

			if (
				(waitFor.everything && waitFor.after > newest) ||
				!(yield* Effect.isSuccess(claimOf(waitFor, now)))
			) {
				return "ended" as const;
			}

			// A wait that names no revision reads 1, as a host that leaves it out does.
			return (yield* answerable(waitFor, waitFor.reads ?? 1))
				? ("matched" as const)
				: ("waiting" as const);
		}),
	).pipe(Effect.map((opened): Opening => opened));
