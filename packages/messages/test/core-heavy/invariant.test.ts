import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect } from "effect";
import { DRIVER_010, EXAMPLES, play, Sequence } from "./model.ts";

/**
 * The invariant of what a name is owed, as a property (the design's T9; ./model.ts): the scenarios
 * the reviews raised, and sequences of calls and client faults drawn from a fixed seed, a fixed number
 * of them, each played on a board of its own by agents following the moves the answers name, none
 * breaking any of the five invariants.
 */

/** How many sequences a run draws, and the seed it draws them from: fixed, so a run is repeatable. */
const RUNS = 40;
const SEED = 20_261_210;

describe("what a name is owed, over every sequence of calls and faults", () => {
	it.live(
		"breaks none of the five invariants, on the reviews' scenarios or on any sequence drawn",
		() =>
			Effect.gen(function* () {
				const drawn = yield* Arbitrary.sampleEffect(Arbitrary.schema(Sequence), {
					seed: SEED,
					count: RUNS,
				});

				const sequences = [
					...EXAMPLES,
					...drawn.map((sequence, index) => ({ scenario: `drawn ${index}`, sequence })),
				];

				const failures: Array<unknown> = [];

				for (const { scenario, sequence } of sequences) {
					const played = yield* play(DRIVER_010, sequence);

					if (played.broken.length > 0) {
						failures.push({ scenario, broken: played.broken, sequence });
					}
				}

				expect(failures).toEqual([]);
			}),
	);
});
