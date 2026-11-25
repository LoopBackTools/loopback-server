import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { SpacePaused } from "../domain/errors.ts";
import type { Pause, Span } from "../domain/pause.ts";
import { Reader, StoreOwner } from "../domain/reader.ts";
import { stored } from "./storage.ts";

/** A pause as a person's store keeps it. */
interface PauseRow extends Pause {
	readonly since: string;
	readonly asOf: number;
}

/**
 * The pauses of a person's store (`Pause`), one row each: when it began, when it ends or ended, what
 * its host said, and when the host read what it said (`as_of`), so an older word never lands over a
 * newer. A host's word that the store carries on ends the pause it is in, or, in none, is kept as one
 * of no length. The rows are read once a wake and kept in memory, as every move on an ask asks whether
 * the store is paused, and no word comes but through `set`. Storage failing is a defect.
 */
export class PauseStore extends Context.Service<
	PauseStore,
	{
		/** The pause the store is in, by its clock, if it is in one. */
		readonly current: Effect.Effect<Pause | null>;
		/** Every pause the store has been in, in order, the one it is in included. */
		readonly spans: Effect.Effect<ReadonlyArray<Span>>;
		/**
		 * Pauses the store, or, with none, has it carry on: true when its host's word was taken, and
		 * false for one read before the last.
		 */
		readonly set: (pause: Pause | null, asOf: number) => Effect.Effect<boolean>;
		/** Forgets the rows kept in memory, once a transaction that set one has committed or failed. */
		readonly forget: Effect.Effect<void>;
	}
>()("loopback/PauseStore") {
	static readonly layer = Layer.effect(
		PauseStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const iso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

			let kept: ReadonlyArray<PauseRow> | undefined;

			/** Every row, in order, read from storage only when none are kept. */
			const rows = Effect.suspend(() =>
				kept === undefined
					? sql<PauseRow>`
							SELECT since, until, status, code, message, as_of AS asOf FROM pauses ORDER BY since
						`.pipe(
							Effect.tap((read) =>
								Effect.sync(() => {
									kept = read;
								}),
							),
						)
					: Effect.succeed(kept),
			);

			const current = Effect.gen(function* () {
				const at = yield* iso;

				return (yield* rows).findLast((row) => row.until > at);
			});

			const forget = Effect.sync(() => {
				kept = undefined;
			});

			return PauseStore.of({
				current: current.pipe(
					Effect.map((row) =>
						row === undefined
							? null
							: { until: row.until, status: row.status, code: row.code, message: row.message },
					),
					stored,
				),
				spans: rows.pipe(
					Effect.map((read) =>
						read
							.filter(({ since, until }) => until > since)
							.map(({ since, until }) => ({ from: Date.parse(since), to: Date.parse(until) })),
					),
					stored,
				),
				forget,
				set: (pause, asOf) =>
					Effect.gen(function* () {
						if ((yield* rows).some((row) => row.asOf > asOf)) {
							return false;
						}

						const at = yield* iso;
						const row = yield* current;

						// One whose end has passed already pauses nothing.
						if (pause !== null && pause.until > at) {
							if (row === undefined) {
								yield* sql`
									INSERT INTO pauses (since, until, status, code, message, as_of)
									VALUES (${at}, ${pause.until}, ${pause.status}, ${pause.code}, ${pause.message}, ${asOf})
									ON CONFLICT (since) DO UPDATE SET until = excluded.until, status = excluded.status,
										code = excluded.code, message = excluded.message, as_of = excluded.as_of
								`;
							} else {
								yield* sql`
									UPDATE pauses SET until = ${pause.until}, status = ${pause.status},
										code = ${pause.code}, message = ${pause.message}, as_of = ${asOf}
									WHERE since = ${row.since}
								`;
							}

							return true;
						}

						const last = (yield* rows).at(-1);

						if (row !== undefined) {
							yield* sql`
								UPDATE pauses SET until = ${at}, as_of = ${asOf} WHERE since = ${row.since}
							`;
						} else if (last !== undefined) {
							yield* sql`UPDATE pauses SET as_of = ${asOf} WHERE since = ${last.since}`;
						} else {
							yield* sql`
								INSERT INTO pauses (since, until, status, code, message, as_of)
								VALUES (${at}, ${at}, 0, '', '', ${asOf})
							`;
						}

						return true;
					}).pipe(Effect.ensuring(forget), stored),
			});
		}),
	);
}

/** What anyone but its owner hears of an ask that is paused: that it is, and never why or until when. */
export const OTHERS_PAUSE: Pause = {
	until: "",
	status: 403,
	code: "ask.paused",
	message: "This ask is paused for now.",
};

/**
 * That the store's asks can be moved on: while it is paused it fails `SpacePaused`, which tells the
 * store's own person why, and anyone else that it is.
 */
export const movable = Effect.gen(function* () {
	const pause = yield* (yield* PauseStore).current;

	if (pause !== null) {
		const reader = yield* Reader;
		const { person } = yield* StoreOwner;

		return yield* new SpacePaused({
			pause: reader.id === person ? pause : OTHERS_PAUSE,
		});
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
