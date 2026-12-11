import { Clock, Context, Effect, Exit, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import { retryAfter } from "../domain/batches.ts";
import { Attention } from "../domain/attention.ts";
import type { AlarmJob } from "./alarm.ts";
import { Host } from "./services.ts";
import { stored } from "./storage.ts";

/**
 * A store's hints to its host's attention port: whose Your turn a move may have changed. Each person
 * a move makes due is written down in the move's own transaction (`attentionDue`), with the alarm,
 * so a hint is never lost and never handed over for a move that didn't happen; the job hands them
 * to the port a batch at a time, forgetting each once the port takes it. A person made due again
 * before the job runs is one hint. Either kind of store writes them, as its moves change people's
 * Your turn; a store whose host gives no port writes nothing. See docs/architecture.md, "The
 * attention port".
 */

/** How many people one batch to the port names at most. */
export const ATTENTION_BATCH = 100;

/** The attention job's name, as the store's alarm knows it. */
const ATTENTION_JOB = "attention";

/** One person due, as the store read them: their id, and which of their hints this is. */
export interface AttentionRow {
	readonly person: string;
	/** Rises with each hint for the person, so a hint made while a batch was out outlives it. */
	readonly n: number;
}

/**
 * Persistence for the people whose Your turn the store's moves may have changed, one row each until
 * the port takes them. Every store has the table; only one whose host gives the port writes to it
 * (`attentionDue`). Storage failing is a defect.
 */
export class AttentionStore extends Context.Service<
	AttentionStore,
	{
		/** Makes each person due, once however often: a row of their own, or the next hint on it. */
		readonly add: (people: ReadonlyArray<string>) => Effect.Effect<void>;
		/** Up to `limit` of the people due, in no order the port relies on. */
		readonly next: (limit: number) => Effect.Effect<ReadonlyArray<AttentionRow>>;
		/** The port took these: each is forgotten, unless a hint since made them due again. */
		readonly done: (rows: ReadonlyArray<AttentionRow>) => Effect.Effect<void>;
		/** Whether anyone is due. */
		readonly waiting: Effect.Effect<boolean>;
	}
>()("loopback/AttentionStore") {
	static readonly layer = Layer.effect(
		AttentionStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return AttentionStore.of({
				add: (people) =>
					Effect.forEach(
						new Set(people),
						(person) => sql`
							INSERT INTO attention (person, n) VALUES (${person}, 0)
							ON CONFLICT (person) DO UPDATE SET n = n + 1
						`,
						{ discard: true },
					).pipe(stored),
				next: (limit) =>
					sql<AttentionRow>`SELECT person, n FROM attention ORDER BY person LIMIT ${limit}`.pipe(
						stored,
					),
				done: (rows) =>
					Effect.forEach(
						rows,
						({ person, n }) => sql`DELETE FROM attention WHERE person = ${person} AND n = ${n}`,
						{ discard: true },
					).pipe(stored),
				waiting: sql`SELECT 1 FROM attention LIMIT 1`.pipe(
					Effect.map((rows) => rows.length > 0),
					stored,
				),
			});
		}),
	);
}

/**
 * How many batches in a row each store's port has refused, by the store's host: kept in its object's
 * memory, so a restarted store starts its back-off afresh.
 */
const failures = new WeakMap<Host["Service"], number>();

/**
 * Inside a move's transaction, after the write it describes: `people` may have a new Your turn, so
 * each is due for the port, and the store's alarm is set for the job in the same transaction
 * (`Host.arm`), unless a port that refused the last batch is waiting out its back-off, which these
 * wait for too. Nothing, when the store's host gives no port.
 */
export const attentionDue = (
	people: ReadonlyArray<string>,
): Effect.Effect<void, never, AttentionStore | Host> =>
	Effect.gen(function* () {
		if (people.length === 0 || Option.isNone(yield* Effect.serviceOption(Attention))) {
			return;
		}

		yield* (yield* AttentionStore).add(people);

		const host = yield* Host;

		if (!failures.has(host)) {
			yield* host.arm(ATTENTION_JOB, yield* Clock.currentTimeMillis);
		}
	});

/**
 * The attention job: hands up to `ATTENTION_BATCH` of the people due to the port, and forgets them
 * once it takes them. It is due again at once while anyone is left, and not until asked once no one
 * is. A batch the port refuses stays, and is handed over again 10 s on, the wait doubling with each
 * refusal in a row up to five minutes. A store whose host gives no port has nothing to do.
 */
export const attentionJob: AlarmJob<AttentionStore | Host> = {
	name: ATTENTION_JOB,
	run: Effect.gen(function* () {
		const port = yield* Effect.serviceOption(Attention);

		if (Option.isNone(port)) {
			return null;
		}

		const due = yield* AttentionStore;
		const host = yield* Host;
		const now = yield* Clock.currentTimeMillis;
		const rows = yield* due.next(ATTENTION_BATCH);

		if (rows.length === 0) {
			return null;
		}

		const sent = yield* Effect.exit(port.value.publish(rows.map((row) => row.person)));

		if (Exit.isFailure(sent)) {
			const failed = (failures.get(host) ?? 0) + 1;
			failures.set(host, failed);
			yield* Effect.logWarning(
				"The attention port didn't take a batch, so it's tried again",
				sent.cause,
			).pipe(
				Effect.annotateLogs({
					event: EVENTS.attentionRefused,
					"loopback.people": rows.length,
					"loopback.attempt": failed,
				}),
			);

			return now + retryAfter(failed);
		}

		failures.delete(host);
		yield* due.done(rows);

		return (yield* due.waiting) ? now : null;
	}),
	next: Effect.gen(function* () {
		if (Option.isNone(yield* Effect.serviceOption(Attention))) {
			return null;
		}

		return (yield* (yield* AttentionStore).waiting) ? yield* Clock.currentTimeMillis : null;
	}),
};
