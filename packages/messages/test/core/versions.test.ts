import { describe, expect, it } from "@effect/vitest";
import { buildOf, Outdated } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import {
	createExecutionContext,
	evictDurableObject,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Cause, Effect, Exit, Schema } from "effect";
import { REVISION } from "../../src/contract/schema.ts";
import { boardSocket, MessagesCore } from "../../src/core/core.ts";
import type { DirectoryOperation } from "../../src/core/directory.ts";
import { NEWEST_MIGRATION } from "../../src/core/board/migrations.ts";
import type { Board } from "../../src/core/board/object.ts";
import { callBoard } from "../../src/core/stores.ts";
import { NameNotHeld } from "../../src/domain/errors.ts";
import {
	liveUpgrade,
	MESSAGES_CORE_CALLS,
	MESSAGES_REPEATABLE_CALLS,
} from "../../src/rpc/index.ts";
import { decodeExit, encodeExit, handedOn, RESTARTING_STATUS } from "../../src/core/rpc.ts";
import type { BoardEnvelope, ExitJson } from "../../src/core/rpc.ts";
import { ADA, agent, call, everyBoardRow, freshBoard, head, post, read, stubOf } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import {
	boardIn,
	boardsVia,
	callerIn,
	checkWaitVia,
	core,
	directoryRows,
	everyDirectoryRow,
	followVia,
	freshSpace,
	postVia,
	recording,
	startWaitVia,
	tokenVia,
	waitResultVia,
} from "./messages.ts";
import { unanswering } from "./worker.ts";

// The tests that wait for a board's restart, or for the core's tries, run on the real clock
// (`it.live`): `it.effect`'s test clock never moves unless it is told to.

/**
 * Messages' versioned crossings inside its core, as the server's (docs/versioned-messages.md): every
 * call to a board names the revision of Messages' contract and the build of the code making it, and
 * a board on older code refuses it as `Outdated`, running nothing, and restarts onto the new code; the
 * core makes the call again until it is answered. The core answers its own revision, and whether it
 * can reach its stores, to an edge or a host. Stored rows carry their revision (posts.test.ts).
 */

/** The build of this Worker's deploy, from its version metadata. */
const own = buildOf(env);
const later = new Date(Date.parse(own ?? "") + 60_000).toISOString();

/** Whether a board's answer is its refusal as `Outdated`. */
const isOutdated = (json: ExitJson) => JSON.stringify(json).includes('"_tag":"Outdated"');

/** A board restarts a moment after it refuses newer code: long enough for it to have on a slow machine. */
const restarted = Effect.sleep(2000);

describe("a board called by newer code", () => {
	it("has a build to compare, from the deployment's version metadata", () => {
		expect(own).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it.live("refuses a call from a later build as Outdated, running nothing, and restarts", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder");
			const before = yield* head(board);

			const refused = yield* Effect.promise(async () =>
				structuredClone(
					await stubOf(board).call(
						"post",
						{ as: builder, text: "From the future?" },
						{ ...board, build: later },
					),
				),
			);

			expect(isOutdated(refused)).toBe(true);
			yield* restarted;
			expect(yield* head(board)).toBe(before);
			// Its own code's calls are served once it has restarted.
			expect((yield* post(board, { as: builder, text: "From now" })).seq).toBeGreaterThan(before);
		}),
	);

	it.live("refuses a call writing a later revision, where there is no build to compare", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder");

			const refused = yield* Effect.promise(async () =>
				structuredClone(
					await stubOf(board).call(
						"post",
						{ as: builder, text: "From a later contract?" },
						{ ...board, revision: REVISION + 1 },
					),
				),
			);

			expect(isOutdated(refused)).toBe(true);
			yield* restarted;
			expect((yield* read(board)).entries.map(({ kind }) => kind)).toEqual(["claimed"]);
		}),
	);

	it.effect("serves a call from older code, as from its own", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder");
			const earlier = new Date(Date.parse(own ?? "") - 60_000).toISOString();

			expect(
				yield* call(
					{ ...board, build: earlier },
					"post",
					{ as: builder, text: "Older" },
					Schema.Unknown,
				),
			).toMatchObject({ seq: 3 });
		}),
	);
});

/** What the workspace `space`'s directory answers code at `calling` running `operation` on `args`. */
const directoryCall = (
	space: string,
	calling: Calling,
	operation: DirectoryOperation,
	args?: Readonly<Record<string, string | number>>,
) =>
	Effect.promise(async () =>
		structuredClone(await exports.Directory.getByName(space).call(operation, args, calling)),
	);

describe("a directory called by newer code", () => {
	it.live("refuses a call from a later build as Outdated, running nothing, and restarts", () =>
		Effect.gen(function* () {
			const space = freshSpace();

			const refused = yield* directoryCall(space, { revision: REVISION, build: later }, "opened", {
				board: "alpha",
				at: 1,
			});

			expect(isOutdated(refused)).toBe(true);
			yield* restarted;
			expect(yield* directoryRows(space, "boards")).toEqual([]);

			// Its own code's calls are served once it has restarted.
			yield* directoryCall(space, { revision: REVISION, build: own }, "opened", {
				board: "alpha",
				at: 1,
			});

			expect(yield* directoryRows(space, "boards")).toEqual([{ name: "alpha", opened_at: 1 }]);
		}),
	);

	it.live("refuses a call writing a later revision, where there is no build to compare", () =>
		Effect.gen(function* () {
			const space = freshSpace();

			const refused = yield* directoryCall(space, { revision: REVISION + 1 }, "reachedWith", {
				board: "alpha",
				person: ADA.id,
			});

			expect(isOutdated(refused)).toBe(true);
			yield* restarted;
			expect(yield* directoryRows(space, "boards")).toEqual([]);
		}),
	);

	it.effect("serves a call from older code, as from its own", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const earlier = new Date(Date.parse(own ?? "") - 60_000).toISOString();

			const answer = decodeExit(
				yield* directoryCall(space, { revision: REVISION, build: earlier }, "reachedWith", {
					board: "alpha",
					person: ADA.id,
				}),
			);

			expect(Exit.isSuccess(answer) && answer.value).toEqual({
				reached: true,
				word: null,
				removal: 0,
				begun: 0,
			});
			expect(yield* directoryRows(space, "boards")).toEqual([{ name: "alpha", opened_at: null }]);
		}),
	);
});

describe("the core and a board, meeting a directory's restart", () => {
	it.live("the core makes its call again until the directory is on the new code", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space);
			const writer = yield* tokenVia(ada, "alpha", "writer");
			yield* postVia(ada, { as: writer, text: "Opens it" });

			// Called by newer code, the directory refuses every call until it has restarted.
			expect(isOutdated(yield* directoryCall(space, { revision: REVISION + 1 }, "boards"))).toBe(
				true,
			);

			expect((yield* boardsVia(ada)).boards.map(({ name }) => name)).toEqual(["alpha"]);
		}),
	);

	it.live(
		"a board tells its directory of itself again until the directory is on the new code",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();

				expect(isOutdated(yield* directoryCall(space, { revision: REVISION + 1 }, "boards"))).toBe(
					true,
				);

				// A first claim on a board tells the directory of it before it takes the name.
				yield* tokenVia(callerIn(space), "alpha", "writer");

				expect(yield* directoryRows(space, "boards")).toEqual([{ name: "alpha", opened_at: null }]);
			}),
	);
});

describe("a board, asked for a socket by newer code", () => {
	it.live("refuses the upgrade while it restarts, opening nothing, and opens it once it has", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			yield* agent(board, "builder");

			/** The upgrade to the board's live socket, as code at `build` hands it on. */
			const upgrade = (build: string | undefined) =>
				handedOn(
					liveUpgrade(
						{
							caller: { space: board.space, person: ADA },
							input: { board: board.board },
							until: Infinity,
						},
						{ Upgrade: "websocket" },
					),
					{ revision: REVISION, build },
				);

			const refused = yield* Effect.promise(async () => stubOf(board).fetch(upgrade(later)));

			expect(refused.status).toBe(RESTARTING_STATUS);
			expect(refused.webSocket).toBeNull();
			yield* restarted;

			const opened = yield* Effect.promise(async () => stubOf(board).fetch(upgrade(own)));

			expect(opened.status).toBe(101);
			opened.webSocket?.accept();
			opened.webSocket?.close(1000, "Done.");
		}),
	);
});

/** Runs `sql` inside the board's object, answering its rows. */
const inside = (board: BoardEnvelope, sql: string, ...bindings: Array<string | number>) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) =>
			state.storage.sql.exec(sql, ...bindings).toArray(),
		),
	);

/** Sets the board's schema floor to `migration`, as a later release's migration writes it, and restarts it. */
const floorAt = (board: BoardEnvelope, migration: string) =>
	Effect.gen(function* () {
		yield* inside(
			board,
			"INSERT INTO schema_floor (one, migration) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET migration = excluded.migration",
			migration,
		);
		yield* Effect.promise(() => evictDurableObject(stubOf(board)));
	});

/** The board's live socket, as this Worker's own code opens it. */
const liveSocket = (board: BoardEnvelope) =>
	handedOn(
		liveUpgrade(
			{
				caller: { space: board.space, person: ADA },
				input: { board: board.board },
				until: Infinity,
			},
			{ Upgrade: "websocket" },
		),
		{ revision: REVISION, build: own },
	);

describe("a board whose stored data needs newer code", () => {
	const NEEDS_NEWER = "This board's stored data needs newer code.";

	it.live(
		"refuses every call, socket and alarm while its floor is above this code's newest migration, and serves at it",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const builder = yield* agent(board, "builder");
				const before = yield* head(board);
				yield* floorAt(board, "9999_a_later_release");

				const died = yield* Effect.exit(post(board, { as: builder, text: "On newer data" }));
				expect(Exit.isFailure(died) ? Cause.pretty(died.cause) : "").toContain(NEEDS_NEWER);

				const socket = yield* Effect.promise(async () => stubOf(board).fetch(liveSocket(board)));
				expect(socket.status).not.toBe(101);
				expect(socket.webSocket).toBeNull();
				expect(JSON.stringify(yield* Effect.promise(async () => socket.json()))).toContain(
					NEEDS_NEWER,
				);

				// Its alarm runs nothing: an entry left for the catch-up stays left. Set ahead, so it runs
				// when the test runs it.
				yield* inside(
					board,
					"INSERT INTO entries (seq, at, kind, thread, author, person, body, data, revision) SELECT MAX(seq) + 1, 0, 'opened', NULL, NULL, NULL, NULL, NULL, 1 FROM entries",
				);
				yield* Effect.promise(() =>
					runInDurableObject(stubOf(board), (_board, state) =>
						state.storage.setAlarm(Date.now() + 60_000),
					),
				);
				expect(yield* Effect.promise(() => runDurableObjectAlarm(stubOf(board)))).toBe(true);
				const through = yield* inside(board, "SELECT seq FROM recipients_through");
				expect(through).toEqual([{ seq: before }]);

				// A floor at this code's newest migration, as the next release writes it, is served.
				yield* floorAt(board, NEWEST_MIGRATION);
				expect((yield* post(board, { as: builder, text: "Served" })).seq).toBe(before + 2);
			}),
	);
});

/**
 * A board as the core reaches one, on a fresh stub each time, whose every call `answer` answers, so a
 * test says what the board answered each try.
 */
const answering = (answer: () => Promise<ExitJson>) => () =>
	// SAFETY: the core reaches a board through its `call` alone, which `answer` answers.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a stub's type holds every member of the Board's and the platform's, of which the core's calls reach `call` alone
	({ call: answer }) as unknown as DurableObjectStub<Board>;

describe("the core, meeting a board's restart", () => {
	it.live("opens a socket a board refused as it restarts again, until it is opened", () =>
		Effect.gen(function* () {
			let upgrades = 0;

			const answer = yield* boardSocket(async () => {
				upgrades += 1;

				return new Response(upgrades < 3 ? "Restarting." : "Opened.", {
					status: upgrades < 3 ? RESTARTING_STATUS : 200,
				});
			});

			expect(answer.status).toBe(200);
			expect(upgrades).toBe(3);
		}),
	);

	it.live(
		"takes a board still refusing a socket once the tries are spent for one that never answered",
		() =>
			Effect.gen(function* () {
				let upgrades = 0;

				const exit = yield* Effect.exit(
					boardSocket(async () => {
						upgrades += 1;

						return new Response("Restarting.", { status: RESTARTING_STATUS });
					}),
				);

				expect(JSON.stringify(exit)).toContain("StoreUnanswered");
				expect(upgrades).toBe(7);
			}),
	);

	it.live("makes a call a board refused as Outdated again, until it is answered", () =>
		Effect.gen(function* () {
			let calls = 0;

			const answer = yield* callBoard(
				answering(async () => {
					calls += 1;

					return encodeExit(calls < 3 ? Exit.fail(new Outdated()) : Exit.succeed("served"));
				}),
				freshBoard(),
				"post",
				{},
			);

			expect(answer).toBe("served");
			expect(calls).toBe(3);
		}),
	);

	it.live("passes a board's refusal on as itself, made once", () =>
		Effect.gen(function* () {
			let calls = 0;

			const refused = yield* Effect.flip(
				callBoard(
					answering(async () => {
						calls += 1;

						return encodeExit(Exit.fail(new NameNotHeld()));
					}),
					freshBoard(),
					"follow",
					{},
				),
			);

			expect(refused).toEqual(new NameNotHeld());
			expect(calls).toBe(1);
		}),
	);

	it.live("takes a board still refusing once the tries are spent for one that never answered", () =>
		Effect.gen(function* () {
			let calls = 0;

			const exit = yield* Effect.exit(
				callBoard(
					answering(async () => {
						calls += 1;

						return encodeExit(Exit.fail(new Outdated()));
					}),
					freshBoard(),
					"post",
					{},
				),
			);

			expect(Exit.isFailure(exit) && exit.cause.reasons.length).toBe(1);
			expect(JSON.stringify(exit)).toContain("StoreUnanswered");
			expect(calls).toBe(7);
		}),
	);
});

/** Runs `run` twice, expecting the second run to answer as the first did. */
const twice = <A>(run: Effect.Effect<A, unknown>) =>
	Effect.gen(function* () {
		const first = yield* run;
		const second = yield* run;

		expect(second).toEqual(first);

		return first;
	});

/** Every method `MessagesCore` serves over RPC, from its prototype. */
const served = Object.getOwnPropertyNames(MessagesCore.prototype).filter(
	(name) => name !== "constructor",
);

describe("the core's calls", () => {
	it("are each listed, and none listed that it doesn't serve", () => {
		expect([...MESSAGES_CORE_CALLS].toSorted()).toEqual(served.toSorted());
	});

	it("answer the revision of Messages' contract the core speaks", async () => {
		expect(await core().revision()).toBe(REVISION);
	});

	it("answer a workspace ready once its stores can be reached, recording no board and no one", async () => {
		const space = freshSpace();

		await expect(core().ready(space)).resolves.toBeUndefined();

		expect(await Effect.runPromise(directoryRows(space, "boards"))).toEqual([]);
		expect(await Effect.runPromise(directoryRows(space, "removals"))).toEqual([]);
	});

	it("answer ready StoreUnreachable while the Worker's store classes aren't bound yet", async () => {
		const unbound = new MessagesCore(unanswering(createExecutionContext()), env);

		await expect(unbound.ready(freshSpace())).resolves.toEqual({
			rpc: 2,
			ok: false,
			error: { code: "StoreUnreachable", message: "A store didn't answer. The callee logged why." },
		});
	});

	it.effect(
		"each answer a second run as the first, changing nothing it left, where they are listed as safe to repeat",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				// The boards' clock held, so what a run writes of its moment is the same in each run.
				holdWorkspace(space, Date.now());
				const ada = callerIn(space);
				const alpha = boardIn(space, "alpha");
				const writer = yield* tokenVia(ada, "alpha", "writer");
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
				const taskId = yield* startWaitVia(ada, { as: reviewer });
				yield* postVia(ada, { as: writer, text: "For the reviewer", to: ["reviewer"] });
				expect(yield* checkWaitVia(ada, taskId, recording(5000).wait)).toBe("completed");

				const exercised = {
					follow: twice(followVia(ada, { board: "alpha", after: 0 })),
					boards: twice(boardsVia(ada)),
					waitResult: twice(waitResultVia(ada, taskId)),
					revision: twice(Effect.promise(() => core().revision())),
					ready: twice(
						Effect.andThen(
							Effect.promise(() => core().ready(space)),
							Effect.all([everyBoardRow(alpha), everyDirectoryRow(space)]),
						),
					),
					pause: twice(
						Effect.andThen(
							Effect.promise(() => core().pause(space, [{ person: ADA.id, pause: null }], 1)),
							Effect.all([everyBoardRow(alpha), everyDirectoryRow(space)]),
						),
					),
					// Ada has written on the board, through her agents: her removal changes it once. Its host
					// numbers none, so each run takes the next number, and nothing else.
					removePerson: twice(
						Effect.andThen(
							Effect.promise(() => core().removePerson(space, ADA.id)),
							Effect.map(
								Effect.all([everyBoardRow(alpha), everyDirectoryRow(space)]),
								([
									{ removals_reached: reached, ...board },
									{ last_removals: last, removal_counts: counts, ...directory },
								]) => ({
									board,
									directory,
									counted: [reached, last, counts].map((rows) => rows?.length),
								}),
							),
						),
					),
					erase: twice(
						Effect.andThen(
							Effect.promise(() => core().erase(space)),
							directoryRows(space, "boards"),
						),
					),
				} satisfies Record<string, Effect.Effect<unknown, unknown>>;

				expect(Object.keys(exercised).toSorted()).toEqual(
					[...MESSAGES_REPEATABLE_CALLS].toSorted(),
				);

				for (const run of Object.values(exercised)) {
					yield* run;
				}
			}),
	);
});
