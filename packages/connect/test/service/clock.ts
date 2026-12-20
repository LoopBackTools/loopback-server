// The time a test's store reads, and that calls to it are judged by before it: the system's, moved on by
// however much the test says, for that store alone, so no test moves another's time.
import { Clock, Effect } from "effect";

const ahead = new Map<string, number>();
const late = new Map<string, number>();

/** Moves the time on by `millis`, for the store at `store` and for whoever calls it. */
export const moveOn = (store: string, millis: number): void => {
	ahead.set(store, (ahead.get(store) ?? 0) + millis);
};

/** Has the store at `store` come to what it is asked from now on `millis` after it was asked. */
export const comesLate = (store: string, millis: number): void => {
	late.set(store, (late.get(store) ?? 0) + millis);
};

/** The time it is now for whoever calls the store at `store`. */
export const askedAt = (store: string): number => Date.now() + (ahead.get(store) ?? 0);

/** The time the store at `store` reads now. */
export const timeOf = (store: string): number => askedAt(store) + (late.get(store) ?? 0);

/** A clock that reads `now`. */
export const clockOf = (millis: () => number): Clock.Clock => {
	const system = Clock.Clock.defaultValue();
	const nanos = () => BigInt(millis()) * 1_000_000n;

	return {
		currentTimeMillisUnsafe: millis,
		currentTimeMillis: Effect.sync(millis),
		currentTimeNanosUnsafe: nanos,
		currentTimeNanos: Effect.sync(nanos),
		monotonicTimeNanosUnsafe: () => system.monotonicTimeNanosUnsafe(),
		monotonicTimeNanos: system.monotonicTimeNanos,
		sleep: (duration) => system.sleep(duration),
	};
};
