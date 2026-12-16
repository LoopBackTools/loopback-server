// The count port the test Worker's boards are given, which a test gives its own workspace alone, as it
// holds their clock (clock.ts).
import { Effect, Layer } from "effect";
import { ThreadCounts } from "../../src/core/thread-counts.ts";
import type { ThreadsPublished } from "../../src/core/thread-counts.ts";
import type { CountedThread } from "../../src/rpc/index.ts";

/** What a test's port does with a batch a board hands it. */
export type Publish = (threads: ReadonlyArray<CountedThread>) => Promise<ThreadsPublished>;

/** Each counting workspace's port, by workspace. */
const ports = new Map<string, Publish>();

/**
 * Gives every board of `space` started from now on a count port, which answers as `publish` does, or
 * takes every batch; and answers the batches it was handed, in order. Given again, the port answers by
 * the new `publish`, on boards already started too.
 */
export const countThreads = (
	space: string,
	publish: Publish = async () => ({ taken: true }),
): Array<ReadonlyArray<CountedThread>> => {
	const batches: Array<ReadonlyArray<CountedThread>> = [];

	ports.set(space, async (threads) => {
		batches.push(threads);

		return publish(threads);
	});

	return batches;
};

/** The port the boards of `space` are given; none where the test gave none. */
export const countsFor = (space: string | undefined): Layer.Layer<ThreadCounts> | undefined =>
	space === undefined || !ports.has(space)
		? undefined
		: Layer.succeed(
				ThreadCounts,
				ThreadCounts.of({
					publish: (threads) =>
						Effect.promise(async () => {
							const publish = ports.get(space);

							if (publish === undefined) {
								throw new Error("The test took its port back.");
							}

							return publish(threads);
						}),
				}),
			);
