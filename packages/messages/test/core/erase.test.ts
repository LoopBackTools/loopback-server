import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { REVISION } from "../../src/contract/schema.ts";
import { decodeExit } from "../../src/core/rpc.ts";
import { rowsOf, stubOf } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { pauseEvery } from "./counts.ts";
import { boardIn, boardsVia, callerIn, freshSpace, postVia, tokenVia } from "./messages.ts";

/**
 * A board, or a workspace's directory, erased while calls are under way in it. What a call is doing
 * may be paused anywhere, and what is paused can't go on while the store takes no calls, so whatever
 * the store waits for in there must not wait on anything that began outside.
 */

const run = Effect.runPromise;

const DAY = 24 * 60 * 60_000;

/** How often a board's fibers pause, in steps, each at other places. */
const PAUSES = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89];

/** Far less than the 30 seconds the platform waits for a store that takes no calls. */
const AT_ONCE_MS = 5000;

const directoryOf = (space: string) => exports.Directory.getByName(space);

/** How a promise came out, and how long it took. */
const timed = async (doing: Promise<unknown>) => {
	const from = Date.now();

	try {
		await doing;

		return { how: "done", ms: Date.now() - from };
	} catch (error) {
		return { how: `refused: ${String(error)}`, ms: Date.now() - from };
	}
};

/** Calls `ask` again as soon as it answers, `at` times side by side, until let go. */
const busyWith = (ask: () => Promise<void>, at: number) => {
	const state = { on: true, answered: 0 };

	const going = Array.from({ length: at }, async () => {
		while (state.on) {
			/* oxlint-disable no-await-in-loop -- one call after another */
			try {
				await ask();
			} catch {
				// One refused at once, over and over, would leave the test's own time limit no turn.
				await scheduler.wait(1);
			}
			/* oxlint-enable no-await-in-loop */

			state.answered += 1;
		}
	});

	return {
		answered: () => state.answered,
		end: async () => {
			state.on = false;
			await Promise.all(going);
		},
	};
};

describe("a board erased while calls are under way in it", () => {
	it("ends them before it stops taking calls, however often they pause, and is left empty", async () => {
		const wrong: Array<unknown> = [];

		for (const pause of PAUSES) {
			/* oxlint-disable no-await-in-loop -- one board after another, each beside its own calls */
			const space = freshSpace();
			pauseEvery(space, pause);
			const ada = callerIn(space);
			const board = boardIn(space, "erasing");
			const as = await run(tokenVia(ada, "erasing", "writer"));
			await run(postVia(ada, { as, text: "One" }));
			const stub = stubOf(board);

			const busy = busyWith(async () => {
				await stub.call("read", {}, board);
			}, 4);

			const { how, ms } = await timed(stub.erase());
			await busy.end();

			if (how !== "done" || ms > AT_ONCE_MS) {
				wrong.push({ pause, how, ms });
				break;
			}

			expect(await run(rowsOf(board, "entries"))).toEqual([]);
			/* oxlint-enable no-await-in-loop */
		}

		expect(wrong).toEqual([]);
	}, 170_000);

	it("sets no alarm once it is empty, though its alarm was running as the erasure began", async () => {
		const space = freshSpace();
		const stub = stubOf(boardIn(space, "erasing"));
		await run(tokenVia(callerIn(space), "erasing", "writer"));

		await runInDurableObject(stub, async (board) => {
			await Promise.all([board.alarm(), board.erase(), board.alarm()]);
		});

		const alarm = () => runInDurableObject(stub, (_board, state) => state.storage.getAlarm());
		expect(await alarm()).toBeNull();
		holdWorkspace(space, Date.now() + DAY);

		expect(await runDurableObjectAlarm(stub)).toBe(false);
		expect(await alarm()).toBeNull();
	});
});

describe("a directory erased while calls are under way in it", () => {
	it("ends them before it stops taking calls, and is left empty", async () => {
		const slow: Array<number> = [];

		for (let nth = 0; nth < 30; nth += 1) {
			/* oxlint-disable no-await-in-loop -- one directory after another, each beside its own calls */
			const stub = directoryOf(freshSpace());
			const calling = { revision: REVISION };
			await stub.call("opened", { board: "one", at: 1 }, calling);

			const busy = busyWith(async () => {
				await stub.call("known", undefined, calling);
			}, 20);

			const { how, ms } = await timed(stub.erase());
			await busy.end();

			expect(how).toBe("done");
			slow.push(ms);
			expect(decodeExit(await stub.call("known", undefined, calling))).toMatchObject({ value: [] });
			/* oxlint-enable no-await-in-loop */
		}

		expect(Math.max(...slow)).toBeLessThan(AT_ONCE_MS);
	}, 170_000);

	it("refuses a call that reaches it meanwhile as one to make again, which then finds it empty", async () => {
		const space = freshSpace();
		const ada = callerIn(space);
		const as = await run(tokenVia(ada, "erasing", "writer"));
		await run(postVia(ada, { as, text: "One" }));

		// The core makes a refused call again by itself, so every one of them is answered.
		const [, ...boards] = await Promise.all([
			directoryOf(space).erase(),
			...Array.from({ length: 20 }, () => run(boardsVia(ada))),
		]);

		expect(boards).toHaveLength(20);
		expect(await run(boardsVia(ada))).toEqual({ boards: [] });
	});
});
