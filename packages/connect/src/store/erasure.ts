import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { CLOSE } from "../contract/index.ts";
import { refusedUntil } from "./ended.ts";
import { carriedBy, close, macTag, Sockets } from "./sockets.ts";
import { change, query, stored } from "./storage.ts";
import { everyTunnelGoes } from "./tunnels.ts";

/**
 * A person's account was deleted. Everything of theirs goes at once but the names of tunnels that are
 * still up, as nothing else knows what is left to remove, and the sign-ins that were ended lately, as
 * their time may run on after this is over. The store then refuses every call, for longer than any token
 * is let in (`refusedUntil`), and once the last of both has gone too there is nothing left of it.
 */

const GONE = "This account was deleted.";

/**
 * What an erased store still has to do: `left` while a tunnel of the person's isn't gone yet. It goes on with
 * that by itself. What it only keeps until its time is up, the mark that refuses every call and the sign-ins
 * that were ended, is no work, and is never `left`.
 */
export interface Erased {
	readonly left: boolean;
}

/** The tables that aren't emptied: each is seen to by itself. Any other is, one added later too. */
const KEPT = new Set(["person", "tunnels", "ended_sign_ins", "effect_sql_migrations"]);

/**
 * Erases the person, in one change. Done twice, it lasts until the later of the two
 * ends. An account that was stopped stays so,
 * as each removal of its tunnels that is still to be tried says whether it is. It answers whether anything
 * is left to do (`Erased`).
 */
export const erase = Effect.fn("Connect.erase")(function* (goodFor: number) {
	const sockets = yield* Sockets;
	const sql = yield* SqlClient.SqlClient;

	yield* change(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			yield* query`
				INSERT INTO person (one, id, erased_until) VALUES (1, '', ${refusedUntil(now, goodFor)})
				ON CONFLICT (one) DO UPDATE SET
					id = '', erased_until = MAX(COALESCE(erased_until, 0), excluded.erased_until)
			`;
			yield* everyTunnelGoes(now);

			const tables = yield* query<{ readonly name: string }>`
				SELECT name FROM sqlite_master
				WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_%' ESCAPE '!'
			`;

			for (const { name } of tables) {
				if (!KEPT.has(name)) {
					yield* stored(sql`DELETE FROM ${sql(name)}`);
				}
			}
		}),
	);

	for (const socket of sockets.open()) {
		const isMac = carriedBy(socket)?.tag.startsWith(macTag("")) === true;
		close(socket, isMac ? CLOSE.removed : CLOSE.left, GONE);
	}

	const tunnels = yield* query`SELECT 1 FROM tunnels LIMIT 1`;

	return { left: tunnels.length > 0 } satisfies Erased;
});

/**
 * When nothing of the store is needed any more, if that is known yet: of one that was erased, or of one
 * that nobody ever registered in, which holds only sign-ins that were ended.
 */
export const spentAt = query<{ readonly at: number | null }>`
	SELECT erased_until AS at FROM person
	WHERE erased_until IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tunnels)
		AND NOT EXISTS (SELECT 1 FROM ended_sign_ins)
	UNION ALL SELECT MAX(until) FROM ended_sign_ins WHERE NOT EXISTS (SELECT 1 FROM person)
`;

/** Whether nothing of the store is needed any more. */
export const isSpent = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis;

	return (yield* spentAt).some(({ at }) => at !== null && at <= now);
});
