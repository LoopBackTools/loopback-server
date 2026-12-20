import { Clock, Effect } from "effect";
import { REFUSED_AT_LEAST, REFUSED_BEYOND } from "../domain/limits.ts";
import { refuse } from "../domain/refusals.ts";
import type { BySignIn } from "./calls.ts";
import { notErased } from "./erased.ts";
import { query } from "./storage.ts";

/**
 * The person's sign-ins that were ended. The last token of one may be good for some minutes yet, so the
 * store refuses whatever comes by it for longer than that, and then forgets it.
 *
 * How many there are has no limit here, as one would let a sign-in that ended back in. Only the deployment
 * says that one ended. Where a person can name one to it, it has to limit how many they name.
 */

/** Whether a person's call may still act at `now`. */
export const isGoodAt = ({ expiresAt }: Pick<BySignIn, "expiresAt">, now: number) =>
	now < expiresAt;

/**
 * Refuses a person's call that isn't good any more: their account was deleted, its sign-in has ended, or its
 * time is over. The last two are refused alike, with nothing to tell them from any other that isn't taken.
 *
 * It was good when it came, but a call is judged when it acts. So this belongs in the change it allows.
 * What is written down of the first two is forgotten only once no call that was let in before may act any
 * more (`ACTS_WITHIN`), so one of them always holds, however long the call was on its way.
 */
export const stillGood = (by: BySignIn) =>
	Effect.gen(function* () {
		yield* notErased;

		if (!isGoodAt(by, yield* Clock.currentTimeMillis)) {
			return yield* refuse("auth.unauthorized");
		}

		const ended = yield* query`SELECT 1 FROM ended_sign_ins WHERE sign_in = ${by.signIn}`;

		return ended.length > 0 ? yield* refuse("auth.unauthorized") : undefined;
	});

/** Until when what comes by a token is refused, where one may still be let in for `goodFor` milliseconds. */
export const refusedUntil = (now: number, goodFor: number) =>
	now + Math.max(goodFor + REFUSED_BEYOND, REFUSED_AT_LEAST);

/** Writes a sign-in down as ended now. Where it was already, the later of the two ends counts. */
export const writeEnded = (signIn: string, goodFor: number) =>
	Effect.flatMap(
		Clock.currentTimeMillis,
		(now) => query`
			INSERT INTO ended_sign_ins (sign_in, until) VALUES (${signIn}, ${refusedUntil(now, goodFor)})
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
