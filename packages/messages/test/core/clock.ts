// The clock the test Worker's boards read, which a test holds for its own workspace alone.
import { Clock, Duration, Effect, Predicate } from "effect";

/**
 * The moments tests hold workspaces' boards at (ms since the epoch), by workspace. A board of the test
 * Worker reads its workspace's here, through its clock seam (`clockHook`), and the system's clock
 * while its workspace isn't held. Each test holds only the fresh workspace it made, so a test body
 * left running past its timeout moves no other test's time, as faking the global clock would. Kept
 * here, not in the board, so a board evicted and started again reads the same moment. The server's
 * test clock is the model (packages/server/test/core/clock.ts).
 */
const held = new Map<string, number>();

/** Holds every board of `space` at `at` (ms), until the test holds it at another moment. */
export const holdWorkspace = (space: string, at: number): void => {
	held.set(space, at);
};

/**
 * The workspace a board belongs to, from the name it was reached by: `[workspace, board]`
 * (`boardName`). None for a board reached by an id with no name, which no test that holds a clock
 * reaches.
 */
const workspaceOf = (state: DurableObjectState): string | undefined => {
	const name = state.id.name;

	if (name === undefined || !name.startsWith("[")) {
		return undefined;
	}

	const parsed: unknown = JSON.parse(name);

	return Array.isArray(parsed) && Predicate.isString(parsed[0]) ? parsed[0] : undefined;
};

/** The workspaces whose boards' alarms only a test runs (`holdAlarms`). */
const alarmsHeld = new Set<string>();

/**
 * Leaves every board of `space`'s alarm for the test to run (`runAlarm`), never the runtime: a board
 * whose clock is held in the past sets its alarm for a moment already past, which the runtime would
 * fire by itself at once, in the middle of the test. Holds the boards started from now on.
 */
export const holdAlarms = (space: string): void => {
	alarmsHeld.add(space);
};

/** How far ahead a held board's alarm is set: past the end of any test. */
const HELD_ALARM_MS = 86_400_000;

/**
 * Holds the alarm of a test Worker's board, as it starts, if its workspace's are held (`holdAlarms`):
 * whatever moment the board sets it for, it is set a day on, so the runtime never fires it by itself
 * and it runs only when the test runs it. Its storage is the board's own, whose alarm the board sets
 * through it. Call it before the board starts, which may set it.
 */
export const holdingAlarms = (state: DurableObjectState): void => {
	const space = workspaceOf(state);

	if (space === undefined || !alarmsHeld.has(space)) {
		return;
	}

	const { storage } = state;
	const set = storage.setAlarm.bind(storage);

	storage.setAlarm = async (_at, options) => set(Date.now() + HELD_ALARM_MS, options);
};

/** The workspaces whose boards' sleeps end at once (`hurrySleeps`). */
const hurried = new Set<string>();

/** Ends every sleep of `space`'s boards at once, so a test meets a timeout without waiting it out. */
export const hurrySleeps = (space: string): void => {
	hurried.add(space);
};

/**
 * The clock a test Worker's board reads (`clockHook`): its workspace's held moment, or the system's
 * while it isn't held. Only the time of day is held: sleeps and elapsed time are the system's, but
 * where the test ends its workspace's sleeps at once (`hurrySleeps`).
 */
export const boardClock = (state: DurableObjectState): Clock.Clock => {
	const space = workspaceOf(state);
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
		sleep: (duration) =>
			system.sleep(space !== undefined && hurried.has(space) ? Duration.zero : duration),
	};
};
