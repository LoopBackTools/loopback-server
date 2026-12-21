import { EVERYONE, groupPrincipal, personPrincipal } from "@loopbacktools/contract";
import { Cause, Clock, Context, Effect, Exit, Layer, Option, Random } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import { drawRetryAfter, retryAfter } from "../domain/batches.ts";
import { Attention, AttentionUnavailable } from "../domain/attention.ts";
import { ANSWER_MS } from "./alarm.ts";
import type { AlarmJob } from "./alarm.ts";
import { GroupStore, PeopleStore } from "./groups-store.ts";
import { Host } from "./services.ts";
import { stored } from "./storage.ts";

/**
 * A store's hints to its host's attention port: whose Your turn a move may have changed. Each person
 * a move makes due is written down in the move's own transaction (`attentionDue`), with the alarm,
 * so a hint is never lost and never handed over for a move that didn't happen; the job hands them
 * to the port a batch at a time, forgetting each once the port takes it, and handing each it
 * couldn't take over again after a back-off of their own. A person made due again before the job
 * runs is one hint. Either kind of store writes them, as its moves change people's Your turn; a
 * store whose host gives no port writes nothing. See docs/architecture.md, "The attention port".
 */

/** How many people one batch to the port names at most. */
export const ATTENTION_BATCH = 100;

/** The attention job's name, as the store's alarm knows it. */
const ATTENTION_JOB = "attention";

/** One person due, as the store read them. */
export interface AttentionRow {
	readonly person: string;
	/**
	 * Which of their hints this is: it rises with each made while a batch naming them is out with the
	 * port, so that hint outlives the batch.
	 */
	readonly n: number;
	/** How many times in a row the port couldn't take them. */
	readonly tries: number;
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
		 * Makes each person due from `at` (ms since the epoch), once however often: a row of their own,
		 * kept as it is for one already due, so a move made again writes nothing, and one waiting out
		 * their back-off goes on waiting it; for one in a batch out with the port (`out`), the next hint
		 * on their row, which the batch's taking leaves.
		 */
		readonly add: (
			people: ReadonlyArray<string>,
			out: ReadonlySet<string>,
			at: number,
		) => Effect.Effect<void>;
		/** Up to `limit` of the people whose time has come by `at`, those waiting longest first. */
		readonly ready: (limit: number, at: number) => Effect.Effect<ReadonlyArray<AttentionRow>>;
		/**
		 * Up to `limit` of the people due, whether or not their time has come, by their ids, after
		 * `after` where given: how an erasure's hand-over reads them all, once each.
		 */
		readonly next: (limit: number, after?: string) => Effect.Effect<ReadonlyArray<AttentionRow>>;
		/**
		 * The port took these: each is forgotten, unless a hint since made them due again, who then
		 * starts afresh, their time come and no try behind them.
		 */
		readonly done: (rows: ReadonlyArray<AttentionRow>) => Effect.Effect<void>;
		/** The port couldn't take these: each stays due, one more try behind them, from their `at` on. */
		readonly later: (
			rows: ReadonlyArray<{ readonly person: string; readonly at: number }>,
		) => Effect.Effect<void>;
		/** When the soonest of the people due is to be handed over, or null where no one is. */
		readonly soonest: Effect.Effect<number | null>;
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
				add: (people, out, at) =>
					Effect.forEach(
						new Set(people),
						(person) =>
							out.has(person)
								? sql`
										INSERT INTO attention (person, n, tries, next_at) VALUES (${person}, 0, 0, ${at})
										ON CONFLICT (person) DO UPDATE SET n = n + 1
									`
								: sql`
										INSERT OR IGNORE INTO attention (person, n, tries, next_at)
										VALUES (${person}, 0, 0, ${at})
									`,
						{ discard: true },
					).pipe(stored),
				ready: (limit, at) =>
					sql<AttentionRow>`
						SELECT person, n, tries FROM attention WHERE next_at <= ${at}
						ORDER BY next_at, person LIMIT ${limit}
					`.pipe(stored),
				next: (limit, after) =>
					(after === undefined
						? sql<AttentionRow>`SELECT person, n, tries FROM attention ORDER BY person LIMIT ${limit}`
						: sql<AttentionRow>`SELECT person, n, tries FROM attention WHERE person > ${after} ORDER BY person LIMIT ${limit}`
					).pipe(stored),
				done: (rows) =>
					Effect.forEach(
						rows,
						({ person, n, tries }) =>
							Effect.gen(function* () {
								yield* sql`DELETE FROM attention WHERE person = ${person} AND n = ${n}`;

								// Still there only if a hint since made them due again.
								if (tries > 0) {
									yield* sql`UPDATE attention SET tries = 0 WHERE person = ${person}`;
								}
							}),
						{ discard: true },
					).pipe(stored),
				later: (rows) =>
					Effect.forEach(
						rows,
						({ person, at }) =>
							sql`UPDATE attention SET tries = tries + 1, next_at = ${at} WHERE person = ${person}`,
						{ discard: true },
					).pipe(stored),
				soonest: sql<{ readonly at: number | null }>`SELECT MIN(next_at) AS at FROM attention`.pipe(
					Effect.map(([row]) => row?.at ?? null),
					stored,
				),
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
 * How many batches in a row each store's port has refused whole, by the store's host: kept in its
 * object's memory, so a restarted store starts that back-off afresh. Each person's own is on their
 * row (`AttentionRow.tries`).
 */
const failures = new WeakMap<Host["Service"], number>();

/** The people in the batch out with each store's port now, by the store's host. */
const outWith = new WeakMap<Host["Service"], ReadonlySet<string>>();

/** No one: no batch is out. */
const NO_ONE: ReadonlySet<string> = new Set();

/**
 * Inside a move's transaction, after the write it describes: `people` may have a new Your turn, so
 * each is due for the port now, but one it couldn't take, who waits out their back-off, and the
 * store's alarm is set for the soonest of them in the same transaction (`Host.arm`), unless the port
 * refused the last batch whole, whose back-off these wait for too. Nothing, when the store's host
 * gives no port.
 */
export const attentionDue = (
	people: ReadonlyArray<string>,
): Effect.Effect<void, never, AttentionStore | Host> =>
	Effect.gen(function* () {
		if (people.length === 0 || Option.isNone(yield* Effect.serviceOption(Attention))) {
			return;
		}

		const host = yield* Host;
		const due = yield* AttentionStore;
		yield* due.add(people, outWith.get(host) ?? NO_ONE, yield* Clock.currentTimeMillis);

		if (failures.has(host)) {
			return;
		}

		const soonest = yield* due.soonest;

		if (soonest !== null) {
			yield* host.arm(ATTENTION_JOB, soonest);
		}
	});

/**
 * The attention job: hands up to `ATTENTION_BATCH` of the people whose time has come to the port, and
 * forgets each it takes. Each it couldn't take is handed over again 5 to 10 s on, their wait doubling
 * with each time in a row up to five minutes (`retryAfter`), and holds no one else back. It is due
 * again when the soonest of those left is, at once while more than a batch is due, and not until
 * asked once no one is left. A batch the port refuses whole, or doesn't answer for in its time
 * (`ANSWER_MS`), stays as it was, and the store hands nothing over until a back-off of its own, as
 * long, has passed. A store whose host gives no port has nothing to do.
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
		const rows = yield* due.ready(ATTENTION_BATCH, now);

		if (rows.length === 0) {
			return yield* due.soonest;
		}

		const people = rows.map((row) => row.person);
		outWith.set(host, new Set(people));

		// Its answer is read within the effect whose exit this takes, so a port that answers anything
		// without `untaken` is one that died, and the job never dies of it.
		const sent = yield* port.value.publish(people).pipe(
			Effect.timeout(ANSWER_MS),
			Effect.map(({ untaken }) => rows.filter((row) => untaken.includes(row.person))),
			Effect.exit,
		);

		if (Exit.isFailure(sent)) {
			const failed = (failures.get(host) ?? 0) + 1;
			failures.set(host, failed);
			// A port that dies, or answers wrongly, has a fault of its own, for someone to fix; one that
			// refuses is down.
			const log = Cause.hasDies(sent.cause) ? Effect.logError : Effect.logWarning;
			yield* log("The attention port didn't take a batch, so it's tried again", sent.cause).pipe(
				Effect.annotateLogs({
					event: EVENTS.attentionRefused,
					"loopback.people": rows.length,
					"loopback.attempt": failed,
				}),
			);

			return now + (yield* drawRetryAfter(failed));
		}

		failures.delete(host);
		const left = sent.value;
		yield* due.done(rows.filter((row) => !left.includes(row)));

		if (left.length > 0) {
			// One roll for them all, so those on the same try are handed over again in one batch.
			const roll = yield* Random.next;
			yield* due.later(
				left.map(({ person, tries }) => ({ person, at: now + retryAfter(tries + 1, roll) })),
			);
			yield* Effect.logWarning(
				"The attention port couldn't take some of a batch, so they're tried again",
			).pipe(
				Effect.annotateLogs({
					event: EVENTS.attentionRefused,
					"loopback.people": left.length,
					"loopback.attempt": Math.max(...left.map((row) => row.tries + 1)),
				}),
			);
		}

		return yield* due.soonest;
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

		return yield* (yield* AttentionStore).soonest;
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
 * Hands every person due to the port, whether or not their time has come, a batch at a time, as a
 * store does before it erases itself, best effort: its hints would go with its storage. Each person
 * the port takes is forgotten as it takes them, and a batch begins past the last, so one the port
 * couldn't take is passed, not offered again. Answers whether none is left: once `budget` ms have
 * passed with some left, it stops, as it does when a batch begun with less than `PUBLISH_FLOOR_MS`
 * left isn't taken in that floor. Fails as the port refuses a batch, or doesn't take one begun with
 * the floor of its own time left in that time, with it and the rest still due; a port that dies is
 * a defect. Whichever it was, the store erases them with the rest, counting them (`Store.erase`). A
 * store whose host gives no port has nothing to hand over.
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
			// out, not the port. Either way those left are dropped with the store, which the line the
			// erasure writes tells apart by its cause.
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

			// Those it couldn't take stay due, and the next batch begins past them. An answer without
			// `untaken` is a port that died, as it is for the job.
			const { untaken } = answered.value;
			yield* due.done(rows.filter((row) => !untaken.includes(row.person)));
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
