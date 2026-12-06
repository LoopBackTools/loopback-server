import { describe, expect, it } from "@effect/vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Option, Predicate, Schema } from "effect";
import { Boards, Claimed, Posted, ThreadClaimed } from "../../src/contract/schema.ts";
import { leaseOf } from "../../src/core/board/object.ts";
import { BoardInvalid, NameNotHeld, WatchOnly } from "../../src/domain/errors.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import { claimedText } from "../../src/domain/text.ts";
import { boardName, decodeExit } from "../../src/rpc.ts";
import type { ExitJson } from "../../src/rpc.ts";
import { BO, rowsOf, stubOf } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { hangAt } from "./landing.ts";
import {
	agentIn,
	answered,
	boardIn,
	boardsVia,
	claimVia,
	core,
	directoryRows,
	followVia,
	freshSpace,
	personIn,
	postVia,
	readVia,
	releaseVia,
	startWaitVia,
	tokenVia,
	until,
} from "./messages.ts";

/**
 * Messages' core as an edge and a host reach it: each call routed to the board it names, by its
 * input or by the token it presents, a workspace's boards listed by its directory once each has
 * opened, and a workspace erased whole (docs/messages.md, "The history").
 */

const DAY = 86_400_000;

/**
 * A workspace no test has touched, its clock held a day ahead, so the alarm a claim sets is a day out
 * in real time, and runs only when a test runs it. Answers the workspace and the moment held.
 */
const heldSpace = () => {
	const space = freshSpace();
	const start = Date.now() + DAY;
	holdWorkspace(space, start);

	return { space, start };
};

/** A moment as the contract writes it. */
const iso = (at: number) => new Date(at).toISOString();

describe("the core", () => {
	it.live(
		"answers a read on a board while a claim's or a first post's call to the directory hangs",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = agentIn(space);
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");

				/** Whether a read of the board, made now, answers within two seconds. */
				const answers = Effect.suspend(() =>
					Effect.map(
						Effect.timeoutOption(readVia(ada, { board: "alpha" }), "2 seconds"),
						Option.isSome,
					),
				);

				// A claim waits on the directory: the board takes reads meanwhile.
				const claiming = hangAt(space, "after reached");
				const claim = core().claim(ada, { board: "alpha", name: "planner" });
				yield* until(claiming.held, "held the claim's call to the directory");
				expect(yield* answers).toBe(true);
				claiming.letGo();
				expect((yield* answered(claim, Claimed)).name).toBe("planner");

				// So does the board's first post, which tells the directory the board opened.
				const opening = hangAt(space, "before opened");
				const posting = core().post(ada, { as: reviewer, text: "The first post" });
				yield* until(opening.held, "held the first post's call to the directory");
				expect(yield* answers).toBe(true);
				opening.letGo();
				expect((yield* answered(posting, Posted)).thread).toMatch(/^t\d+$/);
			}),
		30_000,
	);

	it.effect("lists a workspace's boards once each has opened", () =>
		Effect.gen(function* () {
			const { space, start } = heldSpace();
			const ada = agentIn(space);

			// A name taken opens nothing.
			const alpha = yield* tokenVia(ada, "alpha", "reviewer");
			expect(yield* boardsVia(ada)).toEqual({ boards: [] });

			holdWorkspace(space, start + 1000);
			yield* postVia(ada, { as: alpha, text: "The first post opens alpha" });

			const beta = yield* tokenVia(ada, "beta", "reviewer");
			holdWorkspace(space, start + 2000);
			yield* postVia(ada, { as: beta, text: "And beta" });

			// A later post moves no board's opening.
			holdWorkspace(space, start + 3000);
			yield* postVia(ada, { as: alpha, text: "Again on alpha" });

			// A token that holds no name on a board opens nothing there.
			const forged = yield* Effect.flip(
				postVia(ada, { as: `gamma.${"x".repeat(43)}`, text: "Nobody's" }),
			);

			expect(forged).toEqual(new NameNotHeld());

			const listed = {
				boards: [
					{ name: "alpha", openedAt: iso(start + 1000) },
					{ name: "beta", openedAt: iso(start + 2000) },
				],
			};

			expect(yield* boardsVia(ada)).toEqual(listed);
			// The person watching sees the same, and so does a read with no board and no token.
			expect(yield* boardsVia(personIn(space, BO))).toEqual(listed);
			expect(yield* answered(core().read(ada, {}), Boards)).toEqual(listed);
			// Another workspace lists none of them.
			expect(yield* boardsVia(agentIn(freshSpace()))).toEqual({ boards: [] });
		}),
	);

	it.effect("routes every call to the board its envelope names, and only there", () =>
		Effect.gen(function* () {
			const { space } = heldSpace();
			const ada = agentIn(space);
			const alpha = yield* tokenVia(ada, "alpha", "reviewer");
			const beta = yield* tokenVia(ada, "beta", "reviewer");

			expect(alpha).toMatch(/^alpha\.[A-Za-z0-9_-]{43}$/);
			expect(beta).toMatch(/^beta\.[A-Za-z0-9_-]{43}$/);

			// A post goes to the board its token names.
			const posted = yield* postVia(ada, { as: alpha, text: "Only on alpha" });
			const onAlpha = yield* rowsOf(boardIn(space, "alpha"), "entries");
			const onBeta = yield* rowsOf(boardIn(space, "beta"), "entries");

			expect(onAlpha.map(({ kind }) => kind)).toEqual(["claimed", "opened", "post"]);
			expect(onBeta.map(({ kind }) => kind)).toEqual(["claimed"]);

			// A read goes to the board it names, or with a token alone, to the token's.
			const read = yield* readVia(ada, { board: "alpha" });
			expect(read.entries.map(({ kind }) => kind)).toEqual(["claimed", "opened", "post"]);
			expect((yield* readVia(ada, { for: beta, after: 0 })).head).toBe(1);
			expect((yield* readVia(ada, { board: "beta" })).head).toBe(1);

			// So does a thread's claim, and a release.
			expect(
				yield* answered(core().claim(ada, { as: alpha, thread: posted.thread }), ThreadClaimed),
			).toEqual({ thread: posted.thread, epoch: 1 });
			expect(yield* releaseVia(ada, { as: beta })).toEqual({ released: "name" });
			expect((yield* rowsOf(boardIn(space, "beta"), "entries")).map(({ kind }) => kind)).toEqual([
				"claimed",
				"released",
			]);
			expect((yield* rowsOf(boardIn(space, "alpha"), "threads"))[0]?.["held_by"]).toBe("reviewer");

			// The same board's name in another workspace is another board.
			const elsewhere = yield* readVia(agentIn(freshSpace()), { board: "alpha" });
			expect(elsewhere).toEqual({ entries: [], threads: [], head: 0, more: false });

			// A token that names no board holds no name; a board's name that isn't one is refused.
			for (const token of ["no-dot-at-all", ".nothing-before", "Not A Board.abc"]) {
				expect(yield* Effect.flip(postVia(ada, { as: token, text: "Lost" }))).toEqual(
					new NameNotHeld(),
				);
			}

			expect(yield* Effect.flip(readVia(ada, { board: "Not A Board" }))).toEqual(
				new BoardInvalid(),
			);
			expect(yield* Effect.flip(claimVia(ada, { name: "reviewer" }))).toEqual(new BoardInvalid());
		}),
	);

	it.effect("erases every board and the directory", () =>
		Effect.gen(function* () {
			const { space } = heldSpace();
			const ada = agentIn(space);
			const alpha = yield* tokenVia(ada, "alpha", "reviewer");
			const beta = yield* tokenVia(ada, "beta", "reviewer");
			yield* postVia(ada, { as: alpha, text: "On alpha", labels: { state: "open" } });
			yield* postVia(ada, { as: beta, text: "On beta" });
			// A board with only a name taken, which the directory knows and doesn't list.
			yield* tokenVia(ada, "gamma", "scout");
			// And one with only a wait task as no name, which it knows as well.
			yield* startWaitVia(personIn(space), { board: "delta", everything: true });

			yield* Effect.promise(() => core().erase(space));

			// Afterwards a read finds an unopened board, and the workspace lists none.
			for (const board of ["alpha", "beta", "gamma", "delta"]) {
				expect(yield* readVia(ada, { board })).toEqual({
					entries: [],
					threads: [],
					head: 0,
					more: false,
				});

				for (const table of [
					"entries",
					"threads",
					"thread_labels",
					"names",
					"holders",
					"wait_tasks",
					"person_keys",
					"board_keys",
				]) {
					expect(yield* rowsOf(boardIn(space, board), table)).toEqual([]);
				}

				const alarm = yield* Effect.promise(() =>
					runInDurableObject(stubOf(boardIn(space, board)), (_board, state) =>
						state.storage.getAlarm(),
					),
				);

				expect(alarm).toBeNull();
			}

			expect(yield* boardsVia(ada)).toEqual({ boards: [] });
			expect(yield* directoryRows(space, "boards")).toEqual([]);

			// Its tokens hold nothing, and erasing it again is safe.
			expect(yield* Effect.flip(postVia(ada, { as: alpha, text: "Late" }))).toEqual(
				new NameNotHeld(),
			);

			yield* Effect.promise(() => core().erase(space));
			expect(yield* boardsVia(ada)).toEqual({ boards: [] });
		}),
	);

	it.effect("follows a board from its head, moving no name's cursor and keeping no name live", () =>
		Effect.gen(function* () {
			const { space, start } = heldSpace();
			const ada = agentIn(space);
			const bo = agentIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");

			// With no cursor, a follower starts at the head, from now.
			expect(yield* followVia(personIn(space), { board: "alpha" })).toEqual({
				entries: [],
				threads: [],
				head: 2,
				more: false,
			});

			const { seq } = yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

			/** The reviewer's name as the board keeps it: when it was last heard from, and its cursor. */
			const reviewerRow = () =>
				Effect.map(rowsOf(alpha, "names"), (rows) => {
					const row = rows.find(({ name }) => name === "reviewer");

					return { heardAt: row?.["heard_at"], cursor: row?.["cursor"] };
				});

			// Late enough in its lease that anything that hears from the name renews it.
			holdWorkspace(space, start + NAME_LEASE_MS - 1000);

			const followed = yield* followVia(ada, { for: reviewer, after: 0 });
			expect(followed.entries.map((entry) => entry.seq)).toEqual([seq]);
			expect(followed.head).toBe(seq);
			expect(yield* reviewerRow()).toEqual({ heardAt: start, cursor: 0 });

			// A person's own credential may follow the board, but not as a name, which is an agent's.
			const watched = yield* followVia(personIn(space), { board: "alpha", after: 0 });
			expect(watched.entries.length).toBeGreaterThan(0);
			expect(
				yield* Effect.flip(
					answered(core().follow(personIn(space), { for: reviewer }), Schema.Json),
				),
			).toEqual(new WatchOnly());

			// A read for the name, by contrast, is heard from and moves the cursor.
			yield* readVia(ada, { for: reviewer });
			expect(yield* reviewerRow()).toEqual({ heardAt: start + NAME_LEASE_MS - 1000, cursor: seq });
		}),
	);

	it.effect(
		"says the lease the board runs in its claim, which the claim's text tells the agent",
		() =>
			Effect.gen(function* () {
				const { space } = heldSpace();
				const envelope = boardIn(space, "auth-migration");
				const board = exports.ShortLeaseBoard.getByName(boardName(space, "auth-migration"));

				const claimed = yield* Effect.promise(() =>
					runInDurableObject(board, (short) =>
						short.call(envelope, "claimName", { name: "reviewer" }),
					),
				).pipe(
					Effect.flatMap((json) => decodeExit(json)),
					Effect.flatMap((value) => Schema.decodeUnknownEffect(Claimed)(value).pipe(Effect.orDie)),
				);

				expect(claimed.leaseMs).toBe(2000);
				expect(claimedText(claimed).split("\n")[0]).toMatch(/at least every 2 seconds\.$/u);
			}),
	);

	it.effect("leases names for the deployment's MESSAGES_NAME_LEASE_MS, never under a second", () =>
		Effect.gen(function* () {
			expect(leaseOf({})).toBe(NAME_LEASE_MS);
			expect(leaseOf({ MESSAGES_NAME_LEASE_MS: "" })).toBe(NAME_LEASE_MS);
			expect(leaseOf({ MESSAGES_NAME_LEASE_MS: "1000" })).toBe(1000);

			for (const refused of ["999", "0", "-5000", "1.5e3", "2000ms", " 2000", 2000]) {
				expect(() => leaseOf({ MESSAGES_NAME_LEASE_MS: refused })).toThrow(
					"MESSAGES_NAME_LEASE_MS must be a whole number of milliseconds, at least 1000, not",
				);
			}

			// A board given two seconds lapses a name two seconds after its agent was last heard from.
			const { space, start } = heldSpace();
			const envelope = boardIn(space, "auth-migration");
			const board = exports.ShortLeaseBoard.getByName(boardName(space, "auth-migration"));

			yield* Effect.promise(() =>
				runInDurableObject(board, (short) =>
					short.call(envelope, "claimName", { name: "reviewer" }),
				),
			);

			/** When the board's alarm is set for, and the kinds of its entries, read inside its object. */
			const kinds = () =>
				Effect.promise(() =>
					runInDurableObject(board, async (_short, state) => ({
						alarm: await state.storage.getAlarm(),
						kinds: state.storage.sql
							.exec<{ kind: string }>("SELECT kind FROM entries ORDER BY seq")
							.toArray()
							.map(({ kind }) => kind),
					})),
				);

			expect(yield* kinds()).toEqual({ alarm: start + 2000, kinds: ["claimed"] });

			holdWorkspace(space, start + 2000);
			expect(yield* Effect.promise(() => runDurableObjectAlarm(board))).toBe(true);
			expect(yield* kinds()).toEqual({ alarm: null, kinds: ["claimed", "lapsed"] });
		}),
	);

	it.effect("refuses to start a board whose deployment leases names for less than a second", () =>
		Effect.gen(function* () {
			const space = freshSpace();

			/**
			 * What the board named `board` answers a claim of "reviewer" with, its Exit as it crossed,
			 * copied off the RPC result, as the core takes a board's answer.
			 */
			const claimOn = (board: string) =>
				Effect.tryPromise(async (): Promise<ExitJson> => {
					const stub = exports.LeasedBoard.getByName(boardName(space, board));

					return structuredClone(
						await stub.call(boardIn(space, board), "claimName", { name: "reviewer" }),
					);
				});

			// Given 999 ms, the board throws as the platform starts it, and takes no call.
			const refused = yield* Effect.flip(claimOn("lease-999"));
			const said = Predicate.isError(refused.cause) ? refused.cause.message : "";

			expect(said).toBe(
				'MESSAGES_NAME_LEASE_MS must be a whole number of milliseconds, at least 1000, not "999".',
			);

			// Given a second, the shortest it takes, the same board starts, and leases for that.
			const claimed = yield* claimOn("lease-1000").pipe(
				Effect.flatMap((json) => decodeExit(json)),
				Effect.flatMap((value) => Schema.decodeUnknownEffect(Claimed)(value).pipe(Effect.orDie)),
			);

			expect(claimed).toMatchObject({ name: "reviewer", leaseMs: 1000 });
		}),
	);
});
