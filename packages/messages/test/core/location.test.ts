import { describe, expect, it } from "@effect/vitest";
import { LOCATION_RULE } from "@loopbacktools/server/runtime";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { Claimed } from "../../src/contract/schema.ts";
import { boardName, decodeExit } from "../../src/core/rpc.ts";
import type { MessagesWireCaller } from "../../src/rpc/wire.ts";
import { boardIn, callerIn, freshSpace } from "./messages.ts";
import { coreAt, PLACED } from "./worker.ts";

/**
 * Where Messages' stores are made: at the deployment's `LOOPBACK_STORE_LOCATION`, as the inbox's are. A
 * store is made where it is first reached from unless it is asked for with a location hint, and never
 * moves, so each of the three ways to one is watched here as it asks: the core for a board, the core for
 * a directory, and a board for its directory. The runtime of these tests takes a hint and makes every
 * store in the same place, so what is seen is the asking.
 */

/** A caller in `space`, naming revision 2 of the answer, as the core's adapter names it. */
const atTwo = (space: string): MessagesWireCaller => ({ ...callerIn(space), rpc: 2 });

/** What a call that was answered at 200 answers. */
const answeredWell = expect.objectContaining({
	ok: true,
	data: expect.objectContaining({ status: 200 }),
});

/** Takes a name on the board `alpha` of `space`, then lists the workspace's boards, through `core`. */
const useBoth = async ({ core }: ReturnType<typeof coreAt>, space: string) => {
	expect(await core.claim(atTwo(space), { board: "alpha", name: "reviewer" })).toEqual(
		answeredWell,
	);
	expect(await core.boards(atTwo(space))).toEqual(answeredWell);
};

describe("where Messages' stores are made", () => {
	it("is where the deployment says, for a board and for a workspace's directory", async () => {
		const space = freshSpace();
		const placed = coreAt(createExecutionContext(), env, "weur");

		await useBoth(placed, space);

		expect(placed.seen).toEqual([
			{ store: "Board", name: boardName(space, "alpha"), options: { locationHint: "weur" } },
			{ store: "Directory", name: space, options: { locationHint: "weur" } },
		]);
	});

	it.each([
		["sets none", undefined],
		["leaves it empty", ""],
	])("is left to the platform when the deployment %s", async (_how, location) => {
		const space = freshSpace();
		const unplaced = coreAt(createExecutionContext(), env, location);

		await useBoth(unplaced, space);

		expect(unplaced.seen).toEqual([
			{ store: "Board", name: boardName(space, "alpha"), options: undefined },
			{ store: "Directory", name: space, options: undefined },
		]);
	});

	it.effect("is the same for a directory that a board is the first to reach", () =>
		Effect.gen(function* () {
			for (const [board, options] of [
				["placed-weur", { locationHint: "weur" }],
				["placed-", undefined],
			] as const) {
				const space = freshSpace();
				const stub = exports.PlacedBoard.getByName(boardName(space, board));

				const claimed = yield* Effect.promise(async () =>
					structuredClone(
						await stub.call("claimName", { name: "reviewer" }, boardIn(space, board)),
					),
				).pipe(
					Effect.flatMap((json) => decodeExit(json)),
					Effect.flatMap((value) => Schema.decodeUnknownEffect(Claimed)(value)),
				);

				expect(claimed.name).toBe("reviewer");

				const asked = PLACED.get(space) ?? [];

				// A board that asked for no directory would pass any rule on how it asks.
				expect(asked.length).toBeGreaterThan(0);

				for (const each of asked) {
					expect(each).toEqual({ store: "Directory", name: space, options });
				}
			}
		}),
	);

	it("changes nothing for a board that is there already: it is found again, with all it holds", async () => {
		const space = freshSpace();
		const before = coreAt(createExecutionContext(), env);
		const after = coreAt(createExecutionContext(), env, "apac");

		await useBoth(before, space);

		const read = await before.core.follow(atTwo(space), { board: "alpha", after: 0 });
		const listed = await before.core.boards(atTwo(space));

		expect(read).toMatchObject({ data: { body: { entries: [{ kind: "claimed" }] } } });
		expect(await after.core.follow(atTwo(space), { board: "alpha", after: 0 })).toEqual(read);
		expect(await after.core.boards(atTwo(space))).toEqual(listed);
	});

	it("is refused where it is no location, reaching no store and never saying what it was", async () => {
		const space = freshSpace();
		const misplaced = coreAt(createExecutionContext(), env, "the-moon");

		for (const answer of [
			await misplaced.core.claim(atTwo(space), { board: "alpha", name: "reviewer" }),
			await misplaced.core.boards(atTwo(space)),
			await misplaced.core.erase(space),
			await misplaced.core.ready(space),
		]) {
			expect(answer).toEqual({
				rpc: 2,
				ok: false,
				error: { code: "NotConfigured", message: LOCATION_RULE },
			});
		}

		expect(LOCATION_RULE).not.toContain("the-moon");
		expect(misplaced.seen).toEqual([]);
	});
});
