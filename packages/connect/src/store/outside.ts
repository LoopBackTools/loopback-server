import { Effect } from "effect";
import { EVENTS } from "../log/index.ts";
import type { Event } from "../log/index.ts";

/** How the store asks something of what a deployment gave it, and how it tries again. */

const SECOND = 1000;
const HOUR = 3_600_000;

/** How long one call may take before it counts as unavailable. */
const ANSWERS_WITHIN = 30 * SECOND;

/** How long to wait after a try that came to nothing: 1, 5 and 25 seconds, and on to an hour. */
export const waitAfter = (tries: number) => Math.min(SECOND * 5 ** Math.min(tries, 9), HOUR);

/** A port's calls, by what is logged when one dies. */
const DIED = {
	tunnels: ["A call to the tunnels died", EVENTS.tunnelDied],
	phone: ["A call to the phone died", EVENTS.phoneDied],
} as const satisfies Record<string, readonly [string, Event]>;

/**
 * One call to a port, which always comes to an answer. One that breaks or never ends counts as
 * `unavailable`, so it never holds up the rest of what the store has to do.
 */
export const outside = <A, E, U>(
	port: keyof typeof DIED,
	call: Effect.Effect<A, E>,
	unavailable: () => U,
): Effect.Effect<A, E | U> => {
	const [words, event] = DIED[port];

	return call.pipe(
		Effect.timeoutOrElse({
			duration: ANSWERS_WITHIN,
			orElse: () => Effect.fail(unavailable()),
		}),
		Effect.catchDefect((defect) =>
			Effect.logError(words, defect).pipe(
				Effect.annotateLogs({ event }),
				Effect.andThen(Effect.fail(unavailable())),
			),
		),
	);
};
