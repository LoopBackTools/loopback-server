import type { Group } from "@loopbacktools/contract";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { newGroupId } from "../domain/ids.ts";
import { stored } from "./storage.ts";

/**
 * Persistence for the workspace's registry of its people's stores: each person whose store has
 * taken a call, so erasing the workspace erases theirs; whether that erasure has begun, after which
 * the registry takes no one new; and who is being removed from the workspace, whom it takes back
 * only once their removal is done. Storage failing is a defect.
 */
export class PeopleStore extends Context.Service<
	PeopleStore,
	{
		/**
		 * Adds a person unless the erasure has begun or they are being removed; one already registered
		 * stays as they are. Then says whether it refused them: one refused for the erasure may have
		 * been added just before it began, and is erased with everyone it lists.
		 */
		readonly register: (person: string) => Effect.Effect<{ readonly refused: boolean }>;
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
		readonly beginErase: (at: string) => Effect.Effect<ReadonlyArray<string>>;
		/** Whether the workspace's erasure has begun: from then on nothing more is written into it. */
		readonly erasing: Effect.Effect<boolean>;
		/**
		 * Records that the person's removal has begun, once, whether or not they are registered, and
		 * says whether they are: whether they have a store to erase. From then on nothing more is
		 * written into the workspace for them or from them, and no one reaches their store, until it
		 * is done (`endRemoval`). Beginning again says the same.
		 */
		readonly beginRemoval: (person: string, at: string) => Effect.Effect<boolean>;
		/** Whether the person's removal has begun and isn't done. */
		readonly removing: (person: string) => Effect.Effect<boolean>;
		/** Those of `people` whose removal has begun and isn't done, each once, in order. */
		readonly leaving: (people: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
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

			return PeopleStore.of({
				register: (person) =>
					Effect.gen(function* () {
						yield* sql`
							INSERT OR IGNORE INTO people (person)
							SELECT ${person} WHERE NOT EXISTS (SELECT 1 FROM erasure)
								AND NOT EXISTS (SELECT 1 FROM removals WHERE person = ${person})
						`;

						return { refused: (yield* begun) || (yield* removing(person)) };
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
								yield* sql`
									INSERT INTO erasure (began_at)
									SELECT ${at} WHERE NOT EXISTS (SELECT 1 FROM erasure)
								`;

								return yield* list;
							}),
						)
						.pipe(stored),
				erasing: begun.pipe(stored),
				beginRemoval: (person, at) =>
					sql
						.withTransaction(
							Effect.gen(function* () {
								const registered = yield* sql`SELECT 1 FROM people WHERE person = ${person}`;
								yield* sql`
									INSERT INTO removals (person, began_at) VALUES (${person}, ${at})
									ON CONFLICT (person) DO NOTHING
								`;

								return registered.length > 0;
							}),
						)
						.pipe(stored),
				removing: (person) => removing(person).pipe(stored),
				// The people travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				leaving: (people) =>
					people.length === 0
						? Effect.succeed([])
						: sql<{ readonly person: string }>`
								SELECT value AS person FROM json_each(${JSON.stringify(people)})
								WHERE value IN (SELECT person FROM removals)
								ORDER BY key
							`.pipe(
								Effect.map((rows) => [...new Set(rows.map((row) => row.person))]),
								stored,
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
