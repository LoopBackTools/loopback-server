import { SqliteClient } from "@effect/sql-sqlite-do";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Deferred, Effect, Exit, Fiber, Layer, Predicate, Schema } from "effect";
import { vi } from "vitest";
import { LiveFrame } from "../../src/contract/schema.ts";
import { Entries, WriteLock } from "../../src/core/board/entries.ts";
import { noWakes, Recipients, Wakes } from "../../src/core/board/projection.ts";
import { Owed } from "../../src/core/board/owed.ts";
import { Keys, masterOf } from "../../src/core/board/keys.ts";
import { Following, Lives } from "../../src/core/board/live.ts";
import { Host } from "../../src/core/board/host.ts";
import { Caller, Names } from "../../src/core/board/names.ts";
import { Threads } from "../../src/core/board/threads.ts";
import { Transactions, transaction } from "../../src/core/storage.ts";
import { EVENTS } from "../../src/log/index.ts";
import { liveUpgrade } from "../../src/rpc/index.ts";
import type { LiveInput, MessagesCaller } from "../../src/rpc/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { ADA, BO, freshBoard, head, post, stubOf, writers } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { boardIn, callerIn, core, freshSpace, postVia, readVia, tokenVia } from "./messages.ts";

/**
 * A live socket is answered its 101 as soon as the board knows what it follows, and is sent its
 * backlog after, a frame at a time, each under the one permit every send to the board's sockets
 * takes (src/core/board/live.ts), so a write meanwhile waits for one frame, never the whole backlog.
 * What the socket is sent end to end, through the edge, is test/edge/live.test.ts's.
 */

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(LiveFrame));

/** The numbers from `first` to `last`, both included. */
const range = (first: number, last: number) =>
	Array.from({ length: last - first + 1 }, (_, index) => first + index);

describe("a board's live socket", () => {
	it.live(
		"answers its 101 before its backlog, which a write meanwhile waits a frame for at most",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const writer = yield* writers(board, 25); // 1 to 25

				// 520 posts, each with a label change: the opened entry and 1,040 more, three frames' worth.
				yield* Effect.forEach(
					range(1, 520),
					(index) => post(board, { as: writer(index), text: `Post ${index}`, labels: { n: "1" } }),
					{ concurrency: 8, discard: true },
				);

				const backlog = yield* head(board);
				expect(backlog).toBe(1066);

				const run = yield* Effect.promise(() =>
					runInDurableObject(stubOf(board), (_board, state) =>
						Effect.runPromise(
							Effect.gen(function* () {
								// Each frame takes an opener as it starts: the backlog's second is held there, under
								// the permit, until the test lets it go.
								const held = yield* Deferred.make<void>();
								const second = yield* Deferred.make<void>();
								let frames = 0;

								const keys = Layer.effect(
									Keys,
									Effect.gen(function* () {
										const real = yield* Keys;

										return Keys.of({
											...real,
											opener: Effect.andThen(
												Effect.suspend(() => {
													frames += 1;

													return frames === 2
														? Effect.andThen(
																Deferred.succeed(second, undefined),
																Deferred.await(held),
															)
														: Effect.void;
												}),
												real.opener,
											),
										});
									}),
								).pipe(
									Layer.provide(
										Keys.layer(masterOf(env), { space: board.space, board: board.board }),
									),
								);

								const services = Layer.mergeAll(
									Entries.layer.pipe(Layer.provideMerge(Recipients.layer)),
									Owed.layer,
									Layer.succeed(Wakes, noWakes()),
									Threads.layer,
									Names.layer,
									Transactions.layer,
									WriteLock.layer,
									keys,
								).pipe(
									Layer.provide(SqliteClient.layer({ storage: state.storage })),
									Layer.merge(new Lives(state).layer),
									Layer.merge(
										Layer.succeed(
											Host,
											Host.of({
												arm: () => Effect.void,
												schedule: () => Effect.void,
												lease: 60_000,
											}),
										),
									),
									Layer.merge(Layer.succeed(Caller, Caller.of({ person: ADA, reads: 2 }))),
								);

								return yield* Effect.gen(function* () {
									const following = yield* Following;

									// Answered before its backlog is sent, which is held at its second frame.
									const response = yield* following
										.open({ board: board.board }, undefined)
										.pipe(Effect.timeout("5 seconds"), Effect.exit);

									if (Exit.isFailure(response) || response.value.webSocket === null) {
										return { answered: false, framesAtPush: 0, seqs: [], sizes: [] };
									}

									// Closed inside the board, as the socket is its own: a test's afterEach runs outside it.
									const client = response.value.webSocket;
									yield* Effect.addFinalizer(() => Effect.sync(() => client.close(1000, "Done.")));
									const received: Array<LiveFrame> = [];
									client.accept();

									client.addEventListener("message", ({ data }) => {
										received.push(decodeFrame(data));
									});

									yield* Deferred.await(second);

									// A write lands while the backlog's second frame is held, and its push asks for
									// the permit behind it.
									const entries = yield* Entries;

									yield* (yield* WriteLock).run(
										transaction(
											entries.append(
												{ kind: "claimed", thread: undefined, holder: "late", epoch: 1 },
												Date.now(),
											),
										),
									);

									const pushing = yield* Effect.forkChild(
										Effect.map(following.push, () => frames),
										{ startImmediately: true },
									);

									// Let go, the second frame is sent, and the push answers before the third starts.
									yield* Deferred.succeed(held, undefined);
									const framesAtPush = yield* Fiber.join(pushing);

									const seqs = () =>
										received.flatMap((frame) =>
											frame.type === "entries" ? frame.entries.map(({ seq }) => seq) : [],
										);

									while (!seqs().includes(backlog + 1)) {
										yield* Effect.sleep("20 millis");
									}

									return {
										answered: true,
										framesAtPush,
										seqs: seqs(),
										sizes: received.map((frame) =>
											frame.type === "entries" ? frame.entries.length : 0,
										),
									};
								}).pipe(Effect.scoped, Effect.provide(services), Effect.timeout("20 seconds"));
							}),
						),
					),
				);

				expect(run.answered).toBe(true);
				expect(run.framesAtPush).toBe(2);

				// Every entry once, in order, the one written meanwhile last, sent with the backlog's third
				// frame, as it read on to it.
				expect(run.seqs).toEqual(range(1, backlog + 1));
				expect(run.sizes).toEqual([500, 500, backlog + 1 - 1000]);
			}),
		60_000,
	);
});

/** A day, in ms. */
const DAY = 86_400_000;

/**
 * Moves the board `board`'s catch-up back to just before `seq`, as a board older code wrote is left:
 * every entry from `seq` on has no recipients and owes no one, until a chunk of the catch-up runs.
 */
const behindFrom = (board: BoardEnvelope, seq: number) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			state.storage.sql.exec("DELETE FROM recipients WHERE seq >= ?", seq);
			state.storage.sql.exec("DELETE FROM owed WHERE seq >= ?", seq);
			state.storage.sql.exec("UPDATE recipients_through SET seq = ? WHERE one = 1", seq - 1);
		}),
	);

/** A live socket opened through the core for `caller`, following `input`, and the frames it hears. */
const liveThroughCore = (caller: MessagesCaller, input: LiveInput) =>
	Effect.gen(function* () {
		const opened = yield* Effect.promise(() =>
			core().fetch(liveUpgrade({ caller, input, until: Infinity }, { Upgrade: "websocket" })),
		);

		const socket = opened.webSocket;

		if (opened.status !== 101 || socket === null) {
			return yield* Effect.die(new Error(`The live socket wasn't opened: ${opened.status}`));
		}

		const heard: Array<number> = [];
		socket.accept();

		socket.addEventListener("message", ({ data }) => {
			const frame = decodeFrame(data);

			if (frame.type === "entries") {
				heard.push(...frame.entries.map(({ seq }) => seq));
			}
		});

		yield* Effect.addFinalizer(() => Effect.sync(() => socket.close(1000, "Done.")));

		return heard;
	});

/** Waits, 10 s at most, until `heard` holds `seq`. */
const hears = (heard: ReadonlyArray<number>, seq: number) =>
	Effect.gen(function* () {
		for (let tries = 0; tries < 200 && !heard.includes(seq); tries++) {
			yield* Effect.sleep("50 millis");
		}

		return heard.includes(seq);
	});

/** The code a socket's Close is answered with, or that none came within five seconds of listening. */
const closeAnswered = (socket: WebSocket) =>
	Promise.race([
		new Promise<number>((resolve) => {
			socket.addEventListener("close", (event) => resolve(event.code));
		}),
		new Promise<"unanswered">((resolve) => {
			setTimeout(() => resolve("unanswered"), 5000);
		}),
	]);

/** A live socket opened through the core for `caller`, following `input`, with nothing read of it. */
const openedThroughCore = (caller: MessagesCaller, input: LiveInput) =>
	Effect.gen(function* () {
		const opened = yield* Effect.promise(() =>
			core().fetch(liveUpgrade({ caller, input, until: Infinity }, { Upgrade: "websocket" })),
		);

		const socket = opened.webSocket;

		if (opened.status !== 101 || socket === null) {
			return yield* Effect.die(new Error(`The live socket wasn't opened: ${opened.status}`));
		}

		socket.accept();

		return socket;
	});

describe("a live socket its client closes", () => {
	it.live(
		"is answered with a Close of 1000 where it closed with no code, and with 4000 where it closed with 4000",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = callerIn(space, ADA);
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
				const silent = yield* openedThroughCore(ada, { board: "alpha", for: reviewer });
				const own = yield* openedThroughCore(ada, { board: "alpha", for: reviewer });
				const silentAnswer = closeAnswered(silent);
				const ownAnswer = closeAnswered(own);

				// A Close with no code arrives as 1005, which no endpoint may send back.
				silent.close();
				own.close(4000, "The client's own.");

				expect(yield* Effect.promise(() => silentAnswer)).toBe(1000);
				expect(yield* Effect.promise(() => ownAnswer)).toBe(4000);
			}),
	);
});

describe("a live socket that refuses a frame while open", () => {
	it.live("is closed with 1011, and the refusal logged", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			holdWorkspace(space, Date.now() + DAY);
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const board = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const writer = yield* tokenVia(bo, "alpha", "writer");
			const socket = yield* openedThroughCore(ada, { board: "alpha", for: reviewer });

			// The board's end of the socket refuses the next frame, as the platform refuses one too large.
			yield* Effect.promise(() =>
				runInDurableObject(stubOf(board), (_board, state) => {
					for (const held of state.getWebSockets()) {
						held.send = () => {
							throw new TypeError("The message is too large.");
						};
					}
				}),
			);

			// Caught, not written: the line is the test's to read.
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

			try {
				const answer = closeAnswered(socket);
				yield* postVia(bo, { as: writer, text: "First", to: ["reviewer"] });
				expect(yield* Effect.promise(() => answer)).toBe(1011);

				const refused = logged.mock.calls.filter(
					([line]) => Predicate.hasProperty(line, "event") && line.event === EVENTS.frameRefused,
				);

				expect(refused).toEqual([
					[
						expect.objectContaining({
							message: "A board's live socket refused a frame, so it's closed",
							"exception.type": "TypeError",
							"loopback.frame.chars": expect.any(Number),
						}),
					],
				]);
				expect(JSON.stringify(refused)).not.toContain("The message is too large.");
			} finally {
				logged.mockRestore();
			}
		}),
	);
});

describe("a live socket following a name on a board still catching up", () => {
	it.live(
		"hears what is owed to the name, and a post written after it opened, with no other call",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					// The workspace's clock is held a day ahead, so an alarm the board sets runs only when a
					// test runs it: nothing but the socket and the post below reaches the board.
					const space = freshSpace();
					holdWorkspace(space, Date.now() + DAY);
					const ada = callerIn(space, ADA);
					const bo = callerIn(space, BO);
					const board = boardIn(space, "alpha");
					const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
					const writer = yield* tokenVia(bo, "alpha", "writer");
					const first = yield* postVia(bo, { as: writer, text: "First", to: ["reviewer"] });

					// The board is behind from the first post on, as older code left it.
					yield* behindFrom(board, first.seq);

					const heard = yield* liveThroughCore(ada, { board: "alpha", for: reviewer });
					expect(yield* hears(heard, first.seq)).toBe(true);

					const second = yield* postVia(bo, { as: writer, text: "Second", to: ["reviewer"] });
					expect(yield* hears(heard, second.seq)).toBe(true);
				}),
			),
	);

	it.live("hears what a chunk another call runs projects, pushed as the checkpoint moves", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const space = freshSpace();
				holdWorkspace(space, Date.now() + DAY);
				const ada = callerIn(space, ADA);
				const bo = callerIn(space, BO);
				const board = boardIn(space, "alpha");
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
				const writer = yield* tokenVia(bo, "alpha", "writer");
				const first = yield* postVia(bo, { as: writer, text: "First", to: ["reviewer"] });
				yield* behindFrom(board, first.seq);

				// Every chunk fails while the trigger stands, the socket's own at its opening included, so
				// the board is still behind once the socket is open, and the socket has heard nothing.
				const trigger = (sql: string) =>
					Effect.promise(() =>
						runInDurableObject(stubOf(board), (_board, state) => {
							state.storage.sql.exec(sql);
						}),
					);

				yield* trigger(
					"CREATE TRIGGER fails BEFORE INSERT ON owed BEGIN SELECT RAISE(ABORT, 'a chunk fails'); END",
				);

				const heard = yield* liveThroughCore(ada, { board: "alpha", for: reviewer });
				yield* Effect.sleep("300 millis");
				expect(heard).toEqual([]);

				// Another call's chunk projects the first post, and the socket is sent it as it does.
				yield* trigger("DROP TRIGGER fails");
				yield* readVia(ada, { for: reviewer });
				expect(yield* hears(heard, first.seq)).toBe(true);
			}),
		),
	);
});
