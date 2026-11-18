import {
	type Actor,
	type AskStatus,
	type Audience,
	type BriefingPrompt,
	type Entry,
	type Position,
	type UploadType,
	type QuestionPrompt,
	type ReviewPrompt,
	upgradeAsk,
	upgradeEntry,
} from "@loopbacktools/contract";
import * as Contract from "@loopbacktools/contract/schema";
import { Context, Effect, Layer, Option, Result, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { AskRecord, EntryRecord } from "../domain/ask.ts";
import { newId } from "../domain/ids.ts";
import type { List, Paged } from "../domain/pages.ts";
import { read } from "./read.ts";

const { REVISION } = Contract;

interface AskRow {
	readonly id: string;
	readonly kind: string;
	readonly key: string;
	readonly status: string;
	readonly prompt: string;
	readonly version: number;
	readonly blocking: string | null;
	readonly project: string | null;
	readonly client: string | null;
	readonly raisedBy: string | null;
	readonly audience: string | null;
	readonly revises: string | null;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt: string | null;
	readonly lastWaitedAt: string | null;
	readonly followedUntil: string | null;
	/** The newest revision any of the ask was written at, its thread included. */
	readonly revision: number;
}

interface EntryRow {
	readonly askId: string;
	readonly seq: number;
	readonly body: string;
	readonly deliveredAt: string | null;
	readonly revision: number;
}

/** A column holding JSON, parsed. */
const parsedJson = (json: string): Result.Result<unknown, string> => {
	try {
		return Result.succeed(JSON.parse(json));
	} catch {
		return Result.fail("it is not JSON");
	}
};

/** A column holding a message as JSON, decoded. */
const parsed = <A>(schema: Schema.Codec<A, unknown>, json: string): Result.Result<A, string> =>
	Result.flatMap(parsedJson(json), (value) => read(schema, value));

/**
 * A stored ask as this code reads it, or why it can't: what a deploy once left half-written, say.
 * One written at an older revision is upgraded first. What `read` hands back holds nothing from a
 * newer revision, so it is what this code writes.
 */
const askOf = (written: AskRow): Result.Result<AskRecord, string> =>
	Result.gen(function* () {
		const row = upgradeAsk(
			{ ...written, prompt: yield* parsedJson(written.prompt) },
			written.revision,
		) as Omit<AskRow, "prompt"> & { readonly prompt: unknown };
		const head = {
			id: row.id,
			key: row.key,
			status: (yield* read(Contract.AskStatus, row.status)) as AskStatus,
			version: row.version,
			blocking: row.blocking,
			project: row.project,
			client: row.client,
			raisedBy:
				row.raisedBy === null ? null : ((yield* parsed(Contract.Actor, row.raisedBy)) as Actor),
			audience:
				row.audience === null
					? null
					: ((yield* parsed(Contract.Audience, row.audience)) as Audience),
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			closedAt: row.closedAt,
			lastWaitedAt: row.lastWaitedAt,
			followedUntil: row.followedUntil,
		};
		switch (row.kind) {
			case "question": {
				const prompt = yield* read(Contract.QuestionPrompt, row.prompt);
				return { ...head, kind: "question", prompt: prompt as QuestionPrompt } as const;
			}
			case "review": {
				const prompt = yield* read(Contract.ReviewPrompt, row.prompt);
				return {
					...head,
					kind: "review",
					prompt: prompt as ReviewPrompt,
					revises: row.revises,
				} as const;
			}
			case "briefing": {
				const prompt = yield* read(Contract.BriefingPrompt, row.prompt);
				return { ...head, kind: "briefing", prompt: prompt as BriefingPrompt } as const;
			}
			default:
				return yield* Result.fail(`it is of the kind "${row.kind}"`);
		}
	});

/**
 * A stored thread entry as this code reads it, or why it can't. One written at an older revision is
 * upgraded first: each entry is stamped once, with the revision it was written at.
 */
const entryOf = (row: EntryRow): Result.Result<EntryRecord, string> =>
	row.revision > REVISION
		? Result.fail(`it was written at revision ${row.revision}, after this code's`)
		: Result.map(
				Result.flatMap(parsedJson(row.body), (body) =>
					read(Contract.Entry, upgradeEntry(body, row.revision)),
				),
				(entry) => ({
					askId: row.askId,
					seq: row.seq,
					entry: entry as Entry,
					deliveredAt: row.deliveredAt,
				}),
			);

/** How many ids in a row a store draws for one new row before it takes itself to be broken. */
const DRAWS = 8;

/**
 * Keeps a new row under a new id, as `insert` writes the row `row` builds around it, answering whether
 * it kept it. An id another row already has is drawn again: ids are short, so unique only within the
 * store that holds them.
 */
const underNewId = <A extends { readonly id: string }>(
	row: (id: string) => A,
	insert: (row: A) => Effect.Effect<boolean>,
	what: string,
): Effect.Effect<A> =>
	Effect.gen(function* () {
		for (let draw = 0; draw < DRAWS; draw++) {
			const drawn = row(newId());
			if (yield* insert(drawn)) return drawn;
		}
		return yield* Effect.die(
			new Error(`No id drawn for a new ${what} was free, in ${DRAWS} draws.`),
		);
	});

/**
 * What an agent's move made of what an ask shows, as the store keeps it with the move: what it
 * shows, at which version, and what blocks the agent.
 */
export interface Revision {
	readonly prompt: AskRecord["prompt"];
	readonly version: number;
	readonly blocking: string | null;
}

/**
 * Persistence for asks and their threads. Storage failing is a defect, not an error to handle.
 *
 * Every ask and entry is stamped with the revision of the contract it was written at. An ask's is the
 * newest any of it was written at, its thread included, so code reading it knows from that alone
 * whether it can. One from a later revision than this code's, as after a rollback, is never read:
 * left out of every list and found by no lookup, so nothing here rewrites it. Everything read is
 * decoded, and a row that doesn't decode is passed over the same way, and logged, rather than
 * handed on. See docs/design/versioned-messages.md.
 */
export class AskStore extends Context.Service<
	AskStore,
	{
		readonly find: (id: string) => Effect.Effect<Option.Option<AskRecord>>;
		/** The newest ask with this key, still open or holding an undelivered reply, waited on since `since`. */
		readonly findRetry: (key: string, since: string) => Effect.Effect<Option.Option<AskRecord>>;
		/** Whether any review revises the ask `id`, at whatever revision it was written. */
		readonly hasRevision: (id: string) => Effect.Effect<boolean>;
		/**
		 * Keeps a new ask under a new id, which it draws: `record` builds the ask around it. It answers
		 * the ask as kept.
		 */
		readonly insert: (record: (id: string) => AskRecord) => Effect.Effect<AskRecord>;
		readonly touchWaited: (id: string, at: string) => Effect.Effect<void>;
		/** Shows a task's agent following the ask until `until`; `null` shows it gone. */
		readonly followUntil: (id: string, until: string | null) => Effect.Effect<void>;
		/**
		 * Ends every following that ran out at or before `at`, and names their asks. One statement,
		 * so a poll that extends a following can't be undone by the alarm ending it.
		 */
		readonly endFollows: (at: string) => Effect.Effect<string[]>;
		/** When the soonest following still running runs out, if any is. */
		readonly nextFollowEnd: Effect.Effect<Option.Option<string>>;
		/** An ask's thread. One holding an entry this code can't read is a defect. */
		readonly thread: (id: string) => Effect.Effect<EntryRecord[]>;
		/** The threads of several asks, leaving out each ask whose thread this code can't read. */
		readonly threads: (ids: readonly string[]) => Effect.Effect<Map<string, EntryRecord[]>>;
		/**
		 * One turn's write to the ask: appends the entries of `turn` to its thread and sets its
		 * status, as one update of the ask's row. `state` and `sort_at`, which the inbox's index
		 * holds, are written only when the status becomes `closed`, so a turn that leaves the ask
		 * open writes the row alone. `waited` stamps `last_waited_at` in the same write, and
		 * `revision`, what an agent's move made of what the ask shows, is kept in it too.
		 */
		readonly move: (
			askId: string,
			turn: readonly Entry[],
			status: AskStatus,
			at: string,
			waited: boolean,
			revision?: Revision,
		) => Effect.Effect<EntryRecord[]>;
		/**
		 * The oldest human entry not yet handed to an agent: replies reach it in the order they were
		 * given, so replies on a briefing are not passed over for a dismissal that followed them.
		 */
		readonly undelivered: (askId: string) => Effect.Effect<Option.Option<EntryRecord>>;
		/**
		 * Marks the entry handed to the agent, by the blocking call `to` names when the caller named it
		 * (`null` otherwise), so a cancel of that call can take it back.
		 */
		readonly markDelivered: (
			askId: string,
			seq: number,
			at: string,
			to: string | null,
		) => Effect.Effect<void>;
		/**
		 * Marks every human entry on the ask as handed to the agent, which its move on the ask shows it
		 * had: none can be taken back after. One already handed over for good is left as it is.
		 */
		readonly markAllDelivered: (askId: string, at: string) => Effect.Effect<void>;
		/**
		 * Records that the caller cancelled the blocking call `call` names, and forgets the cancels
		 * recorded before `forgetBefore`.
		 */
		readonly cancelCall: (call: string, at: string, forgetBefore: string) => Effect.Effect<void>;
		/** Whether the caller cancelled the blocking call `call` names. */
		readonly callCancelled: (call: string) => Effect.Effect<boolean>;
		/**
		 * Marks every entry handed to the blocking call `call` names at or after `since` as not handed
		 * to the agent.
		 */
		readonly takeBack: (call: string, since: string) => Effect.Effect<void>;
		/**
		 * Up to `limit` asks of a list, newest first: the open ones by when they were created, the
		 * closed ones by when they closed. Starts before the position `before` names, or at the newest
		 * when null. It reads one row past the page, which says whether the list carries on.
		 */
		readonly page: (
			list: List,
			before: Position | null,
			limit: number,
		) => Effect.Effect<Paged<AskRecord>>;
		/** Records that an agent stopped following the reply to its turn `afterSeq`. */
		readonly cancelTask: (askId: string, afterSeq: number, at: string) => Effect.Effect<void>;
		readonly taskCancelledAt: (
			askId: string,
			afterSeq: number,
		) => Effect.Effect<Option.Option<string>>;
		/** Runs `effect` as one storage transaction. */
		readonly transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
	}
>()("loopback/AskStore") {
	static readonly layer = Layer.effect(
		AskStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			/** The asks among `rows` this code can read. */
			const readable = Effect.fnUntraced(function* (rows: ReadonlyArray<AskRow>) {
				const records: AskRecord[] = [];
				for (const row of rows) {
					const record = askOf(row);
					if (Result.isSuccess(record)) records.push(record.success);
					else
						yield* Effect.logError(
							`Ask ${row.id} can't be read, so it is left out: ${record.failure}.`,
						);
				}
				return records;
			});
			const asks = (statement: Effect.Effect<ReadonlyArray<AskRow>, unknown>) =>
				statement.pipe(Effect.orDie, Effect.flatMap(readable));
			// Rows from a later revision are left out by every query, never read.
			const columns = sql.literal(`
				id, kind, key, status, prompt, version, blocking, project, client,
				raised_by AS raisedBy, audience, revises, created_at AS createdAt, updated_at AS updatedAt,
				closed_at AS closedAt, last_waited_at AS lastWaitedAt, followed_until AS followedUntil,
				revision
			`);
			const entryColumns = sql.literal(
				"ask_id AS askId, seq, body, delivered_at AS deliveredAt, revision",
			);
			/** An ask's entries, or a defect when one can't be read: an operation must see its whole thread. */
			const entries = (askId: string, rows: ReadonlyArray<EntryRow>) =>
				Effect.forEach(rows, (row) =>
					Result.match(entryOf(row), {
						onSuccess: Effect.succeed,
						onFailure: (why) =>
							Effect.die(new Error(`Entry ${row.seq} of ask ${askId} can't be read: ${why}.`)),
					}),
				);
			const first = <A>(effect: Effect.Effect<A[]>) =>
				Effect.map(effect, (rows) => Option.fromNullishOr(rows[0]));

			return AskStore.of({
				find: (id) =>
					first(
						asks(
							sql<AskRow>`SELECT ${columns} FROM asks WHERE id = ${id} AND revision <= ${REVISION}`,
						),
					),

				findRetry: (key, since) =>
					first(
						asks(sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE key = ${key}
								AND revision <= ${REVISION}
								AND last_waited_at >= ${since}
								AND (
									status != 'closed'
									OR EXISTS (
										SELECT 1 FROM entries
										WHERE entries.ask_id = asks.id
											AND entries.author = 'human'
											AND entries.delivered_at IS NULL
									)
								)
							ORDER BY created_at DESC
							LIMIT 1
						`),
					),

				hasRevision: (id) =>
					sql`SELECT 1 FROM asks WHERE revises = ${id} LIMIT 1`.pipe(
						Effect.map((rows) => rows.length > 0),
						Effect.orDie,
					),

				insert: (record) =>
					underNewId(
						record,
						(drawn) =>
							sql`
								INSERT INTO asks ${sql.insert({
									id: drawn.id,
									kind: drawn.kind,
									key: drawn.key,
									status: drawn.status,
									prompt: JSON.stringify(drawn.prompt),
									version: drawn.version,
									blocking: drawn.blocking,
									project: drawn.project,
									client: drawn.client,
									raised_by: drawn.raisedBy === null ? null : JSON.stringify(drawn.raisedBy),
									audience: drawn.audience === null ? null : JSON.stringify(drawn.audience),
									revises: drawn.kind === "review" ? drawn.revises : null,
									created_at: drawn.createdAt,
									updated_at: drawn.updatedAt,
									closed_at: drawn.closedAt,
									last_waited_at: drawn.lastWaitedAt,
									followed_until: drawn.followedUntil,
									revision: REVISION,
									state: drawn.status === "closed" ? 1 : 0,
									sort_at: Date.parse(
										drawn.status === "closed" ? (drawn.closedAt ?? drawn.updatedAt) : drawn.createdAt,
									),
								})}
								ON CONFLICT (id) DO NOTHING
								RETURNING id
							`.pipe(
								Effect.map((rows) => rows.length > 0),
								Effect.orDie,
							),
						"ask",
					),

				touchWaited: (id, at) =>
					sql`UPDATE asks SET last_waited_at = ${at} WHERE id = ${id}`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),

				followUntil: (id, until) =>
					sql`UPDATE asks SET followed_until = ${until} WHERE id = ${id}`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),

				endFollows: (at) =>
					sql<{ readonly id: string }>`
						UPDATE asks SET followed_until = NULL
						WHERE followed_until IS NOT NULL AND followed_until <= ${at}
						RETURNING id
					`.pipe(
						Effect.map((rows) => rows.map((row) => row.id)),
						Effect.orDie,
					),

				nextFollowEnd: sql<{ readonly until: string | null }>`
					SELECT MIN(followed_until) AS until FROM asks WHERE followed_until IS NOT NULL
				`.pipe(
					Effect.map((rows) => Option.fromNullishOr(rows[0]?.until)),
					Effect.orDie,
				),

				thread: (id) =>
					sql<EntryRow>`SELECT ${entryColumns} FROM entries WHERE ask_id = ${id} ORDER BY seq`.pipe(
						Effect.orDie,
						Effect.flatMap((rows) => entries(id, rows)),
					),

				// The ids travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				threads: (ids) =>
					ids.length === 0
						? Effect.succeed(new Map())
						: sql<EntryRow>`
								SELECT ${entryColumns} FROM entries
								WHERE ask_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
								ORDER BY ask_id, seq
							`.pipe(
								Effect.orDie,
								Effect.flatMap(
									Effect.fnUntraced(function* (rows) {
										const byAsk = new Map<string, EntryRecord[]>(ids.map((id) => [id, []]));
										for (const row of rows) {
											const thread = byAsk.get(row.askId);
											if (thread === undefined) continue;
											const entry = entryOf(row);
											if (Result.isSuccess(entry)) {
												thread.push(entry.success);
											} else {
												byAsk.delete(row.askId);
												yield* Effect.logError(
													`Ask ${row.askId} can't be read, so it is left out: entry ${row.seq} can't, as ${entry.failure}.`,
												);
											}
										}
										return byAsk;
									}),
								),
							),

				move: (askId, turn, status, at, waited, revision) =>
					Effect.gen(function* () {
						const [row] = yield* sql<{ readonly last: number }>`
							SELECT COALESCE(MAX(seq), 0) AS last FROM entries WHERE ask_id = ${askId}
						`;
						const moved: EntryRecord[] = [];
						for (const entry of turn) {
							const seq = (row?.last ?? 0) + moved.length + 1;
							yield* sql`INSERT INTO entries ${sql.insert({
								ask_id: askId,
								seq,
								author: entry.author,
								body: JSON.stringify(entry),
								delivered_at: null,
								revision: REVISION,
							})}`;
							moved.push({ askId, seq, entry, deliveredAt: null });
						}
						// Closing is the one turn that moves the ask in the inbox, and it is computed here, in
						// the one way a position is, so a cursor and the index can't disagree.
						const closing = status === "closed";
						yield* sql`
							UPDATE asks
							SET status = ${status},
								updated_at = ${at},
								revision = MAX(revision, ${REVISION})
								${closing ? sql`, closed_at = ${at}, state = 1, sort_at = ${Date.parse(at)}` : sql``}
								${waited ? sql`, last_waited_at = ${at}` : sql``}
								${
									revision === undefined
										? sql``
										: sql`, prompt = ${JSON.stringify(revision.prompt)}, version = ${revision.version}, blocking = ${revision.blocking}`
								}
							WHERE id = ${askId}
						`;
						return moved;
					}).pipe(Effect.orDie),

				undelivered: (askId) =>
					sql<EntryRow>`
						SELECT ${entryColumns} FROM entries
						WHERE ask_id = ${askId} AND author = 'human' AND delivered_at IS NULL
						ORDER BY seq
						LIMIT 1
					`.pipe(
						Effect.orDie,
						Effect.flatMap((rows) => entries(askId, rows)),
						Effect.map((found) => Option.fromNullishOr(found[0])),
					),

				markDelivered: (askId, seq, at, to) =>
					sql`
						UPDATE entries SET delivered_at = ${at}, delivered_to = ${to}
						WHERE ask_id = ${askId} AND seq = ${seq} AND delivered_at IS NULL
					`.pipe(Effect.asVoid, Effect.orDie),

				markAllDelivered: (askId, at) =>
					sql`
						UPDATE entries SET delivered_at = COALESCE(delivered_at, ${at}), delivered_to = NULL
						WHERE ask_id = ${askId} AND author = 'human'
							AND NOT (delivered_at IS NOT NULL AND delivered_to IS NULL)
					`.pipe(Effect.asVoid, Effect.orDie),

				cancelCall: (call, at, forgetBefore) =>
					Effect.all([
						sql`DELETE FROM call_cancellations WHERE cancelled_at < ${forgetBefore}`,
						sql`
							INSERT OR IGNORE INTO call_cancellations (call, cancelled_at)
							VALUES (${call}, ${at})
						`,
					]).pipe(Effect.asVoid, Effect.orDie),

				callCancelled: (call) =>
					sql`SELECT 1 FROM call_cancellations WHERE call = ${call}`.pipe(
						Effect.map((rows) => rows.length > 0),
						Effect.orDie,
					),

				takeBack: (call, since) =>
					sql`
						UPDATE entries SET delivered_at = NULL, delivered_to = NULL
						WHERE delivered_to = ${call} AND delivered_at >= ${since}
					`.pipe(Effect.asVoid, Effect.orDie),

				// One row past the page says whether there is another, counted before any is left out. A page
				// whose every ask can't be read carries on from where it stopped, so it never ends the list.
				page: (list, before, limit) => {
					const state = list === "open" ? 0 : 1;
					const from = (position: Position | null) =>
						position ?? { at: Number.MAX_SAFE_INTEGER, id: "" };
					const scan = (position: Position | null): Effect.Effect<Paged<AskRecord>> => {
						const { at, id } = from(position);
						return sql<AskRow & { readonly sortAt: number }>`
							SELECT ${columns}, sort_at AS sortAt FROM asks
							WHERE state = ${state} AND (sort_at, id) < (${at}, ${id}) AND revision <= ${REVISION}
							ORDER BY sort_at DESC, id DESC LIMIT ${limit + 1}
						`.pipe(
							Effect.orDie,
							Effect.flatMap(
								Effect.fnUntraced(function* (rows) {
									const more = rows.length > limit;
									const taken = rows.slice(0, limit);
									const items = yield* readable(taken);
									const last = taken.at(-1);
									if (items.length === 0 && more && last !== undefined) {
										return yield* scan({ at: last.sortAt, id: last.id });
									}
									return { items, more };
								}),
							),
						);
					};
					return scan(before);
				},

				cancelTask: (askId, afterSeq, at) =>
					sql`
						INSERT OR IGNORE INTO task_cancellations (ask_id, after_seq, cancelled_at)
						VALUES (${askId}, ${afterSeq}, ${at})
					`.pipe(Effect.asVoid, Effect.orDie),

				taskCancelledAt: (askId, afterSeq) =>
					sql<{ readonly cancelledAt: string }>`
						SELECT cancelled_at AS cancelledAt FROM task_cancellations
						WHERE ask_id = ${askId} AND after_seq = ${afterSeq}
					`.pipe(
						Effect.map((rows) =>
							Option.map(Option.fromNullishOr(rows[0]), (row) => row.cancelledAt),
						),
						Effect.orDie,
					),

				transaction: (effect) =>
					sql.withTransaction(effect).pipe(Effect.catchTag("SqlError", Effect.die)),
			});
		}),
	);
}

/** Persistence for event tickets, kept only by their hash. */
export class TicketStore extends Context.Service<
	TicketStore,
	{
		readonly insert: (tokenHash: string, actorId: string, expiresAt: string) => Effect.Effect<void>;
		/** Removes the ticket and gives back who it was for and until when; none if it is unknown. */
		readonly take: (
			tokenHash: string,
		) => Effect.Effect<Option.Option<{ readonly actorId: string; readonly expiresAt: string }>>;
		/** Forgets tickets that expired before `at`. */
		readonly purge: (at: string) => Effect.Effect<void>;
	}
>()("loopback/TicketStore") {
	static readonly layer = Layer.effect(
		TicketStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			return TicketStore.of({
				insert: (tokenHash, actorId, expiresAt) =>
					sql`INSERT INTO event_tickets ${sql.insert({
						token_hash: tokenHash,
						actor_id: actorId,
						expires_at: expiresAt,
					})}`.pipe(Effect.asVoid, Effect.orDie),
				take: (tokenHash) =>
					sql<{ readonly actorId: string; readonly expiresAt: string }>`
						DELETE FROM event_tickets WHERE token_hash = ${tokenHash}
						RETURNING actor_id AS actorId, expires_at AS expiresAt
					`.pipe(
						Effect.map((rows) => Option.fromNullishOr(rows[0])),
						Effect.orDie,
					),
				purge: (at) =>
					sql`DELETE FROM event_tickets WHERE expires_at < ${at}`.pipe(Effect.asVoid, Effect.orDie),
			});
		}),
	);
}

export interface UploadRecord {
	readonly id: string;
	readonly tokenHash: string;
	readonly contentType: UploadType;
	readonly maxBytes: number;
	readonly status: "pending" | "claimed" | "stored";
	readonly size: number | null;
	readonly createdAt: string;
	readonly expiresAt: string;
}

/** Persistence for upload tickets and the uploads they produce. */
export class UploadStore extends Context.Service<
	UploadStore,
	{
		/**
		 * Keeps a new upload ticket under a new id, which it draws: `record` builds the ticket around
		 * it. It answers the ticket as kept.
		 */
		readonly insert: (record: (id: string) => UploadRecord) => Effect.Effect<UploadRecord>;
		readonly find: (id: string) => Effect.Effect<Option.Option<UploadRecord>>;
		readonly findByToken: (tokenHash: string) => Effect.Effect<Option.Option<UploadRecord>>;
		readonly setStatus: (
			id: string,
			status: UploadRecord["status"],
			size: number | null,
		) => Effect.Effect<void>;
	}
>()("loopback/UploadStore") {
	static readonly layer = Layer.effect(
		UploadStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const columns = sql.literal(`
				id, token_hash AS tokenHash, content_type AS contentType, max_bytes AS maxBytes,
				status, size, created_at AS createdAt, expires_at AS expiresAt
			`);
			const one = (statement: Effect.Effect<ReadonlyArray<UploadRecord>, unknown>) =>
				statement.pipe(
					Effect.map((rows) => Option.fromNullishOr(rows[0])),
					Effect.orDie,
				);
			return UploadStore.of({
				insert: (record) =>
					underNewId(
						record,
						(drawn) =>
							sql`
								INSERT INTO uploads ${sql.insert({
									id: drawn.id,
									token_hash: drawn.tokenHash,
									content_type: drawn.contentType,
									max_bytes: drawn.maxBytes,
									status: drawn.status,
									size: drawn.size,
									created_at: drawn.createdAt,
									expires_at: drawn.expiresAt,
								})}
								ON CONFLICT (id) DO NOTHING
								RETURNING id
							`.pipe(
								Effect.map((rows) => rows.length > 0),
								Effect.orDie,
							),
						"upload",
					),
				find: (id) => one(sql<UploadRecord>`SELECT ${columns} FROM uploads WHERE id = ${id}`),
				findByToken: (tokenHash) =>
					one(sql<UploadRecord>`SELECT ${columns} FROM uploads WHERE token_hash = ${tokenHash}`),
				setStatus: (id, status, size) =>
					sql`UPDATE uploads SET status = ${status}, size = ${size} WHERE id = ${id}`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),
			});
		}),
	);
}
