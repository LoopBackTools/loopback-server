import { Clock, Context, Effect, Layer, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { REVISION } from "../../contract/schema.ts";
import { CATCH_UP_CHUNK } from "../../domain/limits.ts";
import { reasonsAt, recipientsOf } from "../../domain/recipients.ts";
import type { Recipient, Standing, ThreadAt } from "../../domain/recipients.ts";
import { EVENTS } from "../../log/index.ts";
import { stored } from "../storage.ts";
import type { Appended } from "./entries.ts";
import { Host } from "./names.ts";

/**
 * Who each entry reached, as a projection of the board's log with a checkpoint (docs/messages.md,
 * "Who a post reaches"): `recipients` and `owed` rows written for each post and reply, and each
 * name's standing in each thread (`thread_followers`), as the domain decides them (`recipientsOf`)
 * from the thread as it stood when the entry was written. The holder of a thread at a seq is read
 * from the log, the newest `claimed` or `released` entry in it before the seq, so there is no second
 * copy of it.
 *
 * It runs inside `Entries.append`, in the transaction that appends, when the checkpoint is just
 * behind the entry; otherwise the entry is left for the catch-up and the alarm is armed for now, in
 * the same transaction. The catch-up runs in chunks of at most `CATCH_UP_CHUNK` entries, one before
 * each call for a name, claim, acknowledgement and watch of a name, and up to ten from the alarm,
 * each in its own transaction, outside the write lock: it reads the checkpoint inside its
 * transaction, so two never project one entry. The first catch-up after the upgrade is the backfill.
 */

/** What a write's projection woke: the names it owed rows to, with their threads, and what else. */
export interface Woke {
	/** Each name owed a row, with the threads of those rows. */
	readonly owed: Map<string, Set<number>>;
	/** The threads whose labels changed, which wakes the label waits of names owed rows in them. */
	readonly labelled: Set<number>;
	/** The threads of what was written, which an `everything` wait with a label is woken by. */
	readonly threads: Set<number>;
	/** Whether the board's head moved, which wakes every open `everything` wait. */
	moved: boolean;
}

/** An empty set of wakes, for one call. */
export const noWakes = (): Woke => ({
	owed: new Map(),
	labelled: new Set(),
	threads: new Set(),
	moved: false,
});

/**
 * The wakes one call collects as it writes, which the operation drains after its commit
 * (`woken` in waits.ts): provided per call, so nothing one call wrote wakes for another.
 */
export class Wakes extends Context.Service<Wakes, Woke>()("loopback/messages/Wakes") {}

/** One row a projection writes: a name, the seq it reached, why, and whether older code wrote it. */
type Row = readonly [name: string, seq: number, reason: string, handed: 0 | null];

/** An entry as the catch-up reads it from the log. */
interface LogRow {
	readonly seq: number;
	readonly kind: string;
	readonly thread: number | null;
	readonly author: string | null;
	readonly data: string | null;
	readonly removed: number;
	readonly revision: number;
	readonly writer: number | null;
}

const ToData = Schema.fromJsonString(Schema.Struct({ to: Schema.Array(Schema.String) }));
const HolderData = Schema.fromJsonString(Schema.Struct({ holder: Schema.String }));
const NameData = Schema.fromJsonString(Schema.Struct({ name: Schema.String }));
const decodeTo = Schema.decodeUnknownResult(ToData);
const decodeHolder = Schema.decodeUnknownResult(HolderData);
const decodeName = Schema.decodeUnknownResult(NameData);

/** The kinds the projection reads, beside which it passes over a kind of this revision's it ignores. */
const KNOWN_KINDS: ReadonlySet<string> = new Set([
	"opened",
	"post",
	"reply",
	"labels",
	"claimed",
	"taken_over",
	"released",
	"lapsed",
	"removed",
	"unfollowed",
]);

/** The reasons this code's own revision knows, for the one statement that touches rows for no caller. */
const OWN_REASONS = reasonsAt(REVISION);

/** A row the projection can't decode, passed over and logged once, by its seq and kind alone. */
const skipped = (seq: number, kind: string) =>
	Effect.logWarning("A board passed over an entry its projection can't decode").pipe(
		Effect.annotateLogs({
			event: EVENTS.projectionSkipped,
			"loopback.entry.seq": seq,
			"loopback.entry.kind": kind,
		}),
	);

/** Notes in the call's wakes the names `rows` owe, in `thread`. */
const woke = (wakes: Woke, rows: ReadonlyArray<Recipient>, thread: number) => {
	for (const { name } of rows) {
		const threads = wakes.owed.get(name) ?? new Set<number>();
		threads.add(thread);
		wakes.owed.set(name, threads);
	}
};

/** The rows the names `reached` take for the entry at `seq`, marked when older code wrote it. */
const rowsOf = (
	reached: ReadonlyArray<Recipient>,
	seq: number,
	olderCode: boolean,
): ReadonlyArray<Row> =>
	reached.map(({ name, reason }) => [name, seq, reason, olderCode ? 0 : null] as const);

/** What a catch-up chunk did: how many entries it read, and whether the board is caught up after it. */
export interface Chunk {
	readonly entries: number;
	readonly caughtUp: boolean;
}

/** The board's projection of who each entry reached. */
export class Recipients extends Context.Service<
	Recipients,
	{
		/** The checkpoint: the seq the recipients are written through, 0 before any. */
		readonly checkpoint: Effect.Effect<number>;
		/**
		 * Projects the entry just appended at `seq`, in its transaction, when the checkpoint is just
		 * behind it; otherwise leaves it for the catch-up and arms the alarm for now.
		 */
		readonly project: (entry: Appended, seq: number) => Effect.Effect<void, never, Host | Wakes>;
		/** One chunk of the catch-up, in a transaction the caller runs it in. */
		readonly chunk: Effect.Effect<Chunk, never, Wakes>;
		/**
		 * The board start's three bounded steps (docs/messages.md, "Who a post reaches"): arms the alarm
		 * when behind, marks what older code may have shown, and notes when an older-code sweep is due.
		 */
		readonly start: Effect.Effect<void, never, Host>;
		/** Recomputes each removed reply's author's standing in its thread from the log. */
		readonly standingAfterRemoval: (
			replied: ReadonlyArray<{ readonly thread: number; readonly author: string }>,
		) => Effect.Effect<void>;
		/** Deletes the rows of removed entries, one statement per table. */
		readonly forget: (seqs: ReadonlyArray<number>) => Effect.Effect<void>;
	}
>()("loopback/messages/Recipients") {
	static readonly layer = Layer.effect(
		Recipients,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			const checkpoint = sql<{ readonly seq: number }>`
				SELECT seq FROM recipients_through WHERE one = 1
			`.pipe(
				Effect.map((rows) => rows[0]?.seq ?? 0),
				stored,
			);

			/** The seq of the board's newest entry, 0 on an empty board. */
			const headNow = sql<{ readonly head: number }>`
				SELECT COALESCE(MAX(seq), 0) AS head FROM entries
			`.pipe(
				Effect.map((rows) => rows[0]?.head ?? 0),
				stored,
			);

			const moveCheckpoint = (seq: number) =>
				sql`
					INSERT INTO recipients_through (one, seq) VALUES (1, ${seq})
					ON CONFLICT (one) DO UPDATE SET seq = excluded.seq
				`.pipe(Effect.asVoid, stored);

			/** The facts of each thread in `threads`: who started it, and whom its post addressed. */
			const factsOf = (threads: ReadonlyArray<number>) =>
				Effect.gen(function* () {
					const json = JSON.stringify(threads);

					const started = yield* sql<{ readonly id: number; readonly startedBy: string }>`
						SELECT id, started_by AS startedBy FROM threads
						WHERE id IN (SELECT value FROM json_each(${json}))
					`.pipe(stored);

					const addressed = yield* sql<{ readonly thread: number; readonly name: string }>`
						SELECT thread, name FROM thread_to WHERE thread IN (SELECT value FROM json_each(${json}))
						ORDER BY thread, rowid
					`.pipe(stored);

					const facts = new Map<number, { startedBy: string; to: Array<string> }>();

					for (const { id, startedBy } of started) {
						facts.set(id, { startedBy, to: [] });
					}

					for (const { thread, name } of addressed) {
						facts.get(thread)?.to.push(name);
					}

					return facts;
				});

			/** Each thread's holder as of `through`, from its newest claim entry at or before it. */
			const holdersAt = (threads: ReadonlyArray<number>, through: number) =>
				Effect.gen(function* () {
					const rows = yield* sql<{ readonly thread: number; readonly data: string | null }>`
						SELECT t.value AS thread, (
							SELECT CASE WHEN e.kind = 'claimed' THEN e.data END FROM entries e
							WHERE e.thread = t.value AND e.kind IN ('claimed', 'released') AND e.seq <= ${through}
							ORDER BY e.seq DESC LIMIT 1
						) AS data
						FROM json_each(${JSON.stringify(threads)}) t
					`.pipe(stored);

					const holders = new Map<number, string | null>();

					for (const { thread, data } of rows) {
						holders.set(
							thread,
							data === null
								? null
								: Option.getOrNull(
										Option.map(Result.getSuccess(decodeHolder(data)), ({ holder }) => holder),
									),
						);
					}

					return holders;
				});

			/** Each name's standing in each thread of `threads`. */
			const followersOf = (threads: ReadonlyArray<number>) =>
				Effect.gen(function* () {
					const rows = yield* sql<{
						readonly thread: number;
						readonly name: string;
						readonly standing: Standing;
					}>`
						SELECT thread, name, standing FROM thread_followers
						WHERE thread IN (SELECT value FROM json_each(${JSON.stringify(threads)}))
					`.pipe(stored);

					const followers = new Map<number, Map<string, Standing>>();

					for (const { thread, name, standing } of rows) {
						const of = followers.get(thread) ?? new Map<string, Standing>();
						of.set(name, standing);
						followers.set(thread, of);
					}

					return followers;
				});

			/**
			 * Writes `rows`: a recipients row each, and an owed row each for a name above its handed-through
			 * mark (`names.cursor`). One statement per table, the rows as one JSON value.
			 */
			const write = (rows: ReadonlyArray<Row>) =>
				rows.length === 0
					? Effect.void
					: Effect.gen(function* () {
							const json = JSON.stringify(rows);

							yield* sql`
								INSERT INTO recipients (name, seq, reason)
								SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
								FROM json_each(${json})
							`.pipe(stored);
							yield* sql`
								INSERT INTO owed (name, seq, reason, handed_epoch)
								SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'),
									json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]')
								FROM json_each(${json}) j
								WHERE json_extract(j.value, '$[1]') > COALESCE(
									(SELECT cursor FROM names WHERE name = json_extract(j.value, '$[0]')), 0
								)
							`.pipe(stored);
						});

			/** Writes the standings that changed, the names released first: one statement each. */
			const writeStandings = (
				released: ReadonlySet<string>,
				changed: ReadonlyMap<string, readonly [number, string, Standing | null]>,
			) =>
				Effect.gen(function* () {
					if (released.size > 0) {
						yield* sql`
							DELETE FROM thread_followers WHERE name IN (SELECT value FROM json_each(${JSON.stringify([...released])}))
						`.pipe(stored);
					}

					const kept = [...changed.values()].filter(([, , standing]) => standing !== null);
					const gone = [...changed.values()].filter(([, , standing]) => standing === null);

					if (kept.length > 0) {
						yield* sql`
							INSERT INTO thread_followers (thread, name, standing)
							SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
							FROM json_each(${JSON.stringify(kept)}) WHERE true
							ON CONFLICT (thread, name) DO UPDATE SET standing = excluded.standing
							WHERE standing <> excluded.standing
						`.pipe(stored);
					}

					if (gone.length > 0) {
						yield* sql`
							DELETE FROM thread_followers WHERE EXISTS (
								SELECT 1 FROM json_each(${JSON.stringify(gone)}) j
								WHERE json_extract(j.value, '$[0]') = thread_followers.thread
									AND json_extract(j.value, '$[1]') = thread_followers.name
							)
						`.pipe(stored);
					}
				});

			const project = (entry: Appended, seq: number) =>
				Effect.gen(function* () {
					const wakes = yield* Wakes;
					wakes.moved = true;

					const written =
						entry.kind === "post" ? seq : "thread" in entry ? entry.thread : undefined;

					if (written !== undefined) {
						wakes.threads.add(written);
					}

					if ((yield* checkpoint) !== seq - 1) {
						yield* (yield* Host).arm(yield* Clock.currentTimeMillis);

						return;
					}

					switch (entry.kind) {
						case "post": {
							const reached = recipientsOf(
								{ kind: "post", author: entry.author, to: entry.to },
								undefined,
							);

							yield* write(rowsOf(reached, seq, false));
							woke(wakes, reached, seq);
							break;
						}

						case "reply": {
							const facts = (yield* factsOf([entry.thread])).get(entry.thread);
							const holder = (yield* holdersAt([entry.thread], seq - 1)).get(entry.thread) ?? null;
							const followers = (yield* followersOf([entry.thread])).get(entry.thread) ?? new Map();

							if (facts !== undefined) {
								const thread: ThreadAt = { ...facts, heldBy: holder, followers };

								const reached = recipientsOf(
									{ kind: "reply", author: entry.author, to: entry.to },
									thread,
								);

								yield* write(rowsOf(reached, seq, false));
								woke(wakes, reached, entry.thread);
							}

							yield* sql`
								INSERT INTO thread_followers (thread, name, standing)
								VALUES (${entry.thread}, ${entry.author}, 'took_part')
								ON CONFLICT (thread, name) DO UPDATE SET standing = 'took_part'
								WHERE standing <> 'took_part'
							`.pipe(stored);
							break;
						}

						case "unfollowed": {
							yield* sql`
								INSERT INTO thread_followers (thread, name, standing)
								VALUES (${entry.thread}, ${entry.name}, 'unfollowed')
								ON CONFLICT (thread, name) DO UPDATE SET standing = 'unfollowed'
								WHERE standing <> 'unfollowed'
							`.pipe(stored);
							break;
						}

						case "released": {
							if (entry.thread === undefined) {
								yield* sql`DELETE FROM thread_followers WHERE name = ${entry.holder}`.pipe(stored);
							}

							break;
						}

						case "labels": {
							wakes.labelled.add(entry.thread);
							break;
						}

						default: {
							break;
						}
					}

					yield* moveCheckpoint(seq);
				});

			/** The removal sweep: the rows of entries older code removed, which it didn't know to delete. */
			const sweep = Effect.gen(function* () {
				yield* sql`
					DELETE FROM owed WHERE EXISTS (SELECT 1 FROM entries e WHERE e.seq = owed.seq AND e.removed = 1)
				`.pipe(stored);
				yield* sql`
					DELETE FROM receipt_rows
					WHERE EXISTS (SELECT 1 FROM entries e WHERE e.seq = receipt_rows.seq AND e.removed = 1)
				`.pipe(stored);
				yield* sql`
					DELETE FROM recipients
					WHERE EXISTS (SELECT 1 FROM entries e WHERE e.seq = recipients.seq AND e.removed = 1)
				`.pipe(stored);
				yield* sql`UPDATE recipients_through SET sweep_due = NULL WHERE one = 1`.pipe(stored);
			});

			const chunk = Effect.gen(function* () {
				const wakes = yield* Wakes;

				const [mark] = yield* sql<{ readonly seq: number; readonly sweepDue: number | null }>`
					SELECT seq, sweep_due AS sweepDue FROM recipients_through WHERE one = 1
				`.pipe(stored);

				const through = mark?.seq ?? 0;

				if (mark?.sweepDue === 1) {
					yield* sweep;
				}

				const log = yield* sql<LogRow>`
					SELECT seq, kind, thread, author, data, removed, revision, writer FROM entries
					WHERE seq > ${through} ORDER BY seq LIMIT ${CATCH_UP_CHUNK}
				`.pipe(stored);

				const last = log.at(-1);

				if (last === undefined) {
					return { entries: 0, caughtUp: true };
				}

				const threads = [
					...new Set(log.flatMap(({ thread }) => (thread === null ? [] : [thread]))),
				];

				const facts = yield* factsOf(threads);
				const holders = yield* holdersAt(threads, through);
				const followers = yield* followersOf(threads);
				const released = new Set<string>();
				const changed = new Map<string, readonly [number, string, Standing | null]>();
				const rows: Array<Row> = [];

				const standingIn = (thread: number) => {
					const of = followers.get(thread) ?? new Map<string, Standing>();
					followers.set(thread, of);

					return of;
				};

				const setStanding = (thread: number, name: string, standing: Standing | null) => {
					const of = standingIn(thread);

					if (standing === null) {
						of.delete(name);
					} else {
						of.set(name, standing);
					}

					changed.set(`${thread}:${name}`, [thread, name, standing]);
				};

				for (const entry of log) {
					if (entry.thread !== null) {
						wakes.threads.add(entry.thread);
					}

					// Later code wrote it, and projects it as it appends it.
					if (entry.revision > REVISION || !KNOWN_KINDS.has(entry.kind)) {
						continue;
					}

					const olderCode = entry.writer === null;

					switch (entry.kind) {
						case "claimed":
						case "released": {
							if (entry.thread === null && entry.kind === "released") {
								const holder = Result.getSuccess(decodeHolder(entry.data));

								if (Option.isNone(holder)) {
									yield* skipped(entry.seq, entry.kind);
									break;
								}

								released.add(holder.value.holder);

								for (const [thread, of] of followers) {
									if (of.has(holder.value.holder)) {
										setStanding(thread, holder.value.holder, null);
									}
								}

								break;
							}

							if (entry.thread !== null) {
								if (entry.kind === "released") {
									holders.set(entry.thread, null);
									break;
								}

								const holder = Result.getSuccess(decodeHolder(entry.data));

								if (Option.isNone(holder)) {
									yield* skipped(entry.seq, entry.kind);
									break;
								}

								holders.set(entry.thread, holder.value.holder);
							}

							break;
						}

						case "unfollowed": {
							const name = Result.getSuccess(decodeName(entry.data));

							if (Option.isNone(name) || entry.thread === null) {
								yield* skipped(entry.seq, entry.kind);
								break;
							}

							setStanding(entry.thread, name.value.name, "unfollowed");
							break;
						}

						case "post":
						case "reply": {
							if (entry.removed === 1 || entry.thread === null || entry.author === null) {
								break;
							}

							const to =
								entry.kind === "reply" && entry.data === null
									? Option.some<ReadonlyArray<string>>([])
									: Option.map(Result.getSuccess(decodeTo(entry.data)), (data) => data.to);

							if (Option.isNone(to)) {
								yield* skipped(entry.seq, entry.kind);
								break;
							}

							const thread = entry.thread;
							const fact = facts.get(thread);

							const reached =
								entry.kind === "post"
									? recipientsOf({ kind: "post", author: entry.author, to: to.value }, undefined)
									: fact === undefined
										? []
										: recipientsOf(
												{ kind: "reply", author: entry.author, to: to.value },
												{
													...fact,
													heldBy: holders.get(thread) ?? null,
													followers: standingIn(thread),
												},
											);

							rows.push(...rowsOf(reached, entry.seq, olderCode));
							woke(wakes, reached, thread);

							if (entry.kind === "reply") {
								setStanding(thread, entry.author, "took_part");
							}

							break;
						}

						default: {
							break;
						}
					}
				}

				yield* write(rows);
				yield* writeStandings(released, changed);
				yield* moveCheckpoint(last.seq);
				wakes.moved = true;

				const head = yield* headNow;

				return { entries: log.length, caughtUp: last.seq >= head };
			});

			const start = Effect.gen(function* () {
				const through = yield* checkpoint;

				const head = yield* headNow;

				if (through < head) {
					yield* (yield* Host).arm(yield* Clock.currentTimeMillis);
				}

				yield* sql`
					UPDATE owed SET handed_epoch = 0
					FROM names
					WHERE owed.name = names.name AND owed.seq <= names.cursor AND owed.handed_epoch IS NULL
						AND owed.reason IN ${sql.in(OWN_REASONS)}
				`.pipe(stored);

				const older = yield* sql<{ readonly older: number }>`
					SELECT EXISTS (SELECT 1 FROM entries WHERE seq > ${through} AND writer IS NULL) AS older
				`.pipe(
					Effect.map((rows) => rows[0]?.older === 1),
					stored,
				);

				if (older) {
					yield* sql`
						INSERT INTO recipients_through (one, seq, sweep_due) VALUES (1, ${through}, 1)
						ON CONFLICT (one) DO UPDATE SET sweep_due = 1
					`.pipe(stored);
				}
			});

			const standingAfterRemoval = (
				replied: ReadonlyArray<{ readonly thread: number; readonly author: string }>,
			) =>
				Effect.gen(function* () {
					const through = yield* checkpoint;
					const pairs = new Map(replied.map((pair) => [`${pair.thread}:${pair.author}`, pair]));

					for (const { thread, author } of pairs.values()) {
						const [last] = yield* sql<{
							readonly replied: number | null;
							readonly unfollowed: number | null;
							readonly released: number | null;
						}>`
							SELECT
								(SELECT MAX(seq) FROM entries WHERE thread = ${thread} AND kind = 'reply'
									AND removed = 0 AND author = ${author} AND seq <= ${through}) AS replied,
								(SELECT MAX(seq) FROM entries WHERE thread = ${thread} AND kind = 'unfollowed'
									AND json_extract(data, '$.name') = ${author} AND seq <= ${through}) AS unfollowed,
								(SELECT MAX(seq) FROM entries WHERE kind = 'released' AND thread IS NULL
									AND json_extract(data, '$.holder') = ${author} AND seq <= ${through}) AS released
						`.pipe(stored);

						const replies = last?.replied ?? 0;
						const left = last?.unfollowed ?? 0;
						const freed = last?.released ?? 0;

						const standing: Standing | null =
							replies > left && replies > freed ? "took_part" : left > freed ? "unfollowed" : null;

						yield* standing === null
							? sql`DELETE FROM thread_followers WHERE thread = ${thread} AND name = ${author}`.pipe(
									stored,
								)
							: sql`
									INSERT INTO thread_followers (thread, name, standing) VALUES (${thread}, ${author}, ${standing})
									ON CONFLICT (thread, name) DO UPDATE SET standing = excluded.standing
								`.pipe(stored);
					}
				});

			const forget = (seqs: ReadonlyArray<number>) =>
				seqs.length === 0
					? Effect.void
					: Effect.gen(function* () {
							const json = JSON.stringify(seqs);

							yield* sql`DELETE FROM recipients WHERE seq IN (SELECT value FROM json_each(${json}))`.pipe(
								stored,
							);
							yield* sql`DELETE FROM owed WHERE seq IN (SELECT value FROM json_each(${json}))`.pipe(
								stored,
							);
							yield* sql`DELETE FROM receipt_rows WHERE seq IN (SELECT value FROM json_each(${json}))`.pipe(
								stored,
							);
						});

			return Recipients.of({
				checkpoint,
				project,
				chunk,
				start,
				standingAfterRemoval,
				forget,
			});
		}),
	);
}
