// The tail of the edge's test Worker in the `upload-workers` project (vitest.config.ts, `core-tail`):
// how each call to a core, and to a person's store's rooms, ended, as Workers Logs records it in
// production.
import { env } from "cloudflare:workers";

/** How one of the core's calls ended, as its tail tells it. */
export interface Ended {
	readonly method: string;
	readonly outcome: string;
	readonly exceptions: ReadonlyArray<string>;
}

/** The Worker that keeps how each of the core's calls ended, which only this file's project binds. */
export const coreTail = () => {
	const tail = env.CORE_TAIL;

	if (tail === undefined) {
		throw new Error("Only the upload-workers project binds CORE_TAIL (vitest.config.ts).");
	}

	return tail;
};

/**
 * The calls to `method` the core ended since the tail was last cleared, once at least one has: a
 * call's tail is handed over only once it has ended, so it is polled for, for 5 s at most. The tail
 * is cleared after.
 */
export const endedOnce = async (method: string): Promise<ReadonlyArray<Ended>> => {
	let ended: Array<Ended> = [];

	for (let tries = 0; tries < 100 && !ended.some((call) => call.method === method); tries++) {
		// oxlint-disable-next-line no-await-in-loop -- polled one read after another until the tail has arrived
		await scheduler.wait(tries === 0 ? 0 : 50);
		// oxlint-disable-next-line no-await-in-loop -- as above
		ended = await (await coreTail().fetch("http://core-tail/")).json();
	}

	await coreTail().fetch("http://core-tail/?clear");
	const calls = ended.filter((call) => call.method === method);

	if (calls.length === 0) {
		throw new Error(`No call to ${method} ended within 5 s.`);
	}

	return calls;
};
