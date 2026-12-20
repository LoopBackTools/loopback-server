// How long a store waits for what a deployment gave it.
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { outside } from "../../src/store/outside.ts";

const never = Effect.promise(async () => Promise.withResolvers<void>().promise);

describe("a call to a port that never answers", () => {
	it("counts as unavailable after 30 seconds, and not before", async () => {
		const came = await Effect.runPromise(
			Effect.gen(function* () {
				const calling = yield* Effect.forkChild(
					Effect.flip(outside("tunnels", never, () => "unavailable")),
				);

				yield* TestClock.adjust(29_999);
				const before = calling.pollUnsafe();
				yield* TestClock.adjust(1);

				return [before, yield* Fiber.join(calling)];
			}).pipe(Effect.provide(TestClock.layer())),
		);

		expect(came).toEqual([undefined, "unavailable"]);
	});
});
