import type { AskChange } from "@loopbacktools/contract/schema";
import { Context, Effect, Layer, Option, Predicate } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import type { StoreName } from "./names.ts";
import { stored } from "./storage.ts";

/**
 * Persistence for whose store a store is, recorded on its first call by name, in one row, so every
 * later wake knows without being told: the workspace and the person, for a person's store; the
 * workspace alone, for the workspace's store, which is no one's, kept with an empty person. Storage
 * failing is a defect.
 */
export class IdentityStore extends Context.Service<
	IdentityStore,
	{
		readonly read: Effect.Effect<Option.Option<StoreName>>;
		/**
		 * Records the store's name, unless one is recorded already, and notes with a person's the number
		 * of their last removal as their store registered (`Registered.removal`), unless it noted one.
		 * One statement writes both, so no store that registers knows its name without the number.
		 */
		readonly record: (name: StoreName, removal?: number) => Effect.Effect<void>;
		/** Whether the store noted a removal's number: one that registered on code before it hasn't. */
		readonly noted: Effect.Effect<boolean>;
		/**
		 * Whether the store goes with its person's removal numbered `removal`: it noted a lower number,
		 * or none, or knows no name. One that noted that number or a higher is that of someone who is
		 * back, and a run of the removal still going has no more to do with it. With no number, as when
		 * the whole workspace is erased, any goes.
		 */
		readonly goesWith: (removal?: number) => Effect.Effect<boolean>;
	}
>()("loopback/IdentityStore") {
	static readonly layer = Layer.effect(
		IdentityStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return IdentityStore.of({
				read: sql<{ readonly space: string; readonly person: string }>`
					SELECT space, person FROM identity LIMIT 1
				`.pipe(
					Effect.map((rows) =>
						Option.map(Option.fromNullishOr(rows[0]), ({ space, person }): StoreName =>
							person === "" ? { space } : { space, person },
						),
					),
					stored,
				),
				record: ({ space, person }, removal) =>
					Effect.gen(function* () {
						yield* sql`
							INSERT INTO identity (space, person, removal)
							SELECT ${space}, ${person ?? ""}, ${removal ?? null}
							WHERE NOT EXISTS (SELECT 1 FROM identity)
						`;

						// One that registered on code before the number has its name already.
						if (removal !== undefined) {
							yield* sql`UPDATE identity SET removal = ${removal} WHERE removal IS NULL`;
						}
					}).pipe(stored),
				noted: sql`SELECT 1 FROM identity WHERE removal IS NOT NULL LIMIT 1`.pipe(
					Effect.map((rows) => rows.length > 0),
					stored,
				),
				goesWith: (removal) =>
					removal === undefined
						? Effect.succeed(true)
						: sql`SELECT 1 FROM identity WHERE removal >= ${removal} LIMIT 1`.pipe(
								Effect.map((rows) => rows.length === 0),
								stored,
							),
			});
		}),
	);
}

/** The principals a relay row says its ask was dropped from, or undefined when they don't read. */
const droppedOf = (column: string): ReadonlyArray<string> | undefined => {
	try {
		const parsed: unknown = JSON.parse(column);

		return Array.isArray(parsed) && parsed.every((each) => Predicate.isString(each))
			? parsed
			: undefined;
	} catch {
		return undefined;
	}
};

/**
 * One ask a person's store holds for its relay to send: at which version, whom it dropped, and
 * whether a change since the last send may move anyone's Your turn.
 */
export interface RelayRow {
	readonly askId: string;
	readonly version: number;
	readonly dropped: ReadonlyArray<string>;
	readonly turns: boolean;
}

/**
 * Persistence for a store's relay to its workspace's store: one row for each ask whose change the
 * people it is shared with must hear of, kept until the relay has sent it. Every store has one;
 * only a person's store writes to it (`relayChange`). Storage failing is a defect.
 */
export class RelayStore extends Context.Service<
	RelayStore,
	{
		/**
		 * Queues the ask: one row for it, whatever it held, its version raised so a send of an older
		 * one leaves it, and `dropped`, the principals it no longer reaches, merged into those it held,
		 * of which none, if what it held doesn't read; and whether its changes may move anyone's Your
		 * turn (`turns`), which one change that may makes so until it is sent.
		 */
		readonly enqueue: (
			askId: string,
			dropped: ReadonlyArray<string>,
			turns: boolean,
		) => Effect.Effect<void>;
		/**
		 * Up to `limit` of the asks queued, in order of their ids. One whose dropped principals don't
		 * read is logged and read as dropping none: its pointers for those it no longer reaches stay,
		 * which its owner's store, the truth for every read, keeps from showing it, where an unreadable
		 * row would stop the queue for good.
		 */
		readonly next: (limit: number) => Effect.Effect<ReadonlyArray<RelayRow>>;
		/** Forgets the ask's row, if it is still at the version sent: one queued since stays. */
		readonly done: (askId: string, version: number) => Effect.Effect<void>;
		/** Whether any ask is queued. */
		readonly waiting: Effect.Effect<boolean>;
		/**
		 * The number of the relay's next read of the queued asks, which every head it sends carries
		 * (`RelayedAsk.head.version`): one above the last given out, which is kept, so a restart, or a
		 * rollback and a roll forward, carries on above it. A row's own version can't be it: it begins
		 * again at 1 once the row is forgotten. It is written before any call goes out, and the call
		 * leaves only once the write is stored, so no number is given out twice.
		 */
		readonly readNumber: Effect.Effect<number>;
	}
>()("loopback/RelayStore") {
	static readonly layer = Layer.effect(
		RelayStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return RelayStore.of({
				// The principals travel as one JSON parameter, and are merged as a set, in order.
				enqueue: (askId, dropped, turns) =>
					sql`
						INSERT INTO relay (ask_id, version, dropped, turns)
						VALUES (${askId}, 1, ${JSON.stringify([...new Set(dropped)].toSorted())}, ${turns ? 1 : 0})
						ON CONFLICT (ask_id) DO UPDATE SET
							version = relay.version + 1,
							turns = max(relay.turns, excluded.turns),
							dropped = (
								SELECT json_group_array(value) FROM (
									SELECT value FROM json_each(
										CASE WHEN json_valid(relay.dropped) THEN relay.dropped ELSE '[]' END
									)
									UNION SELECT value FROM json_each(excluded.dropped)
									ORDER BY value
								)
							)
					`.pipe(Effect.asVoid, stored),
				next: (limit) =>
					sql<{
						readonly askId: string;
						readonly version: number;
						readonly dropped: string;
						readonly turns: number;
					}>`
						SELECT ask_id AS askId, version, dropped, turns FROM relay ORDER BY ask_id LIMIT ${limit}
					`.pipe(
						stored,
						Effect.flatMap((rows) =>
							Effect.forEach(rows, (row) => {
								const dropped = droppedOf(row.dropped);

								const read: RelayRow = {
									askId: row.askId,
									version: row.version,
									dropped: dropped ?? [],
									turns: row.turns !== 0,
								};

								return dropped === undefined
									? Effect.as(
											Effect.logError(
												"The principals an ask was dropped from can't be read, so its relay drops none",
											).pipe(
												Effect.annotateLogs({
													event: EVENTS.relayPrincipalsUnreadable,
													"loopback.ask.id": row.askId,
												}),
											),
											read,
										)
									: Effect.succeed(read);
							}),
						),
					),
				done: (askId, version) =>
					sql`DELETE FROM relay WHERE ask_id = ${askId} AND version = ${version}`.pipe(
						Effect.asVoid,
						stored,
					),
				waiting: sql`SELECT 1 FROM relay LIMIT 1`.pipe(
					Effect.map((rows) => rows.length > 0),
					stored,
				),
				readNumber: sql<{ readonly last: number }>`
					INSERT INTO relay_reads (id, last) VALUES (1, 1)
					ON CONFLICT (id) DO UPDATE SET last = relay_reads.last + 1
					RETURNING last
				`.pipe(
					stored,
					Effect.flatMap(([read]) =>
						read === undefined
							? Effect.die(new Error("The relay's read number was written, but none came back."))
							: Effect.succeed(read.last),
					),
				),
			});
		}),
	);
}

/** One change a store's outbox holds for its host's ask-events port, by its place in the outbox. */
export interface OutboxRow {
	readonly seq: number;
	readonly change: AskChange;
}

/** A change as it is written down: the outbox numbers it (`seq`) as it keeps it. */
export type UnnumberedChange = AskChange extends infer Change
	? Change extends unknown
		? Omit<Change, "seq">
		: never
	: never;

/**
 * Persistence for a person's store's outbox to its host's ask-events port: one row for each change
 * to an ask, numbered in the order the changes were made (`seq`, which each change carries once it
 * is read), written in the change's own transaction and kept until the port has taken it. The last
 * change taken stays as the outbox's first row, holding the highest number used, so SQLite, which
 * numbers a row one past the highest, never numbers two changes alike; before any was taken, the
 * row the outbox's migration writes holds that place. Every store has one; only a person's store
 * whose host gives the port writes to it (`recordChanges`). Storage failing is a defect.
 */
export class OutboxStore extends Context.Service<
	OutboxStore,
	{
		/** Writes the changes down, in order, after any the outbox holds, each numbered one more. */
		readonly append: (changes: ReadonlyArray<UnnumberedChange>) => Effect.Effect<void>;
		/**
		 * The oldest changes waiting, in order, each carrying its number: up to `limit` of them, as many
		 * as begin within `bytes` of JSON, the first always. What one batch can take is among them, and
		 * little more is read.
		 */
		readonly next: (limit: number, bytes: number) => Effect.Effect<ReadonlyArray<OutboxRow>>;
		/**
		 * The port has taken every change up to and including `throughSeq`: forgets each of them but
		 * that last, which stays as the outbox's first row, with the one that held that place before.
		 */
		readonly done: (throughSeq: number) => Effect.Effect<void>;
		/** Whether any change is waiting to be handed over. */
		readonly waiting: Effect.Effect<boolean>;
	}
>()("loopback/OutboxStore") {
	static readonly layer = Layer.effect(
		OutboxStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return OutboxStore.of({
				append: (changes) =>
					Effect.forEach(
						changes,
						(change) => sql`INSERT INTO outbox (change) VALUES (${JSON.stringify(change)})`,
						{ discard: true },
					).pipe(stored),
				// The sizes first, which reads no change, then only the changes that begin within the
				// bytes: a change can be half a mebibyte, so a hundred of them are never read at once.
				// The first row is the last change taken, or the migration's, and never waits.
				next: (limit, bytes) =>
					Effect.gen(function* () {
						const sizes = yield* sql<{ readonly seq: number; readonly size: number }>`
							SELECT seq, octet_length(change) AS size FROM outbox
							WHERE seq > (SELECT MIN(seq) FROM outbox) ORDER BY seq LIMIT ${limit}
						`;

						let through: number | undefined;
						let read = 0;

						for (const { seq, size } of sizes) {
							if (through !== undefined && read >= bytes) {
								break;
							}

							through = seq;
							read += size;
						}

						const from = sizes[0]?.seq;

						if (through === undefined || from === undefined) {
							return [];
						}

						const rows = yield* sql<{ readonly seq: number; readonly change: string }>`
							SELECT seq, change FROM outbox WHERE seq >= ${from} AND seq <= ${through} ORDER BY seq
						`;

						return rows.map((row): OutboxRow => ({
							seq: row.seq,
							change: {
								// SAFETY: a row's change is one this store wrote, as JSON, an unnumbered change
								// numbered here by its row.
								// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stored change is handed on as this store wrote it: decoding it would refuse, in words of its own, or read as unknown, one the outbox hands on today
								...(JSON.parse(row.change) as UnnumberedChange),
								seq: row.seq,
							},
						}));
					}).pipe(stored),
				done: (throughSeq) =>
					sql`DELETE FROM outbox WHERE seq < ${throughSeq}`.pipe(Effect.asVoid, stored),
				waiting: sql`SELECT 1 FROM outbox WHERE seq > (SELECT MIN(seq) FROM outbox) LIMIT 1`.pipe(
					Effect.map((rows) => rows.length > 0),
					stored,
				),
			});
		}),
	);
}
