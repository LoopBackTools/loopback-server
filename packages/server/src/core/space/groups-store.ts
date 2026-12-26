import type { Group } from "@loopbacktools/contract";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { RemovalLate } from "../domain/errors.ts";
import { newGroupId } from "../domain/ids.ts";
import { stored } from "./storage.ts";

/** The groups a removal's mark kept, read from its JSON: none for a mark that kept none. */
const keptGroups = (json: string | null): ReadonlyArray<string> | undefined =>
	json === null ? undefined : Option.getOrUndefined(decodeGroups(json));

const decodeGroups = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Persistence for the workspace's registry of its people's stores: each person whose store has
 * taken a call, so erasing the workspace erases theirs; whether that erasure has begun, after which
 * the registry takes no one new; who is being removed from the workspace, whom it takes back only
 * once their removal is done; and the number of each person's last removal (`departures`), which every
 * share naming them is stamped with, and their store notes as it registers. Storage failing is a
 * defect.
 */
export class PeopleStore extends Context.Service<
	PeopleStore,
	{
		/**
		 * Adds a person unless the erasure has begun or they are being removed; one already registered
		 * stays as they are. Then says whether it refused them, and whether it added them now: one
		 * refused for the erasure may have been added just before it began, and is erased with
		 * everyone it lists. It answers the number of their last removal, 0 for someone never removed.
		 */
		readonly register: (person: string) => Effect.Effect<{
			readonly refused: boolean;
			readonly added: boolean;
			readonly removal: number;
		}>;
		/** Every person registered, in order of their ids. */
		readonly list: Effect.Effect<ReadonlyArray<string>>;
		/**
		 * Whether the person is registered, someone whose store has taken a call, and not being
		 * removed: someone whose store may be reached.
		 */
		readonly has: (person: string) => Effect.Effect<boolean>;
		/**
		 * Records that the erasure has begun, once, and lists everyone registered: from then on no one
		 * joins, so the list is everyone whose store the erasure must erase.
		 */
		readonly beginErase: (
			at: string,
		) => Effect.Effect<{ readonly people: ReadonlyArray<string>; readonly began: boolean }>;
		/** Whether the workspace's erasure has begun: from then on nothing more is written into it. */
		readonly erasing: Effect.Effect<boolean>;
		/**
		 * The number a removal of the person goes by when its host names none: that of the one under
		 * way, which it joins, or else the next above every number the store holds, written down as it
		 * is given, so none is given twice.
		 */
		readonly removalOf: (person: string) => Effect.Effect<number>;
		/**
		 * Records that the person's removal numbered `removal` has begun, whether or not they are
		 * registered, and says whether they are: whether they have a store to erase. From then on
		 * nothing more is written into the workspace for them or from them, and no one reaches their
		 * store, until it is done (`endRemoval`). It begins only with a number above their last removal's
		 * (`departures`), or goes on where that very one is under way; one under way with a lower number
		 * it takes over. Any other is late (`RemovalLate`) and changes nothing: it is over, and they may
		 * be back. Every share stamped with a lower number predates their leaving, and none stamped with
		 * this one does. It keeps with its mark the groups they are in as it begins (`groups`), and
		 * answers the groups it keeps: beginning again answers those the first run kept, though they have
		 * left them since, and one begun on code before this, which kept none, those given.
		 */
		readonly beginRemoval: (
			person: string,
			removal: number,
			at: string,
			groups: ReadonlyArray<string>,
		) => Effect.Effect<
			{ readonly registered: boolean; readonly groups: ReadonlyArray<string> },
			RemovalLate
		>;
		/** Whether the person's removal has begun and isn't done. */
		readonly removing: (person: string) => Effect.Effect<boolean>;
		/** Those of `people` whose removal has begun and isn't done, each once, in order. */
		readonly leaving: (people: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
		/**
		 * The number of each of `people`'s last removal (`beginRemoval`), by their id: 0 for someone
		 * never removed.
		 */
		readonly epochs: (
			people: ReadonlyArray<string>,
		) => Effect.Effect<Readonly<Record<string, number>>>;
		/**
		 * For a share naming `people`, in one transaction: those whose removal has begun and isn't
		 * done (`leaving`), whom it may not name, and the number of each other's last removal
		 * (`epochs`), for the share to be stamped with. Safe to run again.
		 */
		readonly sharingWith: (people: ReadonlyArray<string>) => Effect.Effect<{
			readonly leaving: ReadonlyArray<string>;
			readonly epochs: Readonly<Record<string, number>>;
		}>;
		/**
		 * Whether the person's removal numbered `removal` is still to be ended: false once it has been,
		 * by another run of it. One a later removal has overtaken is late (`RemovalLate`).
		 */
		readonly stands: (person: string, removal: number) => Effect.Effect<boolean, RemovalLate>;
		/** Ends the person's removal: they leave the registry, and its mark goes with them. */
		readonly endRemoval: (person: string) => Effect.Effect<void>;
	}
>()("loopback/PeopleStore") {
	static readonly layer = Layer.effect(
		PeopleStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			const list = sql<{ readonly person: string }>`SELECT person FROM people ORDER BY person`.pipe(
				Effect.map((rows) => rows.map((row) => row.person)),
			);

			const begun = sql`SELECT 1 FROM erasure LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

			const removing = (person: string) =>
				sql`SELECT 1 FROM removals WHERE person = ${person}`.pipe(
					Effect.map((rows) => rows.length > 0),
				);

			// The people travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
			const leaving = (people: ReadonlyArray<string>) =>
				people.length === 0
					? Effect.succeed([])
					: sql<{ readonly person: string }>`
							SELECT value AS person FROM json_each(${JSON.stringify(people)})
							WHERE value IN (SELECT person FROM removals)
							ORDER BY key
						`.pipe(Effect.map((rows) => [...new Set(rows.map((row) => row.person))]));

			const epochs = (people: ReadonlyArray<string>) =>
				Effect.gen(function* () {
					const named = [...new Set(people)];

					const rows =
						named.length === 0
							? []
							: yield* sql<{ readonly person: string; readonly epoch: number }>`
									SELECT person, epoch FROM departures
									WHERE person IN (SELECT value FROM json_each(${JSON.stringify(named)}))
								`;

					const counted = new Map(rows.map((row) => [row.person, row.epoch]));

					const each: Readonly<Record<string, number>> = Object.fromEntries(
						named.map((person) => [person, counted.get(person) ?? 0]),
					);

					return each;
				});

			/** The number of the person's last removal, begun or done: 0 for someone never removed. */
			const lastOf = (person: string) =>
				sql<{ readonly epoch: number }>`
					SELECT epoch FROM departures WHERE person = ${person}
				`.pipe(Effect.map(([last]) => last?.epoch ?? 0));

			/** The highest number of anyone's removal, given or begun: 0 for none. */
			const highest = sql<{ readonly highest: number }>`
				SELECT MAX(
					COALESCE((SELECT last FROM removal_numbers), 0),
					COALESCE((SELECT MAX(epoch) FROM departures), 0)
				) AS highest
			`.pipe(Effect.map(([row]) => row?.highest ?? 0));

			const late = Effect.flatMap(highest, (standing) =>
				Effect.fail(new RemovalLate({ standing })),
			);

			return PeopleStore.of({
				register: (person) =>
					Effect.gen(function* () {
						const added = yield* sql`
							INSERT OR IGNORE INTO people (person)
							SELECT ${person} WHERE NOT EXISTS (SELECT 1 FROM erasure)
								AND NOT EXISTS (SELECT 1 FROM removals WHERE person = ${person})
							RETURNING person
						`;

						return {
							refused: (yield* begun) || (yield* removing(person)),
							added: added.length > 0,
							removal: yield* lastOf(person),
						};
					}).pipe(stored),
				list: list.pipe(stored),
				has: (person) =>
					sql`
						SELECT 1 FROM people WHERE person = ${person}
							AND NOT EXISTS (SELECT 1 FROM removals WHERE person = ${person})
					`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),
				beginErase: (at) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								const began = yield* sql`
									INSERT INTO erasure (began_at)
									SELECT ${at} WHERE NOT EXISTS (SELECT 1 FROM erasure)
									RETURNING began_at
								`;

								return { people: yield* list, began: began.length > 0 };
							}),
						)
						.pipe(stored),
				erasing: begun.pipe(stored),
				removalOf: (person) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								if (yield* removing(person)) {
									return yield* lastOf(person);
								}

								const next = (yield* highest) + 1;

								yield* sql`
									INSERT INTO removal_numbers (id, last) VALUES (1, ${next})
									ON CONFLICT (id) DO UPDATE SET last = excluded.last
								`;

								return next;
							}),
						)
						.pipe(stored),
				beginRemoval: (person, removal, at, groups) =>
					stored<
						{ readonly registered: boolean; readonly groups: ReadonlyArray<string> },
						RemovalLate
					>(
						sql.withTransaction(
							Effect.gen(function* () {
								const last = yield* lastOf(person);

								if (removal < last || (removal === last && !(yield* removing(person)))) {
									return yield* late;
								}

								const registered = yield* sql`SELECT 1 FROM people WHERE person = ${person}`;
								yield* sql`
									INSERT INTO removals (person, began_at, groups)
									VALUES (${person}, ${at}, ${JSON.stringify(groups)})
									ON CONFLICT (person) DO NOTHING
								`;
								// `away` is for the code before this alone (0039).
								yield* sql`
									INSERT INTO departures (person, epoch, away) VALUES (${person}, ${removal}, 0)
									ON CONFLICT (person) DO UPDATE SET epoch = excluded.epoch, away = 0
								`;

								const [kept] = yield* sql<{ readonly groups: string | null }>`
									SELECT groups FROM removals WHERE person = ${person}
								`;

								return {
									registered: registered.length > 0,
									groups: keptGroups(kept?.groups ?? null) ?? groups,
								};
							}),
						),
					),
				removing: (person) => removing(person).pipe(stored),
				leaving: (people) => leaving(people).pipe(stored),
				epochs: (people) => epochs(people).pipe(stored),
				sharingWith: (people) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								const left = yield* leaving(people);
								const others = [...new Set(people)].filter((person) => !left.includes(person));

								return { leaving: left, epochs: yield* epochs(others) };
							}),
						)
						.pipe(stored),
				stands: (person, removal) =>
					stored<boolean, RemovalLate>(
						Effect.gen(function* () {
							if ((yield* lastOf(person)) > removal) {
								return yield* late;
							}

							return yield* removing(person);
						}),
					),
				endRemoval: (person) =>
					sql
						.withTransaction(
							Effect.all([
								sql`DELETE FROM people WHERE person = ${person}`,
								sql`DELETE FROM removals WHERE person = ${person}`,
							]),
						)
						.pipe(Effect.asVoid, stored),
			});
		}),
	);
}

/** How many ids in a row the store draws for a new group before it takes itself to be broken. */
const DRAWS = 8;

/** What setting a group's members did: the group as it is now, and who joined it and who left. */
export interface MembersSet {
	readonly group: Group;
	readonly added: ReadonlyArray<string>;
	readonly removed: ReadonlyArray<string>;
}

const people = (rows: ReadonlyArray<{ readonly userId: string }>) => rows.map((row) => row.userId);

/**
 * Persistence for the workspace's groups and the people in each, by the ids its gate names them by.
 * Only the workspace's store keeps them. Every list of people it answers is in order of their ids,
 * each once. Storage failing is a defect.
 */
export class GroupStore extends Context.Service<
	GroupStore,
	{
		/** Every group, by name, then by id, with the people in it. */
		readonly list: Effect.Effect<ReadonlyArray<Group>>;
		/** How many groups there are. */
		readonly count: Effect.Effect<number>;
		/** Makes a group with no one in it, under a new id: ten characters of lowercase base32. */
		readonly create: (name: string) => Effect.Effect<Group>;
		/** Renames a group, answering it as it is now; none when there is no such group. */
		readonly rename: (id: string, name: string) => Effect.Effect<Option.Option<Group>>;
		/** Removes a group and everyone from it, answering who they were; none for no such group. */
		readonly remove: (
			id: string,
		) => Effect.Effect<Option.Option<{ readonly members: ReadonlyArray<string> }>>;
		/**
		 * Sets who is in a group: each of `members` once, and no one else. Answers the group as it is
		 * now, who joined it and who left it; none for no such group.
		 */
		readonly setMembers: (
			id: string,
			members: ReadonlyArray<string>,
		) => Effect.Effect<Option.Option<MembersSet>>;
		/** The people in a group, in order; none for no such group. */
		readonly members: (id: string) => Effect.Effect<ReadonlyArray<string>>;
		/** The ids of the groups a person is in, in order. */
		readonly groupsOf: (person: string) => Effect.Effect<ReadonlyArray<string>>;
		/** Those of `ids` that name no group, each once, in the order given. */
		readonly unknown: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
		/** Those of `people` already in `cap` groups or more. */
		readonly atCap: (
			people: ReadonlyArray<string>,
			cap: number,
		) => Effect.Effect<ReadonlyArray<string>>;
		/** Takes the person out of every group they are in: they are being removed from the workspace. */
		readonly leaveAll: (person: string) => Effect.Effect<void>;
	}
>()("loopback/GroupStore") {
	/** The store over a store's SQL, drawing each new group's id with `draw`. */
	static readonly make = (draw: () => string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			const membersOf = (id: string) =>
				sql<{ readonly userId: string }>`
					SELECT user_id AS userId FROM group_members WHERE group_id = ${id} ORDER BY user_id
				`.pipe(Effect.map(people));

			return GroupStore.of({
				list: Effect.gen(function* () {
					const groups = yield* sql<{ readonly id: string; readonly name: string }>`
						SELECT id, name FROM groups ORDER BY name, id
					`;

					const members = yield* sql<{ readonly groupId: string; readonly userId: string }>`
						SELECT group_id AS groupId, user_id AS userId FROM group_members
						ORDER BY group_id, user_id
					`;

					const byGroup = new Map<string, Array<string>>();

					for (const { groupId, userId } of members) {
						const held = byGroup.get(groupId);

						if (held === undefined) {
							byGroup.set(groupId, [userId]);
						} else {
							held.push(userId);
						}
					}

					return groups.map(({ id, name }) => ({ id, name, members: byGroup.get(id) ?? [] }));
				}).pipe(stored),
				count: sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM groups`.pipe(
					Effect.map((rows) => rows[0]?.count ?? 0),
					stored,
				),
				// An id another group has is drawn again: fifty bits make it rare, not impossible.
				create: (name) =>
					Effect.gen(function* () {
						for (let drawn = 0; drawn < DRAWS; drawn++) {
							const id = draw();

							const kept = yield* sql`
								INSERT INTO groups (id, name) VALUES (${id}, ${name})
								ON CONFLICT (id) DO NOTHING
								RETURNING id
							`;

							if (kept.length > 0) {
								return { id, name, members: [] };
							}
						}

						return yield* Effect.die(
							new Error(`No id drawn for a new group was free, in ${DRAWS} draws.`),
						);
					}).pipe(stored),
				rename: (id, name) =>
					Effect.gen(function* () {
						const renamed =
							yield* sql`UPDATE groups SET name = ${name} WHERE id = ${id} RETURNING id`;

						if (renamed.length === 0) {
							return Option.none<Group>();
						}

						return Option.some<Group>({ id, name, members: yield* membersOf(id) });
					}).pipe(stored),
				remove: (id) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								const removed = yield* sql`DELETE FROM groups WHERE id = ${id} RETURNING id`;

								if (removed.length === 0) {
									return Option.none();
								}

								const left = yield* sql<{ readonly userId: string }>`
									DELETE FROM group_members WHERE group_id = ${id} RETURNING user_id AS userId
								`;

								return Option.some({ members: people(left).toSorted() });
							}),
						)
						.pipe(stored),
				// The people travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				setMembers: (id, members) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								const [group] = yield* sql<{ readonly name: string }>`
									SELECT name FROM groups WHERE id = ${id}
								`;

								if (group === undefined) {
									return Option.none<MembersSet>();
								}

								const named = JSON.stringify(members);

								const removed = yield* sql<{ readonly userId: string }>`
									DELETE FROM group_members
									WHERE group_id = ${id}
										AND user_id NOT IN (SELECT value FROM json_each(${named}))
									RETURNING user_id AS userId
								`;

								// An upsert from a SELECT needs its WHERE, even one that is always true.
								const added = yield* sql<{ readonly userId: string }>`
									INSERT INTO group_members (user_id, group_id)
									SELECT DISTINCT value, ${id} FROM json_each(${named}) WHERE true
									ON CONFLICT (user_id, group_id) DO NOTHING
									RETURNING user_id AS userId
								`;

								return Option.some<MembersSet>({
									group: { id, name: group.name, members: yield* membersOf(id) },
									added: people(added).toSorted(),
									removed: people(removed).toSorted(),
								});
							}),
						)
						.pipe(stored),
				members: (id) => membersOf(id).pipe(stored),
				groupsOf: (person) =>
					sql<{ readonly groupId: string }>`
						SELECT group_id AS groupId FROM group_members WHERE user_id = ${person}
						ORDER BY group_id
					`.pipe(
						Effect.map((rows) => rows.map((row) => row.groupId)),
						stored,
					),
				unknown: (ids) =>
					ids.length === 0
						? Effect.succeed([])
						: sql<{ readonly id: string }>`
								SELECT value AS id FROM json_each(${JSON.stringify(ids)})
								WHERE value NOT IN (SELECT id FROM groups)
								ORDER BY key
							`.pipe(
								Effect.map((rows) => [...new Set(rows.map((row) => row.id))]),
								stored,
							),
				atCap: (candidates, cap) =>
					candidates.length === 0
						? Effect.succeed([])
						: sql<{ readonly userId: string }>`
								SELECT user_id AS userId FROM group_members
								WHERE user_id IN (SELECT value FROM json_each(${JSON.stringify(candidates)}))
								GROUP BY user_id
								HAVING COUNT(*) >= ${cap}
								ORDER BY user_id
							`.pipe(Effect.map(people), stored),
				leaveAll: (person) =>
					sql`DELETE FROM group_members WHERE user_id = ${person}`.pipe(Effect.asVoid, stored),
			});
		});

	static readonly layer = Layer.effect(GroupStore, GroupStore.make(newGroupId));
}

/** One owner's store's leave a group change owes: the people whose sockets close, on its threads. */
export interface RoomLeave {
	readonly owner: string;
	readonly people: ReadonlyArray<string>;
	readonly askIds: ReadonlyArray<string>;
}

const decodeIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Persistence for the leaves the workspace's group changes owe the owners' stores of the threads
 * shared with a group (`room_leaves`): each written in the change's own transaction, one row for
 * each owner, and kept until that owner's store has closed the room sockets it names (`leavesJob`).
 * Storage failing is a defect.
 */
export class RoomLeaves extends Context.Service<
	RoomLeaves,
	{
		/** Keeps the leaves a change owes. */
		readonly owe: (leaves: ReadonlyArray<RoomLeave>) => Effect.Effect<void>;
		/**
		 * The oldest `limit` leaves owed and due by `now`, each by the id it is kept under and with how
		 * many times in a row it wasn't taken, leaving out any this code can't read, which it forgets.
		 */
		readonly next: (
			limit: number,
			now: number,
		) => Effect.Effect<
			ReadonlyArray<RoomLeave & { readonly id: number; readonly attempts: number }>
		>;
		/** A leave wasn't taken, for the `attempts`th time in a row: it is next due at `dueAt`. */
		readonly missed: (id: number, attempts: number, dueAt: number) => Effect.Effect<void>;
		/** Forgets a leave, once its owner's store has taken it. */
		readonly done: (id: number) => Effect.Effect<void>;
		/** When the first leave owed is due (ms), or null for none owed. */
		readonly nextDue: Effect.Effect<number | null>;
	}
>()("loopback/RoomLeaves") {
	static readonly layer = Layer.effect(
		RoomLeaves,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return RoomLeaves.of({
				owe: (leaves) =>
					Effect.forEach(
						leaves,
						(leave) =>
							sql`
								INSERT INTO room_leaves (owner, people, ask_ids)
								VALUES (${leave.owner}, ${JSON.stringify(leave.people)}, ${JSON.stringify(leave.askIds)})
							`,
						{ discard: true },
					).pipe(stored),
				next: (limit, now) =>
					Effect.gen(function* () {
						const rows = yield* sql<{
							readonly id: number;
							readonly owner: string;
							readonly people: string;
							readonly askIds: string;
							readonly attempts: number;
						}>`
							SELECT id, owner, people, ask_ids AS askIds, attempts FROM room_leaves
							WHERE due_at <= ${now} ORDER BY due_at, id LIMIT ${limit}
						`;

						const read: Array<RoomLeave & { readonly id: number; readonly attempts: number }> = [];

						for (const row of rows) {
							const leaving = decodeIds(row.people);
							const askIds = decodeIds(row.askIds);

							if (Option.isNone(leaving) || Option.isNone(askIds)) {
								yield* sql`DELETE FROM room_leaves WHERE id = ${row.id}`;
								continue;
							}

							read.push({
								id: row.id,
								owner: row.owner,
								people: leaving.value,
								askIds: askIds.value,
								attempts: row.attempts,
							});
						}

						return read;
					}).pipe(stored),
				done: (id) => sql`DELETE FROM room_leaves WHERE id = ${id}`.pipe(Effect.asVoid, stored),
				missed: (id, attempts, dueAt) =>
					sql`UPDATE room_leaves SET attempts = ${attempts}, due_at = ${dueAt} WHERE id = ${id}`.pipe(
						Effect.asVoid,
						stored,
					),
				nextDue: sql<{
					readonly at: number | null;
				}>`SELECT MIN(due_at) AS at FROM room_leaves`.pipe(
					Effect.map((rows) => rows[0]?.at ?? null),
					stored,
				),
			});
		}),
	);
}
