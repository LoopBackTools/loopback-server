import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { SpacePaused } from "../domain/errors.ts";
import type { KeptWord, Pause, PersonPause, Span } from "../domain/pause.ts";
import { Reader, StoreOwner } from "../domain/reader.ts";
import { stored } from "./storage.ts";

/** A pause as a person's store keeps it: when it began, and when it ends or ended. */
interface PauseRow extends Pause {
	readonly since: number;
}

const pauseOf = ({ until, status, code, message }: Pause): Pause => ({
	until,
	status,
	code,
	message,
});

/**
 * The pauses of a person's store (`Pause`), one row each, and the revision of the last word it took,
 * so an earlier one never lands over a later. The pauses are read once a wake and kept in memory, as
 * every move on an ask asks whether the store is paused, and no word comes but through `set`. Storage
 * failing is a defect.
 */
export class PauseStore extends Context.Service<
	PauseStore,
	{
		/** The pause the store is in, by its clock, if it is in one. */
		readonly current: Effect.Effect<Pause | null>;
		/** Every pause the store has been in, in order, the one it is in included. */
		readonly spans: Effect.Effect<ReadonlyArray<Span>>;
		/**
		 * Pauses the store, or, with none, has it carry on: true when the word was taken, and false for
		 * one earlier than the last. One of the last one's revision is it, said again.
		 */
		readonly set: (pause: Pause | null, revision: number) => Effect.Effect<boolean>;
		/** Forgets what is kept in memory, once a transaction that set a pause has committed or failed. */
		readonly forget: Effect.Effect<void>;
	}
>()("loopback/PauseStore") {
	static readonly layer = Layer.effect(
		PauseStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			let kept: ReadonlyArray<PauseRow> | undefined;
			/** How many times what is kept was forgotten: rows read before the last time are never kept. */
			let forgotten = 0;

			/** Every row, in order, read from storage only when none are kept. */
			const rows = Effect.suspend(() => {
				if (kept !== undefined) {
					return Effect.succeed(kept);
				}

				const before = forgotten;

				return sql<PauseRow>`
					SELECT since, until, status, code, message FROM pauses ORDER BY since
				`.pipe(
					Effect.tap((read) =>
						Effect.sync(() => {
							if (before === forgotten) {
								kept = read;
							}
						}),
					),
				);
			});

			/** The revision of the last word taken, read only as another comes. */
			const lastRevision = sql<{ readonly revision: number }>`
				SELECT revision FROM pause_revision
			`.pipe(Effect.map(([last]) => last?.revision));

			const current = Effect.gen(function* () {
				const at = yield* Clock.currentTimeMillis;

				return (yield* rows).findLast((row) => row.until > at);
			});

			const forget = Effect.sync(() => {
				kept = undefined;
				forgotten += 1;
			});

			return PauseStore.of({
				current: current.pipe(
					Effect.map((row) => (row === undefined ? null : pauseOf(row))),
					stored,
				),
				spans: rows.pipe(
					Effect.map((read) =>
						read
							.filter(({ since, until }) => until > since)
							.map(({ since, until }) => ({ from: since, to: until })),
					),
					stored,
				),
				forget,
				set: (pause, revision) =>
					Effect.gen(function* () {
						const last = yield* lastRevision;

						if (last !== undefined && last > revision) {
							return false;
						}

						const at = yield* Clock.currentTimeMillis;
						const row = yield* current;

						yield* sql`
							INSERT INTO pause_revision (id, revision) VALUES (1, ${revision})
							ON CONFLICT (id) DO UPDATE SET revision = excluded.revision
						`;

						// One whose end has passed already pauses nothing.
						if (pause !== null && pause.until > at) {
							yield* sql`
								INSERT INTO pauses (since, until, status, code, message)
								VALUES (${row?.since ?? at}, ${pause.until}, ${pause.status}, ${pause.code}, ${pause.message})
								ON CONFLICT (since) DO UPDATE SET until = excluded.until, status = excluded.status,
									code = excluded.code, message = excluded.message
							`;
						} else if (row !== undefined) {
							yield* sql`UPDATE pauses SET until = ${at} WHERE since = ${row.since}`;
						}

						return true;
					}).pipe(Effect.ensuring(forget), stored),
			});
		}),
	);
}

/** A word as the workspace's store keeps it: its pause in columns, all null for one that carries on. */
interface WordRow {
	readonly revision: number;
	readonly until: number | null;
	readonly status: number | null;
	readonly code: string | null;
	readonly message: string | null;
}

/** Someone's asks, paused until a time, in ms since the epoch. */
export interface PausedOwner {
	readonly owner: string;
	readonly until: number;
}

/**
 * The last word on each of the workspace's people, which its own store keeps, whether or not their
 * store has been made: one is told as it registers, so a word needs no store to be told it. An
 * earlier one never lands over a later. Storage failing is a defect.
 */
export class PauseWords extends Context.Service<
	PauseWords,
	{
		/**
		 * Keeps a word: true when it was taken, and false for one earlier than the last. One of the last
		 * one's revision is it, said again.
		 */
		readonly keep: (word: PersonPause, revision: number) => Effect.Effect<boolean>;
		/** The last word on a person, if there has been one. */
		readonly of: (person: string) => Effect.Effect<KeptWord | null>;
		/** The people the inboxes haven't been told the last word on, as one that failed left them. */
		readonly untold: Effect.Effect<ReadonlyArray<string>>;
		/** Records that the inboxes were told the last word on a person. */
		readonly told: (person: string) => Effect.Effect<void>;
		/** Forgets the word on a person, as they are removed. */
		readonly forget: (person: string) => Effect.Effect<void>;
		/** Whose asks shared with any of these principals are paused at `at`, and until when. */
		readonly sharedWith: (
			principals: ReadonlyArray<string>,
			at: number,
		) => Effect.Effect<ReadonlyArray<PausedOwner>>;
	}
>()("loopback/PauseWords") {
	static readonly layer = Layer.effect(
		PauseWords,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return PauseWords.of({
				keep: ({ person, pause }, revision) =>
					sql`
						INSERT INTO pause_words (person, revision, until, status, code, message)
						VALUES (
							${person}, ${revision}, ${pause?.until ?? null}, ${pause?.status ?? null},
							${pause?.code ?? null}, ${pause?.message ?? null}
						)
						ON CONFLICT (person) DO UPDATE SET revision = excluded.revision, until = excluded.until,
							status = excluded.status, code = excluded.code, message = excluded.message
						WHERE excluded.revision >= pause_words.revision
						RETURNING person
					`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),
				of: (person) =>
					sql<WordRow>`
						SELECT revision, until, status, code, message FROM pause_words WHERE person = ${person}
					`.pipe(
						Effect.map(([row]) => {
							if (row === undefined) {
								return null;
							}

							const { revision, until, status, code, message } = row;

							return {
								revision,
								pause:
									until === null || status === null || code === null || message === null
										? null
										: { until, status, code, message },
							};
						}),
						stored,
					),
				untold: sql<{ readonly person: string }>`
					SELECT person FROM pause_words WHERE heard <> COALESCE(until, 0)
				`.pipe(
					Effect.map((rows) => rows.map((row) => row.person)),
					stored,
				),
				told: (person) =>
					sql`
						UPDATE pause_words SET heard = COALESCE(until, 0) WHERE person = ${person}
					`.pipe(Effect.asVoid, stored),
				forget: (person) =>
					sql`DELETE FROM pause_words WHERE person = ${person}`.pipe(Effect.asVoid, stored),
				sharedWith: (principals, at) =>
					Effect.gen(function* () {
						const paused = yield* sql<PausedOwner>`
							SELECT person AS owner, until FROM pause_words WHERE until > ${at} ORDER BY person
						`;

						// Most often no one is, and no pointer is read.
						if (paused.length === 0) {
							return paused;
						}

						const sharing = yield* sql<{ readonly owner: string }>`
							SELECT DISTINCT owner FROM shared
							WHERE principal IN (SELECT value FROM json_each(${JSON.stringify(principals)}))
								AND owner IN (SELECT value FROM json_each(${JSON.stringify(paused.map(({ owner }) => owner))}))
						`;

						const owners = new Set(sharing.map(({ owner }) => owner));

						return paused.filter(({ owner }) => owners.has(owner));
					}).pipe(stored),
			});
		}),
	);
}

/**
 * That the store's asks can be moved on: while it is paused it fails `SpacePaused`, which tells the
 * store's own person why, and anyone else only that it is.
 */
export const movable = Effect.gen(function* () {
	const pause = yield* (yield* PauseStore).current;

	if (pause !== null) {
		const reader = yield* Reader;
		const { person } = yield* StoreOwner;

		return yield* new SpacePaused({ pause: reader.id === person ? pause : null });
	}
});

/**
 * An operation that moves on an ask, served to the store's own person alone: while its store is paused
 * it is refused as `SpacePaused`, running nothing.
 */
export const unpaused =
	<A extends ReadonlyArray<unknown>, X, E, R>(operation: (...args: A) => Effect.Effect<X, E, R>) =>
	(...args: A): Effect.Effect<X, E | SpacePaused, R | PauseStore | Reader | StoreOwner> =>
		Effect.andThen(movable, operation(...args));
