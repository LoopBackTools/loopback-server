// The clock the test Workers' stores read, which a test holds for its own workspace alone.
import { Clock, Duration, Effect, Predicate } from "effect";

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
 * Resolves once `done` holds, looking every few milliseconds on timers of the context that waits:
 * a hold is shared between a test and a store or a room as flags, never as a promise one makes and the
 * other awaits, which the runtime refuses across Durable Objects.
 */
export const until = (done: () => boolean): Promise<void> =>
	done()
		? Promise.resolve()
		: new Promise<void>((resolve) => {
				setTimeout(resolve, 5);
			}).then(() => until(done));

/** A test's hold on the sleeps of a workspace's stores: how long each asked for, and whether they are over. */
interface SleepsHold {
	readonly asked: Array<number>;
	over: boolean;
}

/** The workspaces whose stores' sleeps a test holds, by workspace. */
const sleepsHeld = new Map<string, SleepsHold>();

/**
 * Holds every sleep the stores of `space` begin from here on until the test ends them, however long
 * each asked for: so a test meets the end of a time a store gives something without waiting for it.
 * Answers how long each has asked for, in ms, and what ends them, from when the stores sleep as the
 * system does.
 */
export const holdSleeps = (space: string) => {
	const hold: SleepsHold = { asked: [], over: false };
	sleepsHeld.set(space, hold);

	return {
		asked: hold.asked,
		end: () => {
			hold.over = true;
			sleepsHeld.delete(space);
		},
	};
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
 * Only the time of day is held: elapsed time is the system's, as it was with the global clock faked,
 * and so are sleeps, but while a test holds them (`holdSleeps`).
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
		sleep: (duration) => {
			const hold = space === undefined ? undefined : sleepsHeld.get(space);

			if (hold === undefined) {
				return system.sleep(duration);
			}

			hold.asked.push(Duration.toMillis(duration));

			return Effect.promise(() => until(() => hold.over));
		},
	};
};

/** The clock a test Worker's store reads (`Store.clock`): its workspace's held moment, or the system's. */
export const storeClock = (state: DurableObjectState): Clock.Clock => clockOf(workspaceOf(state));

/** Whether the stores of `space` are held at a moment of a test's. */
export const isHeld = (space: string): boolean => held.has(space);

/** The clock the core reads for a call made for `space` (`Core.clock`): its held moment. */
export const heldClock = (space: string): Clock.Clock => clockOf(space);
