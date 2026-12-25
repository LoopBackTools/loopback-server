import { describe, expect, it } from "@effect/vitest";
import { LOCATION_RULE } from "@loopbacktools/server/runtime";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { Claimed } from "../../src/contract/schema.ts";
import { boardName, decodeExit } from "../../src/core/rpc.ts";
import { liveUpgrade } from "../../src/rpc/index.ts";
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
			{
				store: "Directory",
				name: space,
				options: { locationHint: "weur", retry: { maxRetries: 0 } },
			},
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
			{ store: "Directory", name: space, options: { retry: { maxRetries: 0 } } },
		]);
	});

	it.effect("is the same for a directory that a board is the first to reach", () =>
		Effect.gen(function* () {
			for (const [board, options] of [
				["placed-weur", { locationHint: "weur", retry: { maxRetries: 0 } }],
				["placed-", { retry: { maxRetries: 0 } }],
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

/** What a stub is made with for a call we try again ourselves: the platform then tries it no more. */
const OURS_ALONE = { retry: { maxRetries: 0 } };

describe("who tries a call to Messages' stores again", () => {
	it("is us alone where a second run does no harm, and the platform alone where it may", async () => {
		const space = freshSpace();
		const { core, seen } = coreAt(createExecutionContext(), env);
		const caller = atTwo(space);

		/** The stores `call` reached, in order, and what each one's stub was made with. */
		const madeFor = async (call: () => Promise<object>) => {
			seen.length = 0;
			await call();

			return seen.map(({ store, options }) => [store, options]);
		};

		expect(await madeFor(() => core.claim(caller, { board: "alpha", name: "reviewer" }))).toEqual([
			["Board", undefined],
		]);

		expect(await madeFor(() => core.follow(caller, { board: "alpha", after: 0 }))).toEqual([
			["Board", OURS_ALONE],
		]);

		expect(
			await madeFor(async () => {
				const opened = await core.fetch(
					liveUpgrade(
						{ caller: callerIn(space), input: { board: "alpha" }, until: Infinity },
						{ Upgrade: "websocket" },
					),
				);

				expect(opened.status).toBe(101);
				opened.webSocket?.accept();
				opened.webSocket?.close(1000, "Done.");

				return opened;
			}),
		).toEqual([["Board", OURS_ALONE]]);

		// A wait's looks move its caller's cursor, and only its socket, opened between them, is ours.
		expect(
			await madeFor(() =>
				core.wait(
					caller,
					{ board: "alpha", everything: true, after: 1 },
					{ budgetMs: 300, keepAliveMs: 100, progress: async () => {} },
				),
			),
		).toEqual([
			["Board", undefined],
			["Board", OURS_ALONE],
			["Board", undefined],
		]);

		expect(await madeFor(() => core.boards(caller))).toEqual([["Directory", OURS_ALONE]]);

		// The boards the directory knows, then each board, then the directory.
		expect(await madeFor(() => core.erase(space))).toEqual([
			["Directory", OURS_ALONE],
			["Board", OURS_ALONE],
			["Directory", OURS_ALONE],
		]);
	});
});
