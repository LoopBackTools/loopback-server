import { Clock, Context, Effect } from "effect";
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
 * How long after it was last looked at a thing under way is due again, if the store hasn't heard what came
 * of it. That is only where its object stopped meanwhile, as each call ends well before.
 */
const LOST_AFTER = 2 * ANSWERS_WITHIN;

/**
 * The calls to a port that are under way. The platform runs one alarm of a store at a time, so an alarm
 * that waited for a port would hold up all else that comes due meanwhile, such as cutting off a Mac that
 * was just removed. It starts each call instead. What came of one is written down as it ends, and the alarm
 * set for what is due then.
 */
export class UnderWay extends Context.Service<
	UnderWay,
	{
		/** What has a call under way, each by a name of its own. It is forgotten with the calls themselves. */
		readonly names: Set<string>;
		/** Runs work in the store that nobody waits for. Its object stays until that ends (`waitUntil`). */
		readonly start: (work: Effect.Effect<void>) => void;
	}
>()("loopback/connect/UnderWay") {}

/**
 * Starts `work`, which calls a port, unless what goes by this name is under way: two at once could come in
 * the other order. If something else was wanted meanwhile, that is due still once it ends.
 */
export const start = <R>(name: string, work: Effect.Effect<void, never, R>) =>
	Effect.gen(function* () {
		const { names, start: run } = yield* UnderWay;

		if (names.has(name)) {
			return;
		}

		const context = yield* Effect.context<R>();
		names.add(name);

		run(
			work.pipe(
				Effect.ensuring(
					Effect.sync(() => {
						names.delete(name);
					}),
				),
				Effect.provide(context),
			),
		);
	});

/**
 * When each of these is due. One that is under way isn't until that ends, whatever was written of it
 * meanwhile. But it has a time all the same, or nothing would wake the store if its object stopped.
 */
export const dueOnceDone = (
	rows: ReadonlyArray<{ readonly name: string; readonly at: number }>,
): Effect.Effect<ReadonlyArray<{ readonly at: number | null }>, never, UnderWay> =>
	Effect.gen(function* () {
		const { names } = yield* UnderWay;
		const now = yield* Clock.currentTimeMillis;

		return rows.map(({ name, at }) => ({ at: names.has(name) ? now + LOST_AFTER : at }));
	});

/**
 * One call to a port, which always comes to an answer. One that breaks or never ends counts as
 * `unavailable`, and is tried again as any other is.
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
