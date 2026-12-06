import { Context, Effect, Layer, Option, Predicate } from "effect";
import { SqlClient } from "effect/sql";
import type { Thread } from "../../contract/schema.ts";
import { threadId } from "../../domain/rules.ts";
import { stored } from "../storage.ts";
import type { Opener, SealedValue } from "./sealed.ts";

/**
 * A board's threads as they stand: the tables derived from its history in the transaction that
 * appends each entry, so a read never works its way through the history to answer what a thread's
 * title, audience, holder and labels are now (docs/messages.md, "The history"). A thread's title and
 * its labels' values are what agents wrote, sealed under their persons' keys (keys.ts): the title
 * under the key of the person whose agent started it, and each value under the key of the person
 * whose agent set it, beside the value's index, which a filter by the value compares.
 */

/** A thread as its post starts it. */
export interface Started {
	/** The seq of its post, which it goes by. */
	readonly id: number;
	/** Its title, sealed for it. */
	readonly title: Uint8Array;
	readonly startedBy: string;
	/** The id of the person behind the name that started it. */
	readonly person: string;
	/** The names it is addressed to: none for everyone. */
	readonly to: ReadonlyArray<string>;
	/** The seq of its newest entry, the post's or a label change's that came with it. */
	readonly lastSeq: number;
}

/** A thread as a write finds it. */
export interface Found {
	/** The seq of its newest entry. */
	readonly lastSeq: number;
}

/** A label's value as a write sets it: sealed for its thread and key, and its index. */
export interface SealedLabel {
	readonly value: Uint8Array;
	readonly index: string;
}

/** A label as it is stored: its value sealed, its index, and the person whose agent set it. */
export interface StoredLabel extends SealedLabel {
	readonly setBy: string;
}

/** A thread as it stands, as it is stored, its title and its labels' values sealed (`openThreads`). */
export interface StoredThread {
	readonly id: number;
	/** Its title, sealed; `""` once the post that started it is removed. */
	readonly title: Uint8Array | string;
	/** The id of the person behind the name that started it, whose key its title is sealed under. */
	readonly person: string;
	readonly startedBy: string;
	readonly heldBy: string | null;
	readonly to: ReadonlyArray<string>;
	/** Its labels, by key, in the order of their keys. */
	readonly labels: ReadonlyMap<string, StoredLabel>;
	readonly lastSeq: number;
}

/** A thread as it is stored, without its audience and labels, which have tables of their own. */
interface ThreadRow {
	readonly id: number;
	readonly title: Uint8Array | string;
	readonly person: string;
	readonly startedBy: string;
	readonly heldBy: string | null;
	readonly lastSeq: number;
}

/**
 * The threads a read found, as they stand, their titles and labels' values opened, together
 * (`Opener`). A title whose person was removed since the read began is none, `""`, and a value so is
 * left out, as a read after the removal finds them.
 */
export const openThreads = (found: ReadonlyArray<StoredThread>, open: Opener) =>
	Effect.gen(function* () {
		const values: Array<SealedValue> = [];

		for (const { id, title, person, labels } of found) {
			if (!Predicate.isString(title)) {
				values.push({ person, column: "threads.title", row: [id], sealed: title });
			} else if (title !== "") {
				return yield* Effect.die(new Error(`The board's thread ${id} can't be read.`));
			}

			for (const [key, { value, setBy }] of labels) {
				values.push({
					person: setBy,
					column: "thread_labels.value",
					row: [id, key],
					sealed: value,
				});
			}
		}

		const opened = yield* open(values);
		let next = 0;

		/** The next value opened, in the order they were gathered; none for one whose person was removed. */
		const nextOpened = () => {
			const value = opened[next] ?? Option.none();
			next += 1;

			return value;
		};

		return found.map(({ id, title, startedBy, heldBy, to, labels, lastSeq }): Thread => {
			const titled = Predicate.isString(title) ? "" : Option.getOrElse(nextOpened(), () => "");
			const carried: Record<string, string> = {};

			for (const key of labels.keys()) {
				const value = nextOpened();

				if (Option.isSome(value)) {
					carried[key] = value.value;
				}
			}

			const standing = { id: threadId(id), title: titled, startedBy, to, labels: carried, lastSeq };

			// A thread no name holds carries no holder.
			return heldBy === null ? standing : { ...standing, heldBy };
		});
	});

/** A board's threads. */
export class Threads extends Context.Service<
	Threads,
	{
		/** Keeps a thread its post started, and the names it is addressed to. */
		readonly start: (thread: Started) => Effect.Effect<void>;
		/** The thread that goes by `id`, a post's seq; none when no post started one there. */
		readonly find: (id: number) => Effect.Effect<Option.Option<Found>>;
		/** Moves a thread's newest entry on to `seq`. */
		readonly touch: (id: number, seq: number) => Effect.Effect<void>;
		/** The labels a thread carries, by key, each by its value's index. */
		readonly labelsOf: (id: number) => Effect.Effect<Record<string, string>>;
		/**
		 * Sets labels on a thread and removes others, as a change the person `person`'s agent made
		 * records them.
		 */
		readonly label: (
			id: number,
			set: Readonly<Record<string, SealedLabel>>,
			unset: ReadonlyArray<string>,
			person: string,
		) => Effect.Effect<void>;
		/** The threads `ids` name, as each stands now and is stored, in order of their ids. */
		readonly standing: (ids: ReadonlyArray<number>) => Effect.Effect<ReadonlyArray<StoredThread>>;
		/** Takes a thread's title off, leaving none, `""`, once the post that started it is removed. */
		readonly untitle: (id: number) => Effect.Effect<void>;
		/** Takes off every thread each label the person `person`'s agents set and no one set after. */
		readonly unlabel: (person: string) => Effect.Effect<void>;
	}
>()("loopback/messages/Threads") {
	static readonly layer = Layer.effect(
		Threads,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return Threads.of({
				start: ({ id, title, startedBy, person, to, lastSeq }) =>
					Effect.gen(function* () {
						yield* sql`
							INSERT INTO threads ${sql.insert({ id, title, started_by: startedBy, person, last_seq: lastSeq })}
						`;
						yield* sql`
							INSERT INTO thread_to (name, thread)
							SELECT value, ${id} FROM json_each(${JSON.stringify(to)})
						`;
					}).pipe(stored),
				find: (id) =>
					sql<Found>`SELECT last_seq AS lastSeq FROM threads WHERE id = ${id}`.pipe(
						Effect.map((rows) => Option.fromNullishOr(rows[0])),
						stored,
					),
				touch: (id, seq) =>
					sql`UPDATE threads SET last_seq = ${seq} WHERE id = ${id}`.pipe(Effect.asVoid, stored),
				labelsOf: (id) =>
					sql<{ readonly key: string; readonly valueIndex: string }>`
						SELECT key, value_index AS valueIndex FROM thread_labels WHERE thread = ${id}
					`.pipe(
						Effect.map((rows) =>
							Object.fromEntries(rows.map(({ key, valueIndex }) => [key, valueIndex])),
						),
						stored,
					),
				label: (id, set, unset, person) =>
					Effect.gen(function* () {
						yield* sql`
							DELETE FROM thread_labels
							WHERE thread = ${id} AND key IN (SELECT value FROM json_each(${JSON.stringify(unset)}))
						`;

						// One at a time: a sealed value is bytes, which JSON can't carry.
						for (const [key, { value, index }] of Object.entries(set)) {
							yield* sql`
								INSERT INTO thread_labels ${sql.insert({
									thread: id,
									key,
									value,
									value_index: index,
									set_by_person: person,
								})}
								ON CONFLICT (thread, key) DO UPDATE SET
									value = excluded.value,
									value_index = excluded.value_index,
									set_by_person = excluded.set_by_person
							`;
						}
					}).pipe(stored),
				standing: (ids) =>
					Effect.gen(function* () {
						if (ids.length === 0) {
							return [];
						}

						const named = JSON.stringify(ids);

						const threads = yield* sql<ThreadRow>`
							SELECT id, title, person, started_by AS startedBy, held_by AS heldBy, last_seq AS lastSeq
							FROM threads
							WHERE id IN (SELECT value FROM json_each(${named}))
							ORDER BY id
						`;

						const audiences = yield* sql<{ readonly thread: number; readonly name: string }>`
							SELECT thread, name FROM thread_to
							WHERE thread IN (SELECT value FROM json_each(${named}))
							ORDER BY thread, name
						`;

						const labels = yield* sql<{
							readonly thread: number;
							readonly key: string;
							readonly value: Uint8Array;
							readonly valueIndex: string;
							readonly setBy: string;
						}>`
							SELECT thread, key, value, value_index AS valueIndex, set_by_person AS setBy
							FROM thread_labels
							WHERE thread IN (SELECT value FROM json_each(${named}))
							ORDER BY thread, key
						`;

						const audienceOf = Map.groupBy(audiences, ({ thread }) => thread);
						const labelsOfThread = Map.groupBy(labels, ({ thread }) => thread);

						return threads.map((row): StoredThread => ({
							...row,
							to: (audienceOf.get(row.id) ?? []).map(({ name }) => name),
							labels: new Map(
								(labelsOfThread.get(row.id) ?? []).map(({ key, value, valueIndex, setBy }) => [
									key,
									{ value, index: valueIndex, setBy },
								]),
							),
						}));
					}).pipe(stored),
				untitle: (id) =>
					sql`UPDATE threads SET title = '' WHERE id = ${id}`.pipe(Effect.asVoid, stored),
				unlabel: (person) =>
					sql`DELETE FROM thread_labels WHERE set_by_person = ${person}`.pipe(
						Effect.asVoid,
						stored,
					),
			});
		}),
	);
}
