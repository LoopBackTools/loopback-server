import { describe, expect, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { Page } from "../../src/contract/schema.ts";
import { holdWait, WaitUnavailable } from "../../src/core/waiting.ts";
import type { Waiter } from "../../src/core/waiting.ts";
import type { Wait } from "../../src/rpc/index.ts";

/**
 * A held wait whose board goes away under it, on the test's clock: how long it goes on trying, what its
 * caller hears meanwhile, and what it answers in the end. The board is a stand-in, so it is away for
 * exactly as long as a test says.
 */

/** Lets the caller's callback, which answers in the system's time, come back. */
const settling = Effect.promise(
	() =>
		new Promise<void>((resolve) => {
			setTimeout(resolve, 5);
		}),
);

const EMPTY: Page = { entries: [], threads: [], head: 7, more: false };

/** What the board answers a look once something has come: here, that the wait was replaced. */
const CAME: Page = { ...EMPTY, head: 8, replaced: true };

/** A board whose waits a test drops and refuses, and a caller it lets go, in the test's seconds. */
const leavingBoard = (budgetMs = 49_000) => {
	const heard: Array<number> = [];
	let second = 0;
	let isAway = false;
	let hasGone = false;
	let came = false;
	let opens = 0;
	let looks = 0;
	let dropped = Deferred.makeUnsafe<"wake" | "closed">();

	const wait: Wait = {
		budgetMs,
		keepAliveMs: 20_000,
		progress: async () => {
			if (hasGone) {
				throw new Error("The caller has gone.");
			}

			heard.push(second);
		},
	};

	const open = Effect.suspend(() => {
		opens += 1;

		if (isAway) {
			return Effect.fail(new WaitUnavailable({ cause: "Network connection lost." }));
		}

		if (came) {
			return Effect.succeed<Waiter>({ next: Effect.succeed("wake"), ping: Effect.void });
		}

		dropped = Deferred.makeUnsafe<"wake" | "closed">();

		return Effect.succeed<Waiter>({ next: Deferred.await(dropped), ping: Effect.void });
	});

	const look = Effect.sync(() => {
		looks += 1;

		return came ? CAME : EMPTY;
	});

	return {
		held: holdWait(wait, { open, look, ended: look, after: 7 }),
		/** The board goes away, dropping the wait. */
		leave: Effect.suspend(() => {
			isAway = true;

			return Deferred.succeed(dropped, "closed");
		}),
		/** The board is back, with something the wait waits for. */
		comeBack: () => {
			isAway = false;
			came = true;
		},
		go: () => {
			hasGone = true;
		},
		/** Lets `seconds` go by, one at a time. */
		pass: (seconds: number) =>
			Effect.gen(function* () {
				for (let gone = 0; gone < seconds; gone += 1) {
					second += 1;
					yield* TestClock.adjust(Duration.seconds(1));
					yield* settling;
				}
			}),
		heard,
		now: () => second,
		opens: () => opens,
		looks: () => looks,
	};
};

describe("a held wait whose board goes away", { timeout: 30_000 }, () => {
	it.effect("answers what came once the board is back, telling its caller before each try", () =>
		Effect.gen(function* () {
			const board = leavingBoard();
			const held = yield* Effect.forkChild(board.held);
			yield* settling;

			yield* board.leave;
			yield* board.pass(40);
			expect(held.pollUnsafe()).toBeUndefined();
			// As often as it tried to open the board again, and no more than a pause apart.
			expect(board.heard.length).toBeGreaterThanOrEqual(board.opens());

			for (const [index, at] of board.heard.entries()) {
				expect(at - (board.heard[index - 1] ?? 0)).toBeLessThanOrEqual(8);
			}

			board.comeBack();
			yield* board.pass(8);

			expect(yield* Fiber.join(held)).toEqual(CAME);
		}),
	);

	it.effect("answers nothing once its time runs out, without asking a board that is away", () =>
		Effect.gen(function* () {
			// In the system's time, as a wait counts its budget.
			const board = leavingBoard(1000);
			const held = yield* Effect.forkChild(board.held);
			yield* settling;

			yield* board.leave;
			yield* board.pass(3);
			expect(held.pollUnsafe()).toBeUndefined();

			yield* Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						setTimeout(resolve, 1000);
					}),
			);

			const tried = board.opens();
			yield* board.pass(8);

			expect(yield* Fiber.join(held)).toEqual(EMPTY);
			expect(board.opens()).toBe(tried);
			expect(board.looks()).toBe(0);
		}),
	);

	it.effect("stops trying once its caller has gone", () =>
		Effect.gen(function* () {
			const board = leavingBoard();
			const held = yield* Effect.forkChild(board.held);
			yield* settling;

			yield* board.leave;
			yield* board.pass(10);
			board.go();
			const tried = board.opens();
			yield* board.pass(8);

			expect(yield* Fiber.join(held)).toEqual(EMPTY);
			expect(board.opens()).toBe(tried);
			expect(board.looks()).toBe(0);
		}),
	);
});
