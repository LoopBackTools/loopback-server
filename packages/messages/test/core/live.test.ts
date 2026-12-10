import { SqliteClient } from "@effect/sql-sqlite-do";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect";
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
import { ADA, freshBoard, head, post, stubOf, writers } from "./board.ts";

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
