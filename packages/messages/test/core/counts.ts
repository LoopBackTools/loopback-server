// The count port the test Worker's boards are given, which a test gives its own workspace alone, as it
// holds their clock (clock.ts).
import { Effect, Layer, Scheduler } from "effect";
import { ThreadCounts } from "../../src/core/thread-counts.ts";
import type { ThreadCountsRefused } from "../../src/core/thread-counts.ts";
import type { CountedThread } from "../../src/rpc/index.ts";

/** What a test's port does with a batch a board hands it. */
export type Publish = (
	threads: ReadonlyArray<CountedThread>,
) => Effect.Effect<void, ThreadCountsRefused>;

/** Each counting workspace's port, by workspace. */
const ports = new Map<string, Publish>();

/**
 * Gives every board of `space` started from now on a count port, which answers as `publish` does, or
 * takes every batch; and answers the batches it was handed, in order. Given again, the port answers by
 * the new `publish`, on boards already started too.
 */
export const countThreads = (
	space: string,
	publish: Publish = () => Effect.void,
): Array<ReadonlyArray<CountedThread>> => {
	const batches: Array<ReadonlyArray<CountedThread>> = [];

	ports.set(space, (threads) => {
		batches.push(threads);

		return publish(threads);
	});

	return batches;
};

/** How many steps a fiber of a workspace's boards takes before it pauses, by workspace. */
const pauses = new Map<string, number>();

/** Has every fiber of the boards of `space` started from now on pause every `steps` steps. */
export const pauseEvery = (space: string, steps: number): void => {
	pauses.set(space, steps);
};

/** What the boards of `space` are given beside their own: its count port, and how often they pause. */
export const countsFor = (space: string | undefined): Layer.Layer<ThreadCounts> | undefined => {
	const port = portFor(space);
	const steps = pauses.get(space ?? "");

	return steps === undefined
		? port
		: Layer.merge(
				port ?? Layer.succeed(ThreadCounts, ThreadCounts.of({ publish: () => Effect.void })),
				Layer.succeed(Scheduler.MaxOpsBeforeYield, steps),
			);
};

/** The port the boards of `space` are given; none where the test gave none. */
const portFor = (space: string | undefined): Layer.Layer<ThreadCounts> | undefined =>
	space === undefined || !ports.has(space)
		? undefined
		: Layer.succeed(
				ThreadCounts,
				ThreadCounts.of({
					publish: (threads) =>
						Effect.suspend(
							() =>
								ports.get(space)?.(threads) ??
								Effect.die(new Error("The test took its port back.")),
						),
				}),
			);
