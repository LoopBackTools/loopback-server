// The time a test's store reads: the system's, moved on by however much the test says, for that store
// alone, so no test moves another's time.
import { Clock, Effect } from "effect";

const ahead = new Map<string, number>();

/** Moves the time the store at `store` reads on by `millis`. */
export const moveOn = (store: string, millis: number): void => {
	ahead.set(store, (ahead.get(store) ?? 0) + millis);
};

/** The time the store at `store` reads now. */
export const timeOf = (store: string): number => Date.now() + (ahead.get(store) ?? 0);

export const clockFor = (store: string): Clock.Clock => {
	const system = Clock.Clock.defaultValue();
	const millis = () => timeOf(store);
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
