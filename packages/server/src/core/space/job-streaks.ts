import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { stored } from "./storage.ts";

/** How a background job's runs have gone lately: the runs in a row that didn't finish, the batches in a row refused, and when its next try is due. */
export interface Streak {
	readonly failed: number;
	readonly refused: number;
	/** When the job's next try is due, in ms: 0 when none is put off. */
	readonly dueAt: number;
}

/**
 * Persistence for how a person's store's background jobs that retry as a whole (the relay, the outbox
 * and the rooms) have fared lately (`job_streaks`): a row for a job only while a streak runs, so a
 * store that restarts or sleeps between tries carries on its back-off, doubling, where one that kept
 * the count in memory would start it afresh each time. Storage failing is a defect.
 */
export class JobStreaks extends Context.Service<
	JobStreaks,
	{
		/** The job's streak: none, as zero, when it has none running. */
		readonly of: (job: string) => Effect.Effect<Streak>;
		/** Keeps the job's streak. */
		readonly keep: (job: string, streak: Streak) => Effect.Effect<void>;
		/** The job's streak is over. */
		readonly end: (job: string) => Effect.Effect<void>;
	}
>()("loopback/JobStreaks") {
	static readonly layer = Layer.effect(
		JobStreaks,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return JobStreaks.of({
				of: (job) =>
					sql<Streak>`SELECT failed, refused, due_at AS dueAt FROM job_streaks WHERE job = ${job}`.pipe(
						Effect.map((rows) => rows[0] ?? { failed: 0, refused: 0, dueAt: 0 }),
						stored,
					),
				keep: (job, { failed, refused, dueAt }) =>
					sql`
						INSERT INTO job_streaks (job, failed, refused, due_at) VALUES (${job}, ${failed}, ${refused}, ${dueAt})
						ON CONFLICT (job) DO UPDATE SET failed = excluded.failed, refused = excluded.refused, due_at = excluded.due_at
					`.pipe(Effect.asVoid, stored),
				end: (job) => sql`DELETE FROM job_streaks WHERE job = ${job}`.pipe(Effect.asVoid, stored),
			});
		}),
	);
}
