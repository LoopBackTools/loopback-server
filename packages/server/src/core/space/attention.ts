import { EVERYONE, groupPrincipal, personPrincipal } from "@loopbacktools/contract";
import { Clock, Context, Effect, Exit, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import { drawRetryAfter } from "../domain/batches.ts";
import { Attention, AttentionUnavailable } from "../domain/attention.ts";
import type { AlarmJob } from "./alarm.ts";
import { GroupStore, PeopleStore } from "./groups-store.ts";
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
	/**
	 * Rises with each hint for the person made while a batch naming them is out with the port, so
	 * that hint outlives the batch.
	 */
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
		/**
		 * Makes each person due, once however often: a row of their own, kept as it is for one already
		 * due, so a move made again writes nothing; for one in a batch out with the port (`out`), the
		 * next hint on their row, which the batch's taking leaves.
		 */
		readonly add: (people: ReadonlyArray<string>, out: ReadonlySet<string>) => Effect.Effect<void>;
		/**
		 * Up to `limit` of the people due, in no order the port relies on: by their ids, after `after`
		 * where given, so a hand-over can pass those the port couldn't take.
		 */
		readonly next: (limit: number, after?: string) => Effect.Effect<ReadonlyArray<AttentionRow>>;
		/** The port took these: each is forgotten, unless a hint since made them due again. */
		readonly done: (rows: ReadonlyArray<AttentionRow>) => Effect.Effect<void>;
		/** Whether anyone is due. */
		readonly waiting: Effect.Effect<boolean>;
		/** How many people are due. */
		readonly count: Effect.Effect<number>;
	}
>()("loopback/AttentionStore") {
	static readonly layer = Layer.effect(
		AttentionStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return AttentionStore.of({
				add: (people, out) =>
					Effect.forEach(
						new Set(people),
						(person) =>
							out.has(person)
								? sql`
										INSERT INTO attention (person, n) VALUES (${person}, 0)
										ON CONFLICT (person) DO UPDATE SET n = n + 1
									`
								: sql`INSERT OR IGNORE INTO attention (person, n) VALUES (${person}, 0)`,
						{ discard: true },
					).pipe(stored),
				next: (limit, after) =>
					(after === undefined
						? sql<AttentionRow>`SELECT person, n FROM attention ORDER BY person LIMIT ${limit}`
						: sql<AttentionRow>`SELECT person, n FROM attention WHERE person > ${after} ORDER BY person LIMIT ${limit}`
					).pipe(stored),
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
				count: sql<{ readonly n: number }>`SELECT count(*) AS n FROM attention`.pipe(
					Effect.map(([row]) => row?.n ?? 0),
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

/** The people in the batch out with each store's port now, by the store's host. */
const outWith = new WeakMap<Host["Service"], ReadonlySet<string>>();

/** No one: no batch is out. */
const NO_ONE: ReadonlySet<string> = new Set();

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

		const host = yield* Host;
		yield* (yield* AttentionStore).add(people, outWith.get(host) ?? NO_ONE);

		if (!failures.has(host)) {
			yield* host.arm(ATTENTION_JOB, yield* Clock.currentTimeMillis);
		}
	});

/**
 * The attention job: hands up to `ATTENTION_BATCH` of the people due to the port, and forgets each
 * it takes. It is due again at once while anyone is left, those the port couldn't take among them,
 * and not until asked once no one is. A batch the port refuses, or takes no one of, stays, and is
 * handed over again 10 s on, the wait doubling with each refusal in a row up to five minutes. A
 * store whose host gives no port has nothing to do.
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

		outWith.set(host, new Set(rows.map((row) => row.person)));
		const people = rows.map((row) => row.person);
		const sent = yield* Effect.exit(port.value.publish(people));
		const untaken = new Set(Exit.isSuccess(sent) ? sent.value.untaken : people);
		const taken = rows.filter((row) => !untaken.has(row.person));

		// A batch the port took no one of is a refusal, which waits out its back-off; one it took some
		// of goes on at once, keeping those it couldn't take, so one of them holds no one else back.
		if (taken.length === 0) {
			const failed = (failures.get(host) ?? 0) + 1;
			failures.set(host, failed);
			yield* Effect.logWarning(
				"The attention port didn't take a batch, so it's tried again",
				...(Exit.isFailure(sent) ? [sent.cause] : []),
			).pipe(
				Effect.annotateLogs({
					event: EVENTS.attentionRefused,
					"loopback.people": rows.length,
					"loopback.attempt": failed,
				}),
			);

			return now + (yield* drawRetryAfter(failed));
		}

		failures.delete(host);
		yield* due.done(taken);

		if (taken.length < rows.length) {
			yield* Effect.logWarning(
				"The attention port couldn't take some of a batch, so they're tried again",
			).pipe(
				Effect.annotateLogs({
					event: EVENTS.attentionRefused,
					"loopback.people": rows.length - taken.length,
				}),
			);
		}

		return (yield* due.waiting) ? now : null;
	}).pipe(
		// The batch is out from its read until it is taken or refused: a hint for one of its people
		// meanwhile is kept apart from the row the batch read (`AttentionStore.add`).
		Effect.ensuring(
			Effect.gen(function* () {
				outWith.delete(yield* Host);
			}),
		),
	),
	next: Effect.gen(function* () {
		if (Option.isNone(yield* Effect.serviceOption(Attention))) {
			return null;
		}

		return (yield* (yield* AttentionStore).waiting) ? yield* Clock.currentTimeMillis : null;
	}),
};

/** How long a store hands its hints over as it erases itself, at most, in ms, well inside the
 * runtime's limit on a store blocked to everything else. */
export const DRAIN_BUDGET_MS = 10_000;

/**
 * The least time a hand-over is given, in ms, so a batch begun as the budget runs out can still be
 * taken: the drain ends within the budget and this, whatever the port does.
 */
const PUBLISH_FLOOR_MS = 1000;

/**
 * Hands every person due to the port, a batch at a time, as a store does before it erases itself,
 * best effort: its hints would go with its storage. Each person the port takes is forgotten as it
 * takes them, and a batch begins past the last, so one the port couldn't take is passed, not
 * offered again. Answers whether none is left: once `budget` ms have passed with some left, it stops, as
 * it does when a batch begun with less than `PUBLISH_FLOOR_MS` left isn't taken in that floor. Fails
 * as the port refuses a batch, or doesn't take one begun with the floor of its own time left in that
 * time, with it and the rest still due. Either way the store erases them with the rest, counting
 * them (`Store.erase`). A store whose host gives no port has nothing to hand over.
 */
export const drainAttention = (
	budget: number,
): Effect.Effect<boolean, AttentionUnavailable, AttentionStore> =>
	Effect.gen(function* () {
		const port = yield* Effect.serviceOption(Attention);

		if (Option.isNone(port)) {
			return true;
		}

		const due = yield* AttentionStore;
		const started = yield* Clock.currentTimeMillis;
		/** The last person of the batch before, so each is handed over once a hand-over. */
		let after: string | undefined;

		for (;;) {
			const rows = yield* due.next(ATTENTION_BATCH, after);

			if (rows.length === 0) {
				// Those the port couldn't take are still due.
				return !(yield* due.waiting);
			}

			const left = budget - ((yield* Clock.currentTimeMillis) - started);

			// Bounded by the time left, no less than the floor: a port that doesn't answer in a batch that
			// had the floor of its own time is one that refuses; in one begun with less, the budget ran
			// out, not the port, and the next erasure's first batch, with the whole budget, tells which.
			const answered = yield* port.value
				.publish(rows.map((row) => row.person))
				.pipe(Effect.timeoutOption(Math.max(left, PUBLISH_FLOOR_MS)));

			if (Option.isNone(answered)) {
				if (left < PUBLISH_FLOOR_MS) {
					return false;
				}

				return yield* new AttentionUnavailable({
					reason: "The port didn't take a batch in the time the erasure had left.",
				});
			}

			// Those it couldn't take stay due, and the next batch begins past them.
			const untaken = new Set(answered.value.untaken);
			yield* due.done(rows.filter((row) => !untaken.has(row.person)));
			after = rows.at(-1)?.person;

			if ((yield* Clock.currentTimeMillis) - started >= budget && (yield* due.waiting)) {
				return false;
			}
		}
	});

/** A group's principal's prefix, and a person's. */
const GROUP = groupPrincipal("");
const PERSON = personPrincipal("");

/**
 * The people `principals` reach in the workspace, each once: everyone the registry holds for the
 * workspace's (`w`), a group's members for its (`g:<id>`), and the person for theirs (`u:<id>`). In
 * the workspace's store, which keeps them. No one, reading nothing, where the store's host gives no
 * port: there is no one to hint.
 */
export const peopleUnder = (
	principals: Iterable<string>,
): Effect.Effect<ReadonlyArray<string>, never, PeopleStore | GroupStore> =>
	Effect.gen(function* () {
		if (Option.isNone(yield* Effect.serviceOption(Attention))) {
			return [];
		}

		const people = new Set<string>();

		for (const principal of new Set(principals)) {
			if (principal === EVERYONE) {
				for (const person of yield* (yield* PeopleStore).list) {
					people.add(person);
				}
			} else if (principal.startsWith(GROUP)) {
				for (const person of yield* (yield* GroupStore).members(principal.slice(GROUP.length))) {
					people.add(person);
				}
			} else if (principal.startsWith(PERSON)) {
				people.add(principal.slice(PERSON.length));
			}
		}

		return [...people];
	});
