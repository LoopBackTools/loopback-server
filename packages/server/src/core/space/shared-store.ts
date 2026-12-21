import { askKey } from "@loopbacktools/contract";
import type { AskRef, List, Position } from "@loopbacktools/contract";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql";
import type { Marks } from "../domain/ask.ts";
import { SCAN_PAGES } from "../domain/pages.ts";
import type { Paged } from "../domain/pages.ts";
import { stored } from "./storage.ts";

/**
 * What the workspace's store keeps of the asks its people share, which live in the sharers' stores:
 * a pointer for each principal an ask is shared with, and each sharee's own snooze and archive of
 * it. Only the workspace's store keeps them. Storage failing is a defect.
 */

/** A pointer to a shared ask, as a page finds it: the ask by its owner and id, and its place. */
export interface Pointer {
	readonly askId: string;
	readonly owner: string;
	/** When the ask opened, on the open list; when it closed, once closed (ms). */
	readonly at: number;
}

/** Where a pointer is in its principal's list: open (0) at when the ask opened, or closed (1). */
const placeOf = (createdAt: number, closedAt: number | null) =>
	closedAt === null ? { state: 0, at: createdAt } : { state: 1, at: closedAt };

/**
 * Persistence for the pointers the workspace's store lists shared asks from: one for each principal
 * an ask is shared with beyond its owner, keyed by the principal, the ask's place in its list, and
 * the ask's id and owner, as ids are unique only within a store.
 */
export class SharedStore extends Context.Service<
	SharedStore,
	{
		/**
		 * Points the principal at the ask where it now stands, as relayed: the pointer it had while the
		 * ask was open moves to where it closed, and otherwise one is kept unless it is there already.
		 * Whether the principal may decide is written only when it changed. Answers whether the pointer
		 * changed: made, moved to where the ask closed, or its `canDecide` written.
		 */
		readonly set: (pointer: {
			readonly principal: string;
			readonly askId: string;
			readonly owner: string;
			readonly createdAt: number;
			readonly closedAt: number | null;
			readonly canDecide: boolean;
		}) => Effect.Effect<boolean>;
		/**
		 * Drops the principal's pointer to the ask, wherever it is: where it was while the ask was
		 * open, and where it closed, if it has. Whether there was one.
		 */
		readonly drop: (
			principal: string,
			askId: string,
			owner: string,
			createdAt: number,
			closedAt: number | null,
		) => Effect.Effect<boolean>;
		/**
		 * One principal's pointers on a list, newest first, before `before`: leaving out those `reader`
		 * owns, whose own feed has them, and, on the closed list, those they archived (`shared_marks`).
		 * It reads a page's rows and one more, and reads on past those it leaves out, examining at most
		 * `SCAN_PAGES` × (limit + 1) rows, then stops short at the last it examined (RB-I1).
		 */
		readonly scan: (
			principal: string,
			list: List,
			before: Position | null,
			limit: number,
			reader: string,
		) => Effect.Effect<Paged<Pointer>>;
		/**
		 * Drops every pointer of a principal, in one statement: a group's, as it is removed, and a
		 * person's, as their removal from the workspace ends.
		 */
		readonly dropPrincipal: (principal: string) => Effect.Effect<void>;
		/**
		 * Every ask the principal holds a pointer to, each once, by its owner and id, in one read of
		 * their pointers: the asks shared with a person by name, as their removal begins.
		 */
		readonly held: (principal: string) => Effect.Effect<ReadonlyArray<AskRef>>;
		/**
		 * Every ask still open that any of the principals holds a pointer to, each once, by its owner
		 * and id: the threads whose rooms the people holding them may be in.
		 */
		readonly openHeld: (principals: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<AskRef>>;
		/**
		 * Whether any of the principals holds a pointer to the ask, where it was open or where it
		 * closed. The open are read first, and the closed, which may be many more, only when no open
		 * one is found.
		 */
		readonly pointsAt: (principals: ReadonlyArray<string>, ask: AskRef) => Effect.Effect<boolean>;
		/**
		 * The principals any ask of each of these people is shared with, in one read of every pointer:
		 * by each person who shares any. No index names a pointer's owner, as one would cost a row
		 * written for every pointer set, and whom a person's asks reach is asked only as a pause of
		 * theirs changes.
		 */
		readonly reaching: (
			owners: ReadonlyArray<string>,
		) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>>;
		/**
		 * Drops every pointer to an ask of `owner`'s, in one statement, as they are removed from the
		 * workspace, answering each as it was: the ask, by its id, and the principal that held it.
		 * Nothing keys the pointers by owner, so it reads them all, once. The number of the latest read
		 * of each of their asks taken (`versions`) goes with them.
		 */
		readonly dropOwner: (
			owner: string,
		) => Effect.Effect<ReadonlyArray<{ readonly principal: string; readonly askId: string }>>;
		/**
		 * The number of the latest read of each of `owner`'s asks named that a head was taken from
		 * (`RelayedAsk.head.version`), by the ask's id, in one read; none for an ask none was taken of.
		 */
		readonly versions: (
			owner: string,
			askIds: ReadonlyArray<string>,
		) => Effect.Effect<ReadonlyMap<string, number>>;
		/**
		 * Records that a head of each of `owner`'s asks named was taken from the read numbered beside
		 * it, in one statement, keeping the higher of it and the number kept.
		 */
		readonly took: (
			owner: string,
			versions: ReadonlyArray<readonly [askId: string, version: number]>,
		) => Effect.Effect<void>;
	}
>()("loopback/SharedStore") {
	static readonly layer = Layer.effect(
		SharedStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return SharedStore.of({
				set: ({ principal, askId, owner, createdAt, closedAt, canDecide }) =>
					Effect.gen(function* () {
						const decides = canDecide ? 1 : 0;

						if (closedAt !== null) {
							// The pointer it had while open moves to where it closed, replacing any there.
							const moved = yield* sql`
								UPDATE OR REPLACE shared SET state = 1, at = ${closedAt}, can_decide = ${decides}
								WHERE principal = ${principal} AND state = 0 AND at = ${createdAt}
									AND ask_id = ${askId} AND owner = ${owner}
								RETURNING 1
							`;

							if (moved.length > 0) {
								return true;
							}
						}

						const { state, at } = placeOf(createdAt, closedAt);

						// A row comes back for a pointer made, or one whose `canDecide` was written; none for
						// one already as relayed.
						const written = yield* sql`
							INSERT INTO shared (principal, state, at, ask_id, owner, can_decide)
							VALUES (${principal}, ${state}, ${at}, ${askId}, ${owner}, ${decides})
							ON CONFLICT (principal, state, at, ask_id, owner)
							DO UPDATE SET can_decide = excluded.can_decide
							WHERE can_decide != excluded.can_decide
							RETURNING 1
						`;

						return written.length > 0;
					}).pipe(stored),
				drop: (principal, askId, owner, createdAt, closedAt) =>
					Effect.gen(function* () {
						const open = yield* sql`
							DELETE FROM shared
							WHERE principal = ${principal} AND state = 0 AND at = ${createdAt}
								AND ask_id = ${askId} AND owner = ${owner}
							RETURNING 1
						`;

						if (closedAt === null) {
							return open.length > 0;
						}

						const closed = yield* sql`
							DELETE FROM shared
							WHERE principal = ${principal} AND state = 1 AND at = ${closedAt}
								AND ask_id = ${askId} AND owner = ${owner}
							RETURNING 1
						`;

						return open.length + closed.length > 0;
					}).pipe(stored),
				// A page reads a page's pointers and one more, newest first, and keeps those it may show:
				// not one to an ask the reader owns, nor, on the closed list, one they archived, which a
				// probe of `shared_marks` finds. It reads on past those until it has a page and one more,
				// but examines no more than `SCAN_PAGES` pages' rows: past them it stops short, with more
				// to come, at the last pointer it examined. So what a page reads never grows with what it
				// leaves out. Pointers tied on their moment and id, two owners' asks, are read in the order
				// of their owners, and a cursor names no owner (RV-2).
				scan: (principal, list, before, limit, reader) => {
					const state = list === "open" ? 0 : 1;

					const archived =
						list === "open"
							? sql.literal("0")
							: sql`EXISTS (
									SELECT 1 FROM shared_marks
									WHERE shared_marks.person = ${reader}
										AND shared_marks.owner = shared.owner
										AND shared_marks.ask_id = shared.ask_id
										AND shared_marks.archived_at IS NOT NULL
								)`;

					const size = limit + 1;

					const scan = (
						from: Position,
						kept: ReadonlyArray<Pointer>,
						examined: number,
					): Effect.Effect<Paged<Pointer>> =>
						sql<Pointer & { readonly mine: number; readonly archived: number }>`
							SELECT ask_id AS askId, owner, at, owner = ${reader} AS mine, ${archived} AS archived
							FROM shared
							WHERE principal = ${principal} AND state = ${state}
								AND (at, ask_id) < (${from.at}, ${from.id})
							ORDER BY at DESC, ask_id DESC, owner DESC LIMIT ${size}
						`.pipe(
							stored,
							Effect.flatMap((rows) => {
								const items = [...kept];

								for (const row of rows) {
									if (row.mine !== 0 || row.archived !== 0) {
										continue;
									}

									if (items.length === limit) {
										return Effect.succeed({ items, more: true });
									}

									items.push({ askId: row.askId, owner: row.owner, at: row.at });
								}

								const last = rows.at(-1);

								if (rows.length < size || last === undefined) {
									return Effect.succeed({ items, more: false });
								}

								const stop = { at: last.at, id: last.askId };

								if (examined + rows.length >= SCAN_PAGES * size) {
									return Effect.succeed({ items, more: true, stoppedAt: stop });
								}

								return scan(stop, items, examined + rows.length);
							}),
						);

					return scan(before ?? { at: Number.MAX_SAFE_INTEGER, id: "" }, [], 0);
				},
				dropPrincipal: (principal) =>
					sql`DELETE FROM shared WHERE principal = ${principal}`.pipe(Effect.asVoid, stored),
				// By the principal, the key's first column: an ask may hold one where it was open and one
				// where it closed.
				held: (principal) =>
					sql<AskRef>`
						SELECT DISTINCT owner, ask_id AS id FROM shared WHERE principal = ${principal}
						ORDER BY owner, ask_id
					`.pipe(stored),
				// By the principal and the open state, the key's first two columns.
				openHeld: (principals) =>
					sql<AskRef>`
						SELECT DISTINCT owner, ask_id AS id FROM shared
						WHERE principal IN (SELECT value FROM json_each(${JSON.stringify(principals)}))
							AND state = 0
						ORDER BY owner, ask_id
					`.pipe(stored),
				// By each principal and the state, the key's first two columns.
				pointsAt: (principals, ask) =>
					Effect.gen(function* () {
						for (const state of [0, 1]) {
							const rows = yield* sql`
								SELECT 1 FROM shared
								WHERE principal IN (SELECT value FROM json_each(${JSON.stringify(principals)}))
									AND state = ${state}
									AND owner = ${ask.owner}
									AND ask_id = ${ask.id}
								LIMIT 1
							`;

							if (rows.length > 0) {
								return true;
							}
						}

						return false;
					}).pipe(stored),
				reaching: (owners) =>
					sql<{ readonly owner: string; readonly principal: string }>`
						SELECT DISTINCT owner, principal FROM shared
						WHERE owner IN (SELECT value FROM json_each(${JSON.stringify(owners)}))
					`.pipe(
						Effect.map((rows) => {
							const reached = new Map<string, Array<string>>();

							for (const { owner, principal } of rows) {
								const principals = reached.get(owner);

								if (principals === undefined) {
									reached.set(owner, [principal]);
								} else {
									principals.push(principal);
								}
							}

							return reached;
						}),
						stored,
					),
				dropOwner: (owner) =>
					Effect.gen(function* () {
						const dropped = yield* sql<{ readonly principal: string; readonly askId: string }>`
							DELETE FROM shared WHERE owner = ${owner} RETURNING principal, ask_id AS askId
						`;

						// By the owner, the key's first column.
						yield* sql`DELETE FROM shared_versions WHERE owner = ${owner}`;

						return dropped;
					}).pipe(stored),
				// By the owner and each ask's id, the whole key. The asks travel as one JSON parameter.
				versions: (owner, askIds) =>
					askIds.length === 0
						? Effect.succeed(new Map())
						: sql<{ readonly askId: string; readonly version: number }>`
								SELECT ask_id AS askId, version FROM shared_versions
								WHERE owner = ${owner}
									AND ask_id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
							`.pipe(
								Effect.map((rows) => new Map(rows.map((row) => [row.askId, row.version]))),
								stored,
							),
				took: (owner, versions) =>
					versions.length === 0
						? Effect.void
						: sql`
								INSERT INTO shared_versions (owner, ask_id, version)
								SELECT ${owner}, json_extract(value, '$[0]'), json_extract(value, '$[1]')
								FROM json_each(${JSON.stringify(versions)})
								WHERE true
								ON CONFLICT (owner, ask_id) DO UPDATE SET version = excluded.version
								WHERE excluded.version > shared_versions.version
							`.pipe(Effect.asVoid, stored),
			});
		}),
	);
}

/** A row of a sharee's marks: one person's on one shared ask. */
interface SharedMarkRow {
	readonly person: string;
	readonly owner: string;
	readonly askId: string;
	readonly snoozedUntil: string | null;
	readonly archivedAt: string | null;
}

const marksOf = (row: SharedMarkRow): Marks => ({
	snoozedUntil: row.snoozedUntil,
	archivedAt: row.archivedAt,
});

const changed = (statement: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>) =>
	statement.pipe(
		Effect.map((rows) => rows.length > 0),
		stored,
	);

/**
 * Persistence for each person's own marks on the asks shared with them, which live in other
 * people's stores: until when they snoozed one, and when they archived one, by the ask's owner and
 * id. A row left with neither mark is deleted. Each write answers whether it changed anything.
 */
export class SharedMarkStore extends Context.Service<
	SharedMarkStore,
	{
		/** The person's marks on each of the asks named that has any, by `askKey`. */
		readonly of: (
			person: string,
			refs: ReadonlyArray<Required<AskRef>>,
		) => Effect.Effect<Map<string, Marks>>;
		/** Every person's marks on one ask, by person. */
		readonly on: (ref: Required<AskRef>) => Effect.Effect<Map<string, Marks>>;
		/** Snoozes the ask for the person until `until`, moving the time of a snooze already set. */
		readonly snooze: (
			person: string,
			ref: Required<AskRef>,
			until: string,
		) => Effect.Effect<boolean>;
		readonly wake: (person: string, ref: Required<AskRef>) => Effect.Effect<boolean>;
		/** Archives the ask for the person at `at`, unless they have: then the first time stays. */
		readonly archive: (person: string, ref: Required<AskRef>, at: string) => Effect.Effect<boolean>;
		readonly unarchive: (person: string, ref: Required<AskRef>) => Effect.Effect<boolean>;
		/**
		 * Forgets every mark the person made, and every mark anyone made on an ask of theirs: they are
		 * being removed from the workspace.
		 */
		readonly forget: (person: string) => Effect.Effect<void>;
	}
>()("loopback/SharedMarkStore") {
	static readonly layer = Layer.effect(
		SharedMarkStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			const columns = sql.literal(`
				person, owner, ask_id AS askId, snoozed_until AS snoozedUntil, archived_at AS archivedAt
			`);

			/** Forgets the person's row on the ask once it holds neither mark. */
			const tidy = (person: string, { owner, id }: Required<AskRef>) =>
				sql`
					DELETE FROM shared_marks
					WHERE person = ${person} AND owner = ${owner} AND ask_id = ${id}
						AND snoozed_until IS NULL AND archived_at IS NULL
				`.pipe(Effect.asVoid, stored);

			return SharedMarkStore.of({
				// The asks travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				of: (person, refs) =>
					refs.length === 0
						? Effect.succeed(new Map())
						: sql<SharedMarkRow>`
								SELECT ${columns} FROM shared_marks
								WHERE person = ${person}
									AND (owner, ask_id) IN (
										SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
										FROM json_each(${JSON.stringify(refs.map(({ owner, id }) => [owner, id]))})
									)
							`.pipe(
								Effect.map(
									(rows) =>
										new Map(
											rows.map((row) => [
												askKey({ id: row.askId, owner: row.owner }),
												marksOf(row),
											]),
										),
								),
								stored,
							),
				on: ({ owner, id }) =>
					sql<SharedMarkRow>`
						SELECT ${columns} FROM shared_marks WHERE owner = ${owner} AND ask_id = ${id}
					`.pipe(
						Effect.map((rows) => new Map(rows.map((row) => [row.person, marksOf(row)]))),
						stored,
					),
				snooze: (person, { owner, id }, until) =>
					changed(sql`
						INSERT INTO shared_marks (person, owner, ask_id, snoozed_until)
						VALUES (${person}, ${owner}, ${id}, ${until})
						ON CONFLICT (person, owner, ask_id) DO UPDATE SET snoozed_until = excluded.snoozed_until
						WHERE snoozed_until IS NOT excluded.snoozed_until
						RETURNING 1
					`),
				wake: (person, ref) =>
					changed(sql`
						UPDATE shared_marks SET snoozed_until = NULL
						WHERE person = ${person} AND owner = ${ref.owner} AND ask_id = ${ref.id}
							AND snoozed_until IS NOT NULL
						RETURNING 1
					`).pipe(Effect.tap(() => tidy(person, ref))),
				archive: (person, { owner, id }, at) =>
					changed(sql`
						INSERT INTO shared_marks (person, owner, ask_id, archived_at)
						VALUES (${person}, ${owner}, ${id}, ${at})
						ON CONFLICT (person, owner, ask_id) DO UPDATE SET archived_at = excluded.archived_at
						WHERE archived_at IS NULL
						RETURNING 1
					`),
				unarchive: (person, ref) =>
					changed(sql`
						UPDATE shared_marks SET archived_at = NULL
						WHERE person = ${person} AND owner = ${ref.owner} AND ask_id = ${ref.id}
							AND archived_at IS NOT NULL
						RETURNING 1
					`).pipe(Effect.tap(() => tidy(person, ref))),
				// By the person, the key's first column; by the owner, the index on each ask's marks.
				forget: (person) =>
					Effect.all([
						sql`DELETE FROM shared_marks WHERE person = ${person}`,
						sql`DELETE FROM shared_marks WHERE owner = ${person}`,
					]).pipe(Effect.asVoid, stored),
			});
		}),
	);
}
