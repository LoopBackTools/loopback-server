import { Clock, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { REMOVAL_KEPT, TUNNEL_RESTS_AFTER } from "../domain/limits.ts";
import { forgetOldMacs } from "./devices.ts";
import { endedNext, forgetEnded } from "./ended.ts";
import { spentAt } from "./erasure.ts";
import { forgetOldNonces } from "./macs.ts";
import { forgetOldAsks, letSignersGo } from "./removals.ts";
import type { Sockets } from "./sockets.ts";
import { query } from "./storage.ts";
import { forgetOldChanges, runTunnels } from "./tunnels.ts";
import type { OurTunnels } from "./tunnels.ts";
import { cutOffLate, unansweredNext } from "./unanswered.ts";
import { forgetOldNews, runWaiting } from "./waiting.ts";
import type { PersonsPhone } from "./waiting.ts";
import { endWindows } from "./windows.ts";

/** What the store does by itself, all on its one alarm, set for the earliest of it. */

type Needs = SqlClient.SqlClient | Sockets | OurTunnels | PersonsPhone;

/** When something is next to be done, if ever, in milliseconds. */
type Next = Effect.Effect<
	ReadonlyArray<{ readonly at: number | null }>,
	never,
	SqlClient.SqlClient
>;

/** One kind of thing to do. */
interface Work {
	readonly next: Next;
	/**
	 * Does all of it whose time had come by `now`. Nothing it leaves may still be due then, or the alarm
	 * would run again at once, and go on so: what couldn't be done is put off.
	 */
	readonly run: (now: number) => Effect.Effect<unknown, never, Needs>;
}

/** Every kind there is. A test runs each (`due.test.ts`), and a new one can't be added without its own. */
export const DUE = {
	windows: {
		next: query`SELECT MIN(closes_at) AS at FROM windows`,
		run: endWindows,
	},
	removals: {
		next: query`
			SELECT MIN(at) AS at FROM (
				SELECT MIN(answered_at) + ${REMOVAL_KEPT} AS at FROM orders
				UNION ALL SELECT MIN(until) FROM asks WHERE ask NOT IN (SELECT ask FROM orders)
			)
		`,
		run: (now) =>
			Effect.all([
				query`DELETE FROM orders WHERE answered_at <= ${now - REMOVAL_KEPT}`,
				// After those, as a number is kept for as long as an order of it is.
				forgetOldAsks(now),
				letSignersGo(),
			]),
	},
	unanswered: {
		next: unansweredNext,
		run: cutOffLate,
	},
	tunnels: {
		next: query`
			SELECT MIN(at) AS at FROM (
				SELECT MIN(due_at) AS at FROM tunnels
				UNION ALL SELECT MIN(used_at) + ${TUNNEL_RESTS_AFTER} FROM tunnels WHERE wanted = 'up'
			)
		`,
		run: runTunnels,
	},
	waiting: {
		next: query`SELECT MIN(due_at) AS at FROM waiting`,
		run: runWaiting,
	},
	signIns: {
		next: endedNext,
		run: forgetEnded,
	},
	erasure: {
		next: spentAt,
		// The store itself does it, as nothing can be asked of its tables after (`alarm`).
		run: () => Effect.void,
	},
} as const satisfies Record<string, Work>;

const ALL: ReadonlyArray<Work> = Object.values(DUE);

/** When the store next has something to do, if ever, in milliseconds. */
export const nextDue = () =>
	Effect.map(
		Effect.forEach(ALL, ({ next }) => next),
		(found) => {
			const times = found.flat().flatMap(({ at }) => at ?? []);

			return times.length === 0 ? undefined : Math.min(...times);
		},
	);

/**
 * Forgets what is kept of calls for a while alone, as limits are counted from it and no call is taken
 * twice. It names the Macs that made them, and one that was removed stays in none of it. Whatever reads
 * it forgets what is too old first, so nothing waits for this, and it has no time of its own: it goes
 * with whatever is done next.
 */
const forgetOldCalls = (now: number) =>
	Effect.all([forgetOldNews(now), forgetOldMacs(now), forgetOldChanges(now), forgetOldNonces(now)]);

/** Does everything whose time has come. Each kind goes at its own pace, and holds up no other. */
export const runDue = () =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;

		yield* forgetOldCalls(now);
		yield* Effect.forEach(ALL, ({ run }) => run(now), {
			concurrency: "unbounded",
			discard: true,
		});
	});
