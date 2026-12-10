// What 0.9.1's core heard from this code's boards (worker.ts, `MessagesCore091Over010`), kept here, by
// workspace, so a test reads back every answer a board gave it, as the Worker and the tests share this
// module, as they share the held clock (test/core/clock.ts).

/** One call 0.9.1's core made to a board of this code's, and the board's answer, as it crossed. */
export interface Recorded {
	readonly operation: string;
	readonly answer: unknown;
}

const recorded = new Map<string, Array<Recorded>>();

/** Keeps a board's answer to 0.9.1's core, for the workspace `space`. */
export const record = (space: string, call: Recorded): void => {
	recorded.set(space, [...(recorded.get(space) ?? []), call]);
};

/** Every answer this code's boards in `space` gave 0.9.1's core, in order. */
export const recordedIn = (space: string): ReadonlyArray<Recorded> => recorded.get(space) ?? [];
