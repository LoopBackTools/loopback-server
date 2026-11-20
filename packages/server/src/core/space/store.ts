import {
	type ActionPrompt,
	type Actor,
	type AskStatus,
	type Audience,
	type Entry,
	type PermissionRequest,
	type Position,
	type UploadType,
	type QuestionPrompt,
	type ReviewPrompt,
	type UpdatePrompt,
	upgradeAsk,
	upgradeEntry,
	upgradesWithThread,
} from "@loopbacktools/contract";
import * as Contract from "@loopbacktools/contract/schema";
import { Context, Data, Effect, Layer, Option, Result, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import { SafeMessage } from "../../log/index.ts";
import { type AskRecord, type EntryRecord, type Marks, toAsk } from "../domain/ask.ts";
import type { Hook } from "../domain/hooks.ts";
import { newId } from "../domain/ids.ts";
import { type List, type Paged, SCAN_PAGES } from "../domain/pages.ts";
import { type Reader, type StoreOwner, visible } from "../domain/reader.ts";
import { ftsQuery, indexedText } from "../domain/search.ts";
import { read } from "./read.ts";
import { Host } from "./services.ts";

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
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt: string | null;
	readonly lastWaitedAt: string | null;
	readonly followedUntil: string | null;
	readonly hook: string | null;
	/** The tool call a permission prompt is about, as JSON (`PermissionRequest`). */
	readonly hookRequest: string | null;
	/** The newest revision any of the ask was written at, its thread included. */
	readonly revision: number;
}

interface EntryRow {
	readonly askId: string;
	readonly seq: number;
	readonly body: string;
	readonly deliveredAt: string | null;
	readonly voidedAt: string | null;
	readonly revision: number;
	/** The kind of ask the entry is on, as stored. */
	readonly askKind: string;
}

/** A column holding JSON, parsed. */
const parsedJson = (json: string): Result.Result<unknown, string> => {
	try {
		return Result.succeed(JSON.parse(json));
	} catch {
		return Result.fail("it is not JSON");
	}
};

/**
 * An ask whose thread this code can't read, as a deploy once left half-written, say: a defect for an
 * operation, which must see the whole thread, and for the relay an ask it can never send. Its message
 * is fixed text: why the thread can't be read could quote what's in it, and it crosses the store's
 * RPC as a defect.
 */
export class ThreadUnreadable extends Data.TaggedError("ThreadUnreadable")<{
	readonly askId: string;
	readonly message: string;
}> {
	static readonly [SafeMessage] = "An ask's thread can't be read.";
}

/** Which hook opened an ask, as stored, or why it can't be read. */
const hookOf = (stored: string | null): Result.Result<Hook | null, string> =>
	stored === null || stored === "plan" || stored === "permission"
		? Result.succeed(stored)
		: Result.fail(`it was opened by the hook "${stored}"`);

/** A column holding a message as JSON, decoded. */
const parsed = <A>(schema: Schema.Codec<A, unknown>, json: string): Result.Result<A, string> =>
	Result.flatMap(parsedJson(json), (value) => read(schema, value));

/** A stored ask, upgraded to this revision: its prompt parsed, and its thread when it is read with it. */
type Upgraded = Omit<AskRow, "prompt"> & {
	readonly prompt: unknown;
	readonly thread?: readonly unknown[];
};

/**
 * A stored ask as this code reads it, once upgraded, or why it can't: what a deploy once left
 * half-written, say. What `read` hands back holds nothing from a newer revision, so it is what this
 * code writes.
 */
const recordOf = (row: Upgraded): Result.Result<AskRecord, string> =>
	Result.gen(function* () {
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
			hook: yield* hookOf(row.hook),
			hookRequest:
				row.hookRequest === null
					? null
					: ((yield* parsed(Contract.PermissionRequest, row.hookRequest)) as PermissionRequest),
		};
		switch (row.kind) {
			case "question": {
				const prompt = yield* read(Contract.QuestionPrompt, row.prompt);
				return { ...head, kind: "question", prompt: prompt as QuestionPrompt } as const;
			}
			case "review": {
				const prompt = yield* read(Contract.ReviewPrompt, row.prompt);
				return { ...head, kind: "review", prompt: prompt as ReviewPrompt } as const;
			}
			case "action": {
				const prompt = yield* read(Contract.ActionPrompt, row.prompt);
				return { ...head, kind: "action", prompt: prompt as ActionPrompt } as const;
			}
			case "update": {
				const prompt = yield* read(Contract.UpdatePrompt, row.prompt);
				return { ...head, kind: "update", prompt: prompt as UpdatePrompt } as const;
			}
			default:
				return yield* Result.fail(`it is of the kind "${row.kind}"`);
		}
	});

/** A stored ask as this code reads it, or why it can't. One written at an older revision is upgraded first. */
const askOf = (written: AskRow): Result.Result<AskRecord, string> =>
	Result.flatMap(parsedJson(written.prompt), (prompt) =>
		recordOf(upgradeAsk({ ...written, prompt }, written.revision) as Upgraded),
	);

/**
 * A stored thread entry's body, parsed and upgraded from the revision it was written at, or why it
 * can't be: each entry is stamped once, with that revision.
 */
const bodyOf = (row: EntryRow): Result.Result<unknown, string> =>
	row.revision > REVISION
		? Result.fail(`it was written at revision ${row.revision}, after this code's`)
		: Result.map(parsedJson(row.body), (body) => upgradeEntry(body, row.revision));

/** A thread entry as this code reads it, from its upgraded body, or why it can't. */
const entryAt = (row: EntryRow, body: unknown): Result.Result<EntryRecord, string> =>
	Result.map(read(Contract.Entry, body), (entry) => ({
		askId: row.askId,
		seq: row.seq,
		entry: entry as Entry,
		deliveredAt: row.deliveredAt,
		voidedAt: row.voidedAt,
	}));

/** A stored thread entry as this code reads it, or why it can't. */
const entryOf = (row: EntryRow): Result.Result<EntryRecord, string> =>
	Result.flatMap(bodyOf(row), (body) => entryAt(row, body));

/**
 * A stored ask that is upgraded with its thread (`upgradesWithThread`), read whole, its entries in
 * order: the ask, and each entry as the upgrade reads it in the light of the ask and the entries
 * before it. Or why it can't be.
 */
const wholeOf = (
	written: AskRow,
	rows: readonly EntryRow[],
): Result.Result<{ readonly record: AskRecord; readonly thread: EntryRecord[] }, string> =>
	Result.gen(function* () {
		const bodies: unknown[] = [];
		for (const row of rows) bodies.push(yield* bodyOf(row));
		const prompt = yield* parsedJson(written.prompt);
		const ask = upgradeAsk({ ...written, prompt, thread: bodies }, written.revision) as Upgraded;
		const record = yield* recordOf(ask);
		const thread: EntryRecord[] = [];
		for (const [index, row] of rows.entries()) {
			thread.push(yield* entryAt(row, ask.thread?.[index]));
		}
		return { record, thread };
	});

/**
 * An ask's thread as this code reads it, from its entry rows in order, or why it can't be. One upgraded
 * with its thread is read whole, with `ask`, its own row.
 */
const threadOf = (
	rows: readonly EntryRow[],
	ask: AskRow | undefined,
): Result.Result<EntryRecord[], string> =>
	Result.gen(function* () {
		if (!upgradesWithThread(rows[0]?.askKind)) {
			const thread: EntryRecord[] = [];
			for (const row of rows) {
				thread.push(
					yield* Result.mapError(entryOf(row), (why) => `entry ${row.seq} can't, as ${why}`),
				);
			}
			return thread;
		}
		if (ask === undefined) return yield* Result.fail("its ask can't be found");
		return (yield* wholeOf(ask, rows)).thread;
	});

/** Rows by the ask each is on, in the order they came. */
const byAsk = (rows: readonly EntryRow[]): Map<string, EntryRow[]> => {
	const grouped = new Map<string, EntryRow[]>();
	for (const row of rows) {
		const thread = grouped.get(row.askId);
		if (thread === undefined) grouped.set(row.askId, [row]);
		else thread.push(row);
	}
	return grouped;
};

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

/** A page of asks, and where the next one starts, if one does. */
export interface RecordPage {
	readonly records: AskRecord[];
	readonly nextBefore: string | null;
}

/**
 * What a search of the asks looks for (`AskSearch` in the core's RPC), at most `limit` of them, and
 * only those that last changed before `before`, when given.
 */
export interface SearchRequest {
	readonly query?: string | undefined;
	readonly project?: string | undefined;
	readonly open?: boolean | undefined;
	readonly limit: number;
	readonly before?: string | undefined;
}

/** When an ask last changed: when it closed, for a closed ask. Asks without words are listed by it. */
const changedAt = (row: Pick<AskRow, "closedAt" | "updatedAt">): string =>
	row.closedAt ?? row.updatedAt;

/** How many asks the index is written for at once, when a space indexes every ask it holds. */
const INDEX_PAGE = 200;

/**
 * Persistence for asks and their threads. Storage failing is a defect, not an error to handle.
 *
 * Every ask and entry is stamped with the revision of the contract it was written at. An ask's is the
 * newest any of it was written at, its thread included, so code reading it knows from that alone
 * whether it can. One from a later revision than this code's, as after a rollback, is never read:
 * left out of every list and found by no lookup, so nothing here rewrites it. Everything read is
 * decoded, and a row that doesn't decode is passed over the same way, and logged, rather than
 * handed on. See docs/design/versioned-messages.md.
 *
 * Every read that answers with an ask reads it as someone: the call's `Reader`, in the store whose
 * person `StoreOwner` names. It keeps only the asks they may see (`visible`), so an operation that
 * reads an ask without saying who reads it does not compile.
 */
export class AskStore extends Context.Service<
	AskStore,
	{
		/** The ask with this id, if the reader may see it. */
		readonly find: (
			id: string,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * The asks with these ids that the reader may see, leaving out any this code can't read. The
		 * ids travel as one parameter, so as many may be named as a page holds.
		 */
		readonly findMany: (
			ids: readonly string[],
		) => Effect.Effect<AskRecord[], never, Reader | StoreOwner>;
		/**
		 * The newest ask with this key, waited on since `since`, that a retry may rejoin: one still
		 * open, or one closed holding a reply that never reached the agent. An update closed so only
		 * for a call that takes `readings`, as a task does: a call that waits for nothing from an
		 * update never takes its reading, and to it the same update sent once it's closed is news.
		 * Only one the reader may see.
		 */
		readonly findRetry: (
			key: string,
			since: string,
			readings?: boolean,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * Keeps a new ask under a new id, which it draws: `record` builds the ask around it. It answers
		 * the ask as kept.
		 */
		readonly insert: (record: (id: string) => AskRecord) => Effect.Effect<AskRecord>;
		readonly touchWaited: (id: string, at: string) => Effect.Effect<void>;
		/**
		 * Sets who the ask is shared with beyond its owner. It is no turn of the ask, so when it last
		 * changed (`updated_at`) stays as it was, as a person's marks leave it.
		 */
		readonly setAudience: (id: string, audience: Audience) => Effect.Effect<void>;
		/** Shows a task's agent following the ask until `until`; `null` shows it gone. */
		readonly followUntil: (id: string, until: string | null) => Effect.Effect<void>;
		/**
		 * Ends every following that ran out at or before `at`, and names their asks. One statement,
		 * so a poll that extends a following can't be undone by the alarm ending it.
		 */
		readonly endFollows: (at: string) => Effect.Effect<string[]>;
		/** When the soonest following still running runs out, if any is. */
		readonly nextFollowEnd: Effect.Effect<Option.Option<string>>;
		/**
		 * Every open ask a hook opened, with its key, which begins with whose turn it is of, which hook
		 * opened it, as stored, and when an agent last waited on it, the longest unwaited first.
		 */
		readonly openHooks: Effect.Effect<
			ReadonlyArray<{
				readonly id: string;
				readonly key: string;
				readonly hook: string;
				readonly lastWaitedAt: string | null;
			}>
		>;
		/**
		 * Voids, at `at`, the person's replies on the closed permission prompts of one agent's turn,
		 * `scope`, the head of their keys, that a call waited on since `since`, that a call could still
		 * be handed (`voided_at`): each that no call has taken, which was never delivered and now never
		 * will be, so no call rejoins its prompt for it (`findRetry`, `takeReply`); and each a named
		 * call took at or after `takenSince`, which that call's cancel could otherwise take back
		 * undelivered (`takeBack`). It reads the scope's asks by their keys, and writes a row only for a
		 * reply it voids. It answers how many it voided.
		 */
		readonly voidReplies: (
			scope: string,
			since: string,
			takenSince: string,
			at: string,
		) => Effect.Effect<number>;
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
		 * had: none can be taken back after. One already handed over for good is left as it is, and so
		 * is one a turn's end voided, which nothing delivered.
		 */
		readonly markAllDelivered: (askId: string, at: string) => Effect.Effect<void>;
		/**
		 * Voids, at `at`, every reply on the ask no call has taken, as a permission prompt's close at the
		 * end of its turn does: never delivered, and now never to be. Writes a row only for each it
		 * voids.
		 */
		readonly voidUntakenOn: (askId: string, at: string) => Effect.Effect<void>;
		/**
		 * Records that the caller cancelled the blocking call `call` names, and forgets the cancels
		 * recorded before `forgetBefore`.
		 */
		readonly cancelCall: (call: string, at: string, forgetBefore: string) => Effect.Effect<void>;
		/** Whether the caller cancelled the blocking call `call` names. */
		readonly callCancelled: (call: string) => Effect.Effect<boolean>;
		/**
		 * Marks every entry handed to the blocking call `call` names at or after `since` as not handed
		 * to the agent, but for one a turn's end voided, which stays as it was: it reaches nothing.
		 */
		readonly takeBack: (call: string, since: string) => Effect.Effect<void>;
		/**
		 * Up to `limit` asks of a list, newest first: the open ones by when they were created, the
		 * closed ones by when they closed. Starts before the position `before` names, or at the newest
		 * when null. It reads one row past the page, which says whether the list carries on. The closed
		 * list leaves out those the person `unarchivedBy` names archived, when it names one, and both
		 * leave out those the reader may not see. A page that leaves out so many it runs out of rows
		 * to examine (`SCAN_PAGES`) comes back short, with more to come from `stoppedAt`, the last row
		 * it examined.
		 */
		readonly page: (
			list: List,
			before: Position | null,
			limit: number,
			unarchivedBy?: string,
		) => Effect.Effect<Paged<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * Asks found by a search: by words, those matching any of them, the best matches first, ranked
		 * by bm25 with a tie broken newest first, in one page; without words, the newest first, by when
		 * each last changed, with where the next page starts. Words are never read as FTS5 syntax
		 * (`ftsQuery`). It leaves out the asks the reader may not see, and reads no more to make up for
		 * them.
		 */
		readonly search: (
			request: SearchRequest,
		) => Effect.Effect<RecordPage, never, Reader | StoreOwner>;
		/**
		 * Writes the ask's row of the search index, keyed by the ask's rowid, from what it shows and
		 * every turn of its thread, as this code reads them, replacing the row it had. The index is
		 * contentless, so the row keeps no text, only what finds it. It answers no one, so it reads
		 * the ask's row itself, whoever may see it.
		 */
		readonly index: (id: string) => Effect.Effect<void>;
		/**
		 * Writes the index's row of every ask this code can read, a page at a time: what a space kept
		 * before search, indexed. Running it again writes the same rows.
		 */
		readonly indexEvery: Effect.Effect<void>;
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
			// Rows from a later revision are left out by every query, never read.
			const columns = sql.literal(`
				id, kind, key, status, prompt, version, blocking, project, client,
				raised_by AS raisedBy, audience, created_at AS createdAt, updated_at AS updatedAt,
				closed_at AS closedAt, last_waited_at AS lastWaitedAt, followed_until AS followedUntil,
				hook, hook_request AS hookRequest, revision
			`);
			// Each entry comes with the kind of ask it is on, which says whether it reads on its own.
			const entryColumns = sql.literal(`
				entries.ask_id AS askId, entries.seq, entries.body, entries.delivered_at AS deliveredAt,
				entries.voided_at AS voidedAt, entries.revision, asks.kind AS askKind
			`);
			const entryRows = sql.literal("entries JOIN asks ON asks.id = entries.ask_id");
			/**
			 * The rows of the asks named. The ids travel as one JSON parameter: SQLite in a Durable
			 * Object binds at most 100.
			 */
			const askRows = (ids: readonly string[]) =>
				ids.length === 0
					? Effect.succeed<ReadonlyArray<AskRow>>([])
					: sql<AskRow>`
							SELECT ${columns} FROM asks WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
						`.pipe(Effect.orDie);
			/** The entries on the asks named, in order. */
			const entriesOn = (ids: readonly string[]) =>
				ids.length === 0
					? Effect.succeed<ReadonlyArray<EntryRow>>([])
					: sql<EntryRow>`
							SELECT ${entryColumns} FROM ${entryRows}
							WHERE entries.ask_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
							ORDER BY entries.ask_id, entries.seq
						`.pipe(Effect.orDie);
			/**
			 * The asks among `rows` this code can read. One upgraded with its thread is read with it, and
			 * left out when its thread can't be read.
			 */
			const readable = Effect.fnUntraced(function* (rows: ReadonlyArray<AskRow>) {
				const withThreads = rows.filter((row) => upgradesWithThread(row.kind));
				const threads = byAsk(yield* entriesOn(withThreads.map((row) => row.id)));
				const records: AskRecord[] = [];
				for (const row of rows) {
					const record = upgradesWithThread(row.kind)
						? Result.map(wholeOf(row, threads.get(row.id) ?? []), (whole) => whole.record)
						: askOf(row);
					// Why it can't be read could quote what it holds, so its line names it alone.
					if (Result.isSuccess(record)) records.push(record.success);
					else
						yield* Effect.logError("An ask can't be read, so it's left out").pipe(
							Effect.annotateLogs({ event: EVENTS.askUnreadable, "loopback.ask.id": row.id }),
						);
				}
				return records;
			});
			const asks = (statement: Effect.Effect<ReadonlyArray<AskRow>, unknown>) =>
				statement.pipe(Effect.orDie, Effect.flatMap(readable));
			const first = <A, R>(effect: Effect.Effect<A[], never, R>) =>
				Effect.map(effect, (rows) => Option.fromNullishOr(rows[0]));
			/** The records the reader may see, in the order given: the one check every read makes. */
			const seen = (records: readonly AskRecord[]) =>
				Effect.filter(records, (record) => visible(record));
			/** The first of the records read, if the reader may see it. */
			const firstSeen = (records: Effect.Effect<AskRecord[]>) =>
				Effect.flatMap(records, (found) => first(seen(found.slice(0, 1))));
			/** The ask with this id as stored, whoever reads it. */
			const askById = (id: string) =>
				asks(sql<AskRow>`SELECT ${columns} FROM asks WHERE id = ${id} AND revision <= ${REVISION}`);

			// An operation must see its whole thread, so one it can't read is a defect.
			const thread = Effect.fnUntraced(function* (id: string) {
				const rows = yield* sql<EntryRow>`
					SELECT ${entryColumns} FROM ${entryRows}
					WHERE entries.ask_id = ${id} ORDER BY entries.seq
				`.pipe(Effect.orDie);
				const [ask] = upgradesWithThread(rows[0]?.askKind) ? yield* askRows([id]) : [];
				const entries = threadOf(rows, ask);
				if (Result.isSuccess(entries)) return entries.success;
				return yield* Effect.die(
					new ThreadUnreadable({ askId: id, message: ThreadUnreadable[SafeMessage] }),
				);
			});

			const threads = Effect.fnUntraced(function* (ids: readonly string[]) {
				const rows = byAsk(yield* entriesOn(ids));
				const whole = [...rows].flatMap(([id, entries]) =>
					upgradesWithThread(entries[0]?.askKind) ? [id] : [],
				);
				const asksRead = new Map((yield* askRows(whole)).map((row) => [row.id, row]));
				const byId = new Map<string, EntryRecord[]>();
				for (const id of ids) {
					const each = threadOf(rows.get(id) ?? [], asksRead.get(id));
					if (Result.isSuccess(each)) byId.set(id, each.success);
					else
						yield* Effect.logError("An ask's thread can't be read, so the ask is left out").pipe(
							Effect.annotateLogs({ event: EVENTS.threadUnreadable, "loopback.ask.id": id }),
						);
				}
				return byId;
			});

			/**
			 * Writes the ask's row of the index from what it shows and its thread. `INSERT OR REPLACE`,
			 * which a contentless-delete table takes, replaces the row it had: a plain `INSERT` of a rowid
			 * it holds would keep both rows' words.
			 */
			const writeIndex = (record: AskRecord, entries: readonly EntryRecord[]) =>
				sql`
					INSERT OR REPLACE INTO ask_text (rowid, text)
					SELECT rowid, ${indexedText(toAsk(record, entries, false, undefined))} FROM asks WHERE id = ${record.id}
				`.pipe(Effect.asVoid, Effect.orDie);

			/** Where a search narrows its asks to a project, when it names one. */
			const inProject = (project: string | undefined) =>
				project === undefined ? sql.literal("1") : sql`asks.project = ${project}`;

			/**
			 * The records among `rows` this code can read and the reader may see, open or closed as the
			 * search asked.
			 */
			const matching = (rows: ReadonlyArray<AskRow>, open: boolean | undefined) =>
				Effect.flatMap(readable(rows), (records) =>
					seen(
						open === undefined
							? records
							: records.filter((record) => (record.status !== "closed") === open),
					),
				);

			return AskStore.of({
				find: (id) => firstSeen(askById(id)),

				findMany: (ids) =>
					ids.length === 0
						? Effect.succeed([])
						: Effect.flatMap(
								asks(sql<AskRow>`
									SELECT ${columns} FROM asks
									WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
										AND revision <= ${REVISION}
								`),
								seen,
							),

				findRetry: (key, since, readings = false) =>
					firstSeen(
						asks(sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE key = ${key}
								AND revision <= ${REVISION}
								AND last_waited_at >= ${since}
								AND (
									status != 'closed'
									OR (
										(kind != 'update' OR ${readings ? 1 : 0} = 1)
										AND EXISTS (
											SELECT 1 FROM entries
											WHERE entries.ask_id = asks.id
												AND entries.author = 'human'
												AND entries.delivered_at IS NULL
												AND entries.voided_at IS NULL
										)
									)
								)
							ORDER BY created_at DESC
							LIMIT 1
						`),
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
									created_at: drawn.createdAt,
									updated_at: drawn.updatedAt,
									closed_at: drawn.closedAt,
									last_waited_at: drawn.lastWaitedAt,
									followed_until: drawn.followedUntil,
									hook: drawn.hook,
									hook_request:
										drawn.hookRequest === null ? null : JSON.stringify(drawn.hookRequest),
									revision: REVISION,
									state: drawn.status === "closed" ? 1 : 0,
									sort_at: Date.parse(
										drawn.status === "closed"
											? (drawn.closedAt ?? drawn.updatedAt)
											: drawn.createdAt,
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

				setAudience: (id, audience) =>
					sql`
						UPDATE asks
						SET audience = ${JSON.stringify(audience)}, revision = MAX(revision, ${REVISION})
						WHERE id = ${id}
					`.pipe(Effect.asVoid, Effect.orDie),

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

				// Read from `asks_open_hooks`, which holds the open hooks' asks alone, so it costs what they do.
				openHooks: sql<{
					readonly id: string;
					readonly key: string;
					readonly hook: string;
					readonly lastWaitedAt: string | null;
				}>`
					SELECT id, key, hook, last_waited_at AS lastWaitedAt FROM asks
					WHERE hook IS NOT NULL AND status != 'closed'
					ORDER BY last_waited_at
				`.pipe(Effect.orDie),

				// The scope's asks are read by their keys (`asks_by_key`), every key in it beginning with the
				// scope and a dot, and those are filtered as `findRetry` filters what it may rejoin. The
				// hook and the status are kept from choosing an index of their own (`+`), which would read
				// every closed ask the store keeps.
				voidReplies: (scope, since, takenSince, at) =>
					sql<{ readonly askId: string }>`
						UPDATE entries SET voided_at = ${at}
						WHERE author = 'human' AND voided_at IS NULL
							AND (
								delivered_at IS NULL
								OR (delivered_to IS NOT NULL AND delivered_at >= ${takenSince})
							)
							AND ask_id IN (
								SELECT id FROM asks
								WHERE key > ${`${scope}.`} AND key < ${`${scope}/`}
									AND +hook = 'permission' AND +status = 'closed'
									AND last_waited_at >= ${since}
									AND revision <= ${REVISION}
							)
						RETURNING ask_id AS askId
					`.pipe(
						Effect.map((rows) => rows.length),
						Effect.orDie,
					),

				thread,

				threads,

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
							moved.push({ askId, seq, entry, deliveredAt: null, voidedAt: null });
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

				markDelivered: (askId, seq, at, to) =>
					sql`
						UPDATE entries SET delivered_at = ${at}, delivered_to = ${to}
						WHERE ask_id = ${askId} AND seq = ${seq} AND delivered_at IS NULL
					`.pipe(Effect.asVoid, Effect.orDie),

				markAllDelivered: (askId, at) =>
					sql`
						UPDATE entries SET delivered_at = COALESCE(delivered_at, ${at}), delivered_to = NULL
						WHERE ask_id = ${askId} AND author = 'human' AND voided_at IS NULL
							AND NOT (delivered_at IS NOT NULL AND delivered_to IS NULL)
					`.pipe(Effect.asVoid, Effect.orDie),

				voidUntakenOn: (askId, at) =>
					sql`
						UPDATE entries SET voided_at = ${at}
						WHERE ask_id = ${askId} AND author = 'human'
							AND delivered_at IS NULL AND voided_at IS NULL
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
						WHERE delivered_to = ${call} AND delivered_at >= ${since} AND voided_at IS NULL
					`.pipe(Effect.asVoid, Effect.orDie),

				// A page reads a page's rows and one more, newest first, and keeps those it may show: not an
				// ask that can't be read, nor one the reader may not see, nor one whose upgrade reads it
				// closed, from the open list, nor one the reader archived, from the closed list. It reads on
				// past those until it has a page and one more, the one that says the list carries on, but
				// examines no more than `SCAN_PAGES` pages' rows: past them it stops short, with more to
				// come, at the last row it examined. So what a page reads never grows with what it leaves
				// out, however much the reader archived or may not see.
				page: (list, before, limit, unarchivedBy) => {
					const state = list === "open" ? 0 : 1;
					const archived =
						list === "open" || unarchivedBy === undefined
							? sql.literal("0")
							: sql`EXISTS (
									SELECT 1 FROM marks
									WHERE marks.person = ${unarchivedBy}
										AND marks.ask_id = asks.id
										AND marks.archived_at IS NOT NULL
								)`;
					const size = limit + 1;
					const scan = (
						from: Position,
						kept: readonly AskRecord[],
						examined: number,
					): Effect.Effect<Paged<AskRecord>, never, Reader | StoreOwner> =>
						sql<AskRow & { readonly sortAt: number; readonly archived: number }>`
							SELECT ${columns}, sort_at AS sortAt, ${archived} AS archived FROM asks
							WHERE state = ${state} AND (sort_at, id) < (${from.at}, ${from.id})
								AND revision <= ${REVISION}
							ORDER BY sort_at DESC, id DESC LIMIT ${size}
						`.pipe(
							Effect.orDie,
							Effect.flatMap(
								Effect.fnUntraced(function* (rows) {
									const shown = yield* seen(
										yield* readable(rows.filter((row) => row.archived === 0)),
									);
									const records = new Map(shown.map((record) => [record.id, record]));
									const items = [...kept];
									for (const row of rows) {
										const record = records.get(row.id);
										if (record === undefined) continue;
										if (list === "open" && record.status === "closed") continue;
										if (items.length === limit) return { items, more: true };
										items.push(record);
									}
									const last = rows.at(-1);
									if (rows.length < size || last === undefined) return { items, more: false };
									const stop = { at: last.sortAt, id: last.id };
									if (examined + rows.length >= SCAN_PAGES * size) {
										return { items, more: true, stoppedAt: stop };
									}
									return yield* scan(stop, items, examined + rows.length);
								}),
							),
						);
					return scan(before ?? { at: Number.MAX_SAFE_INTEGER, id: "" }, [], 0);
				},

				search: Effect.fnUntraced(function* ({ query, project, open, limit, before }) {
					const words = ftsQuery(query ?? "");
					if (words !== "") {
						const status =
							open === undefined
								? sql.literal("1")
								: sql.literal(open ? "asks.status != 'closed'" : "asks.status = 'closed'");
						const earlier =
							before === undefined
								? sql.literal("1")
								: sql`COALESCE(asks.closed_at, asks.updated_at) < ${before}`;
						const rows = yield* sql<AskRow>`
							SELECT ${columns} FROM ask_text JOIN asks ON asks.rowid = ask_text.rowid
							WHERE ask_text MATCH ${words} AND asks.revision <= ${REVISION}
								AND ${inProject(project)} AND ${status} AND ${earlier}
							ORDER BY bm25(ask_text), COALESCE(asks.closed_at, asks.updated_at) DESC
							LIMIT ${limit}
						`.pipe(Effect.orDie);
						return { records: yield* matching(rows, open), nextBefore: null };
					}
					// Without words, newest first, by when each last changed, one row past the page.
					// Read down `asks_by_changed`, a page costs about a page of rows, whatever the
					// space holds. Only open asks are read from the inbox's index (`state` 0) instead:
					// they are few, and an old one may sit below any number of newer closed asks. The
					// `+` keeps the planner off any index on `status` for closed asks, which it would
					// sort every one of.
					const wanted =
						open === undefined
							? sql.literal("1")
							: sql.literal(open ? "state = 0" : "+status = 'closed'");
					const rows = yield* sql<AskRow>`
						SELECT ${columns} FROM asks
						WHERE revision <= ${REVISION} AND ${inProject(project)} AND ${wanted}
							AND ${before === undefined ? sql.literal("1") : sql`COALESCE(closed_at, updated_at) < ${before}`}
						ORDER BY COALESCE(closed_at, updated_at) DESC LIMIT ${limit + 1}
					`.pipe(Effect.orDie);
					const page = rows.slice(0, limit);
					const last = page.at(-1);
					return {
						records: yield* matching(page, open),
						// Counted before any is left out, as a closed page's is.
						nextBefore: rows.length > limit && last !== undefined ? changedAt(last) : null,
					};
				}),

				index: Effect.fnUntraced(function* (id) {
					const record = yield* first(askById(id));
					if (Option.isNone(record)) return;
					yield* writeIndex(record.value, yield* thread(id));
				}),

				indexEvery: Effect.gen(function* () {
					let after = 0;
					for (;;) {
						const rows = yield* sql<AskRow & { readonly position: number }>`
							SELECT rowid AS position, ${columns} FROM asks
							WHERE rowid > ${after} AND revision <= ${REVISION}
							ORDER BY rowid LIMIT ${INDEX_PAGE}
						`.pipe(Effect.orDie);
						const last = rows.at(-1);
						if (last === undefined) return;
						after = last.position;
						const records = yield* readable(rows);
						const ofEach = yield* threads(records.map((record) => record.id));
						for (const record of records) {
							const entries = ofEach.get(record.id);
							if (entries !== undefined) yield* writeIndex(record, entries);
						}
					}
				}),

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

				// A transaction that fails takes back any alarm a change set in it (`Host.arm`), so the
				// store's host forgets the time it last set.
				transaction: (effect) =>
					sql.withTransaction(effect).pipe(
						Effect.catchTag("SqlError", Effect.die),
						Effect.onError(() =>
							Effect.flatMap(Effect.serviceOption(Host), (host) =>
								Option.isSome(host) ? host.value.rolledBack : Effect.void,
							),
						),
					),
			});
		}),
	);
}

/** A row of marks: one person's on one ask. */
interface MarkRow extends Marks {
	readonly person: string;
	readonly askId: string;
}

/**
 * Persistence for each person's own marks on asks: until when they snoozed one, and when they archived
 * one. A person is named by their actor's id. A row left with neither mark is deleted. Each write
 * answers whether it changed anything.
 */
export class MarkStore extends Context.Service<
	MarkStore,
	{
		/** The person's marks on each of the asks named that has any, by ask. */
		readonly of: (person: string, askIds: readonly string[]) => Effect.Effect<Map<string, Marks>>;
		/** Every person's marks on the ask, by person. */
		readonly on: (askId: string) => Effect.Effect<Map<string, Marks>>;
		/** Snoozes the ask for the person until `until`, moving the time of a snooze already set. */
		readonly snooze: (person: string, askId: string, until: string) => Effect.Effect<boolean>;
		readonly wake: (person: string, askId: string) => Effect.Effect<boolean>;
		/** Archives the ask for the person at `at`, unless they already have: then the first time stays. */
		readonly archive: (person: string, askId: string, at: string) => Effect.Effect<boolean>;
		readonly unarchive: (person: string, askId: string) => Effect.Effect<boolean>;
		/** Forgets every mark the person made: they are being removed from the workspace. */
		readonly forget: (person: string) => Effect.Effect<void>;
	}
>()("loopback/MarkStore") {
	static readonly layer = Layer.effect(
		MarkStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const columns = sql.literal(`
				person, ask_id AS askId, snoozed_until AS snoozedUntil, archived_at AS archivedAt
			`);
			const marksOf = (row: MarkRow): Marks => ({
				snoozedUntil: row.snoozedUntil,
				archivedAt: row.archivedAt,
			});
			const changed = (statement: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
				statement.pipe(
					Effect.map((rows) => rows.length > 0),
					Effect.orDie,
				);
			/** Forgets the person's row on the ask once it holds neither mark. */
			const tidy = (person: string, askId: string) =>
				sql`
					DELETE FROM marks
					WHERE person = ${person} AND ask_id = ${askId}
						AND snoozed_until IS NULL AND archived_at IS NULL
				`.pipe(Effect.asVoid, Effect.orDie);
			return MarkStore.of({
				// The ids travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				of: (person, askIds) =>
					askIds.length === 0
						? Effect.succeed(new Map())
						: sql<MarkRow>`
								SELECT ${columns} FROM marks
								WHERE person = ${person}
									AND ask_id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
							`.pipe(
								Effect.map((rows) => new Map(rows.map((row) => [row.askId, marksOf(row)]))),
								Effect.orDie,
							),
				on: (askId) =>
					sql<MarkRow>`SELECT ${columns} FROM marks WHERE ask_id = ${askId}`.pipe(
						Effect.map((rows) => new Map(rows.map((row) => [row.person, marksOf(row)]))),
						Effect.orDie,
					),
				snooze: (person, askId, until) =>
					changed(sql`
						INSERT INTO marks (person, ask_id, snoozed_until) VALUES (${person}, ${askId}, ${until})
						ON CONFLICT (person, ask_id) DO UPDATE SET snoozed_until = excluded.snoozed_until
						WHERE snoozed_until IS NOT excluded.snoozed_until
						RETURNING 1
					`),
				wake: (person, askId) =>
					changed(sql`
						UPDATE marks SET snoozed_until = NULL
						WHERE person = ${person} AND ask_id = ${askId} AND snoozed_until IS NOT NULL
						RETURNING 1
					`).pipe(Effect.tap(() => tidy(person, askId))),
				archive: (person, askId, at) =>
					changed(sql`
						INSERT INTO marks (person, ask_id, archived_at) VALUES (${person}, ${askId}, ${at})
						ON CONFLICT (person, ask_id) DO UPDATE SET archived_at = excluded.archived_at
						WHERE archived_at IS NULL
						RETURNING 1
					`),
				unarchive: (person, askId) =>
					changed(sql`
						UPDATE marks SET archived_at = NULL
						WHERE person = ${person} AND ask_id = ${askId} AND archived_at IS NOT NULL
						RETURNING 1
					`).pipe(Effect.tap(() => tidy(person, askId))),
				forget: (person) =>
					sql`DELETE FROM marks WHERE person = ${person}`.pipe(Effect.asVoid, Effect.orDie),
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
		/** Voids every ticket issued to `actorId` and not yet spent. */
		readonly forget: (actorId: string) => Effect.Effect<void>;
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
				forget: (actorId) =>
					sql`DELETE FROM event_tickets WHERE actor_id = ${actorId}`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),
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

/**
 * Persistence for upload tickets and the uploads they produce, and for which asks show each upload,
 * which says who may read its file.
 */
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
		/**
		 * Records that the ask shows each of the uploads named: in what it opened with, or in a version
		 * a move made of it. Kept once each, and never forgotten, as its thread keeps every version it
		 * showed. Writes nothing for none.
		 */
		readonly show: (uploadIds: readonly string[], askId: string) => Effect.Effect<void>;
		/** Every ask that shows the upload. */
		readonly asksShowing: (uploadId: string) => Effect.Effect<readonly string[]>;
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
				// The ids travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				show: (uploadIds, askId) =>
					uploadIds.length === 0
						? Effect.void
						: sql`
								INSERT OR IGNORE INTO ask_uploads (upload_id, ask_id)
								SELECT value, ${askId} FROM json_each(${JSON.stringify(uploadIds)})
							`.pipe(Effect.asVoid, Effect.orDie),
				asksShowing: (uploadId) =>
					sql<{ readonly askId: string }>`
						SELECT ask_id AS askId FROM ask_uploads WHERE upload_id = ${uploadId}
					`.pipe(
						Effect.map((rows) => rows.map((row) => row.askId)),
						Effect.orDie,
					),
			});
		}),
	);
}
