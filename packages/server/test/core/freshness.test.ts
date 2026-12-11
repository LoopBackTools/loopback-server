import { Clock, Effect } from "effect";
import { describe, expect, it } from "vitest";
import { signedInRecently } from "../../src/core/inbox.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { callerFor } from "./caller.ts";

/**
 * The core's check of a sign-in's freshness, at its boundary, by a clock held to the millisecond: a
 * sign-in is recent while less than the most age has passed since it, and not once that much has,
 * as hosted's own check (LR-1) counts a sign-in exactly a day old as stale. Every other test of it
 * calls through the core's entry point (groups.test.ts) or the edge (fresh-sign-in.test.ts), whose
 * clocks no test holds.
 */

const DAY = 24 * 60 * 60;

/** A clock that reads `at` (ms) as now, and sleeps as the system's does. */
const clockAt = (at: number): Clock.Clock => {
	const system = Clock.Clock.defaultValue();

	return {
		currentTimeMillisUnsafe: () => at,
		currentTimeMillis: Effect.succeed(at),
		currentTimeNanosUnsafe: () => BigInt(at) * 1_000_000n,
		currentTimeNanos: Effect.succeed(BigInt(at) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => system.monotonicTimeNanosUnsafe(),
		monotonicTimeNanos: system.monotonicTimeNanos,
		sleep: (duration) => system.sleep(duration),
	};
};

describe("a sign-in's freshness", () => {
	it("is recent until the most age has passed since the sign-in, and not once exactly that much has", async () => {
		// Signed in at this second, with a most age of a day: the JWT gate hands the core the instant
		// a day on (jwt.test.ts).
		const signedIn = 1_795_449_163;
		const freshUntil = (signedIn + DAY) * 1000;
		const caller: Caller = { ...callerFor("owner"), freshUntil };

		const recentAt = (now: number) =>
			Effect.runPromise(Effect.provideService(signedInRecently(caller), Clock.Clock, clockAt(now)));

		expect(await recentAt(signedIn * 1000)).toBe(true);
		expect(await recentAt(freshUntil - 1)).toBe(true);
		// Exactly a day on.
		expect(await recentAt(freshUntil)).toBe(false);
		expect(await recentAt(freshUntil + 1)).toBe(false);
	});
});
