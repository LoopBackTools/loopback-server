import { Clock, Effect } from "effect";
import { REMOVAL_KEPT, TUNNEL_RESTS_AFTER } from "../domain/limits.ts";
import { query } from "./storage.ts";
import { runTunnels } from "./tunnels.ts";
import { endWindows } from "./windows.ts";

/** What the store does by itself, all on its one alarm, set for the earliest of it. */

/** When the store next has something to do, if ever, in milliseconds. */
export const nextDue = () =>
	Effect.map(
		query<{ readonly at: number | null }>`
			SELECT MIN(at) AS at FROM (
				SELECT MIN(closes_at) AS at FROM windows
				UNION ALL SELECT MIN(answered_at) + ${REMOVAL_KEPT} FROM orders
				UNION ALL SELECT MIN(due_at) FROM tunnels
				UNION ALL SELECT MIN(used_at) + ${TUNNEL_RESTS_AFTER} FROM tunnels WHERE wanted = 'up'
			)
		`,
		([row]) => row?.at ?? undefined,
	);

/** Does everything whose time has come. */
export const runDue = () =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;

		yield* endWindows(now);
		yield* query`DELETE FROM orders WHERE answered_at <= ${now - REMOVAL_KEPT}`;
		yield* runTunnels;
	});
