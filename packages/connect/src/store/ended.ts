import { Clock, Effect } from "effect";
import { ENDED_KEPT } from "../domain/limits.ts";
import { refuse } from "../domain/refusals.ts";
import { query } from "./storage.ts";

/**
 * The person's sign-ins that were ended. The last token of one may be good for some minutes yet, so the
 * store refuses whatever comes by it for longer than that, and then forgets it.
 *
 * How many there are has no limit here. Only the deployment ever says that one ended, once for each that
 * it had let in, and nothing a caller sends writes one. So a limit would only let one of them back in.
 */

/**
 * Refuses a sign-in that was ended, with nothing to tell it from any other that isn't taken. It belongs in
 * the change it allows. One that is still written down is refused, whatever the clock says by now.
 */
export const notEnded = (signIn: string) =>
	Effect.gen(function* () {
		const ended = yield* query`SELECT 1 FROM ended_sign_ins WHERE sign_in = ${signIn}`;

		return ended.length > 0 ? yield* refuse("auth.unauthorized") : undefined;
	});

/** Writes a sign-in down as ended now. Where it was already, the later of the two counts. */
export const writeEnded = (signIn: string) =>
	Effect.flatMap(
		Clock.currentTimeMillis,
		(now) => query`
			INSERT INTO ended_sign_ins (sign_in, until) VALUES (${signIn}, ${now + ENDED_KEPT})
			ON CONFLICT (sign_in) DO UPDATE SET until = MAX(until, excluded.until)
		`,
	);

/**
 * When the next is to be forgotten. In a store that is nobody's they are all there is, and go with it
 * (`spentAt`).
 */
export const endedNext = query<{ readonly at: number | null }>`
	SELECT MIN(until) AS at FROM ended_sign_ins WHERE EXISTS (SELECT 1 FROM person)
`;

/** Forgets each whose time is up. */
export const forgetEnded = (now: number) => query`
	DELETE FROM ended_sign_ins WHERE until <= ${now} AND EXISTS (SELECT 1 FROM person)
`;
