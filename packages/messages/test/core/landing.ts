// Calls a test lands inside a workspace directory's own call, at a set moment of it, so another call
// comes between two steps of a wait's without a race: run once, the next time the directory reaches
// the moment, then let go. Kept here, as the held clock is (`clock.ts`), so the test Worker's
// Directory (worker.ts) and the tests read the same.

/** The moments of a directory's calls a test can land another call at. */
export type Moment = "before waitingOn" | "after cancelled" | "after reached" | "before opened";

/** What runs at each moment, by the workspace whose directory reaches it. */
const landing = new Map<string, () => Promise<void>>();

const keyOf = (space: string, moment: Moment) => JSON.stringify([space, moment]);

/** Runs `run` once, the next time the directory of the workspace `space` reaches `moment`. */
export const landAt = (space: string, moment: Moment, run: () => Promise<void>): void => {
	landing.set(keyOf(space, moment), run);
};

/**
 * Runs what a test landed at `moment` in the directory of the workspace `space`, if anything, and
 * lets it go. None for a directory reached by an id with no name, which no test reaches.
 */
export const reach = async (space: string | undefined, moment: Moment): Promise<void> => {
	if (space === undefined) {
		return;
	}

	const key = keyOf(space, moment);
	const run = landing.get(key);

	if (run !== undefined) {
		landing.delete(key);
		await run();
	}
};

/**
 * Holds the directory of the workspace `space` at `moment`, the next time it reaches it, as a slow
 * directory would hold a board's call, until the test lets it go: `held` answers whether it is held
 * there now, and `letGo` lets it go on.
 */
export const hangAt = (space: string, moment: Moment) => {
	const gate = Promise.withResolvers<void>();
	let held = false;

	landAt(space, moment, async () => {
		held = true;
		await gate.promise;
	});

	return { held: () => held, letGo: () => gate.resolve() };
};
