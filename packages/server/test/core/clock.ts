// The clock the test Workers' stores read, which a test holds for its own workspace alone.
import { Clock, Effect, Predicate } from "effect";

/**
 * The moments tests hold workspaces' stores at (ms since the epoch), by workspace. A store of a test
 * Worker reads its workspace's here, through its clock seam (`Store.clock`), and the system's clock
 * while its workspace isn't held. Each test holds only the fresh workspace it made, so a test body
 * left running past its timeout moves no other test's time, as one faking the global clock did. Kept
 * here, not in the store, so a store evicted and started again reads the same moment.
 */
const held = new Map<string, number>();

/** Holds every store of `space` at `at` (ms), until the test holds it at another moment or lets go. */
export const holdWorkspace = (space: string, at: number): void => {
	held.set(space, at);
};

/** Lets every store of `space` read the system's clock again. */
export const releaseWorkspace = (space: string): void => {
	held.delete(space);
};

/** The moment `space`'s stores are held at (ms). Throws if they aren't held. */
export const heldAt = (space: string): number => {
	const at = held.get(space);

	if (at === undefined) {
		throw new Error(`The stores of ${space} aren't held.`);
	}

	return at;
};

/**
 * The workspace a store belongs to, from the name it was reached by: a workspace's store is named by
 * the workspace, a person's by `[workspace, person]` (`personName`). None for a store first reached by
 * its ref, which no test that holds a clock does.
 */
const workspaceOf = (state: DurableObjectState): string | undefined => {
	const name = state.id.name;

	if (name === undefined || !name.startsWith("[")) {
		return name;
	}

	const parsed: unknown = JSON.parse(name);

	return Array.isArray(parsed) && Predicate.isString(parsed[0]) ? parsed[0] : undefined;
};

/**
 * The clock of `space`: its held moment, or the system's while it isn't held, or `space` is none.
 * Only the time of day is held: sleeps and elapsed time are the system's, as they were with the
 * global clock faked.
 */
const clockOf = (space: string | undefined): Clock.Clock => {
	const system = Clock.Clock.defaultValue();
	const at = () => (space === undefined ? undefined : held.get(space));
	const millis = () => at() ?? system.currentTimeMillisUnsafe();

	const nanos = () => {
		const moment = at();

		return moment === undefined ? system.currentTimeNanosUnsafe() : BigInt(moment) * 1_000_000n;
	};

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

/** The clock a test Worker's store reads (`Store.clock`): its workspace's held moment, or the system's. */
export const storeClock = (state: DurableObjectState): Clock.Clock => clockOf(workspaceOf(state));

/** Whether the stores of `space` are held at a moment of a test's. */
export const isHeld = (space: string): boolean => held.has(space);

/** The clock the core reads for a call made for `space` (`Core.clock`): its held moment. */
export const heldClock = (space: string): Clock.Clock => clockOf(space);
