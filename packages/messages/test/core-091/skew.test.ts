import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Exit, Schema } from "effect";
import {
	Claimed as Claimed091,
	Page as Page091,
	Posted as Posted091,
	Released as Released091,
	ThreadClaimed as ThreadClaimed091,
} from "@loopbacktools/messages-091/contract/schema";
import { buildOf } from "@loopbacktools/server/restart";
import { decodeExit } from "../../src/core/rpc.ts";
import type { ExitJson } from "../../src/core/rpc.ts";
import type { MessagesCaller, Wait } from "../../src/rpc/index.ts";
import { ADA, BO, everyBoardRow, stubOf } from "../core/board.ts";
import {
	answered,
	boardIn,
	core,
	coreService,
	everyDirectoryRow,
	freshSpace,
	postVia,
	recording,
	tokenVia,
	until,
} from "../core/messages.ts";
import { holdAlarms } from "../core/clock.ts";
import type { Answered } from "../core/messages.ts";
import { r1In, r2In, runAlarm } from "../core/owed.ts";
import { recordedIn } from "./recorded.ts";
import { core091, core091Over010, moveBoard, post091, queryIn } from "./stores.ts";

/**
 * Version skew between 0.9.1 and this code, on real code (the design's T19, its core part): 0.9.1's
 * core calling this code's boards, as an in-flight 0.9.1 core does while its boards move; 0.9.1's
 * waits and tasks met by this code; and the store handlers and the core call kept one release for
 * 0.9.1. The published 0.9.1 edge against this core is the edge-091 project's.
 */

/** What 0.9.1's core waits for, as its board keeps it (`WaitFor` in 0.9.1's waiting module). */
const WaitFor091 = Schema.Struct({
	name: Schema.NullOr(Schema.String),
	epoch: Schema.Number,
	person: Schema.String,
	after: Schema.Number,
	everything: Schema.Boolean,
	label: Schema.NullOr(Schema.String),
});

/** A task's state as 0.9.1's core reads it from a board (`Checked` in 0.9.1's core). */
const Checked091 = Schema.NullOr(
	Schema.Union([
		Schema.Struct({
			status: Schema.Literal("completed"),
			createdAt: Schema.Number,
			completedAt: Schema.Number,
		}),
		Schema.Struct({
			status: Schema.Literal("cancelled"),
			createdAt: Schema.Number,
			cancelledAt: Schema.Number,
		}),
		Schema.Struct({
			status: Schema.Literal("working"),
			waitFor: WaitFor091,
			createdAt: Schema.Number,
		}),
	]),
);

/** Whether `value` decodes by `schema` with no field to spare, as a field only revision 2 knows would be. */
const strictly = <A>(schema: Schema.Codec<A, unknown>, value: Schema.Json) =>
	Exit.isSuccess(Schema.decodeUnknownExit(schema)(value, { onExcessProperty: "error" }));

/**
 * Whether `value` is what 0.9.1's core reads a board operation's answer as (its `decoded` schemas),
 * with no field to spare; none for an operation it reads no answer of here.
 */
const answers091 = (operation: string, value: Schema.Json): boolean | undefined => {
	switch (operation) {
		case "claimName": {
			return strictly(Claimed091, value);
		}

		case "claimThread": {
			return strictly(ThreadClaimed091, value);
		}

		case "release": {
			return strictly(Released091, value);
		}

		case "post": {
			return strictly(Posted091, value);
		}

		case "read":
		case "follow": {
			return strictly(Page091, value);
		}

		case "startWait": {
			return strictly(Schema.Struct({ taskId: Schema.String, createdAt: Schema.Number }), value);
		}

		case "checkWait":
		case "cancelWait": {
			return strictly(Checked091, value);
		}

		case "waitResult": {
			return strictly(Schema.NullOr(Page091), value);
		}

		case "removeEntry": {
			return strictly(Schema.Null, value);
		}

		default: {
			return undefined;
		}
	}
};

/**
 * Whether `value` is what 0.9.1 reads an `operation`'s answer as, with nothing it doesn't know in what
 * the contract says (its pages, claims, posts, releases and tasks' states). A look's `waitFor` is the
 * core's and the board's own, never shown to an agent, and 0.9.1 drops what it doesn't know of it, as
 * its core decodes every answer (`decoded` in 0.9.1's core): the board names the revision its caller
 * reads there, `reads: 1`, which 0.9.1 reads past.
 */
const readsAs091 = (operation: string, value: Schema.Json) => {
	if (operation === "waited") {
		return (
			Exit.isSuccess(Schema.decodeUnknownExit(Schema.Struct({ waitFor: WaitFor091 }))(value)) &&
			strictly(Schema.Struct({ waitFor: Schema.Json, page: Page091 }), value)
		);
	}

	return answers091(operation, value) === true;
};

/** A claim's token, a post's place and a task's id, as any revision answers them. */
const Token = Schema.Struct({ token: Schema.String });
const Place = Schema.Struct({ seq: Schema.Number, thread: Schema.String });
const Task = Schema.Struct({ taskId: Schema.String });
const Status = Schema.Struct({ status: Schema.String });

/** A wait held through a core, as `holding` holds one through this code's (test/core/messages.ts). */
const heldThrough = (wait: (told: Wait) => PromiseLike<Answered>, budgetMs = 30_000) => {
	// Its keep-alive as long as its budget, so only a wake, never a lap, has it look again.
	const recorded = recording(budgetMs, budgetMs);

	return {
		call: wait(recorded.wait),
		open: until(() => recorded.laps().length > 0, "told the caller the first lap"),
	};
};

/** A store's answer to 0.9.1's call, as it crossed. */
const exitOf = (calling: () => Promise<ExitJson>) =>
	Effect.map(
		Effect.promise(async () => structuredClone(await calling())),
		decodeExit,
	);

describe("0.9.1's core on this code's boards", () => {
	it.live(
		"is answered every call at revision 1, each answer what 0.9.1 reads with nothing it doesn't know",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = r1In(space, ADA);
				const bo = r1In(space, BO);
				const old = core091Over010();

				const implementer = (yield* answered(
					old.claim(ada, { board: "b", name: "implementer" }),
					Token,
				)).token;

				const alchemy = (yield* answered(old.claim(bo, { board: "b", name: "alchemy" }), Token))
					.token;

				const { thread } = yield* answered(
					old.post(ada, { as: implementer, text: "X", labels: { state: "open" } }),
					Place,
				);

				// A held wait of 0.9.1's, its socket's attachment 0.9.1's own, woken by a post that reaches it.
				const held = heldThrough((told) => old.wait(ada, { as: implementer }, told));
				yield* held.open;

				const reply = yield* answered(
					old.post(bo, { as: alchemy, thread, text: "on X", to: ["implementer"] }),
					Place,
				);

				const woke = yield* answered(held.call, Page091);
				expect(woke.entries.map(({ seq }) => seq)).toEqual([reply.seq]);

				yield* answered(old.read(ada, { board: "b", thread }), Schema.Json);
				yield* answered(old.read(ada, { for: implementer }), Schema.Json);
				yield* answered(old.follow(ada, { board: "b" }), Schema.Json);
				yield* answered(old.boards(ada), Schema.Json);
				const task = (yield* answered(old.startWait(ada, { as: implementer }), Task)).taskId;
				yield* answered(
					old.post(bo, { as: alchemy, text: "for you", to: ["implementer"] }),
					Schema.Json,
				);
				yield* answered(old.checkWait(ada, task, recording(10_000, 10_000).wait), Schema.Json);
				yield* answered(old.waitResult(ada, task), Schema.Json);
				const second = (yield* answered(old.startWait(ada, { as: implementer }), Task)).taskId;
				yield* answered(old.cancelWait(ada, second), Schema.Json);
				yield* answered(old.claim(ada, { as: implementer, thread }), Schema.Json);
				yield* answered(old.release(ada, { as: implementer, thread, text: "done" }), Schema.Json);
				const gone = yield* answered(old.post(bo, { as: alchemy, text: "to remove" }), Place);
				yield* answered(old.removeEntry(bo, "b", gone.seq), Schema.Null);
				yield* answered(old.release(ada, { as: implementer }), Schema.Json);

				const answers = recordedIn(space).map(({ operation, answer }) => ({
					operation,
					exit: decodeExit(answer),
				}));

				expect(new Set(answers.map(({ operation }) => operation))).toEqual(
					new Set([
						"claimName",
						"post",
						"waited",
						"read",
						"follow",
						"startWait",
						"checkWait",
						"waitResult",
						"cancelWait",
						"claimThread",
						"release",
						"removeEntry",
					]),
				);

				const unread = answers.flatMap(({ operation, exit }) =>
					Exit.isSuccess(exit) && readsAs091(operation, exit.value)
						? []
						: [[operation, Exit.isSuccess(exit) ? exit.value : String(exit.cause)]],
				);

				expect(unread).toEqual([]);
			}),
		60_000,
	);

	it.live(
		"closes a wait whose attachment doesn't decode with 1012, and 0.9.1's core opens it again and is answered",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = r1In(space, ADA);
				const old = core091Over010();

				const implementer = (yield* answered(
					old.claim(ada, { board: "b", name: "implementer" }),
					Token,
				)).token;

				const alchemy = yield* tokenVia(r2In(space, BO), "b", "alchemy");
				const held = heldThrough((told) => old.wait(ada, { as: implementer }, told), 60_000);
				yield* held.open;

				// The socket's attachment is spoilt, as one no board accepted would be.
				const spoilt = yield* Effect.promise(() =>
					runInDurableObject(stubOf(boardIn(space, "b")), (_board, state) => {
						const sockets = state.getWebSockets("wait");
						sockets.forEach((socket) => socket.serializeAttachment({ spoilt: true }));

						return sockets.length;
					}),
				);

				expect(spoilt).toBe(1);

				// The post wakes the board's waits: the spoilt one is closed, and the core opens it again,
				// which is answered the post as it opens.
				const p = yield* postVia(r2In(space, BO), {
					as: alchemy,
					text: "for you",
					to: ["implementer"],
				});

				const began = Date.now();
				const woke = yield* answered(held.call, Page091);
				expect(woke.entries.map(({ seq }) => seq)).toEqual([p.seq]);

				// Woken as the core opens it again, at once; a wait never woken would hold its minute.
				expect(Date.now() - began).toBeLessThan(30_000);
			}),
		120_000,
	);
});

describe("a wait task 0.9.1 started", () => {
	it.live(
		"is answered across the migration, working or completed and never fetched",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				holdAlarms(space);
				const ada = r1In(space, ADA);
				const bo = r1In(space, BO);

				const implementer = (yield* answered(
					core091().claim(ada, { board: "b", name: "implementer" }),
					Token,
				)).token;

				const alchemy = (yield* answered(
					core091().claim(bo, { board: "b", name: "alchemy" }),
					Token,
				)).token;

				// One completed on 0.9.1 that no one fetched, and one left working.
				const done = (yield* answered(core091().startWait(ada, { as: implementer }), Task)).taskId;
				const first = yield* post091(bo, { as: alchemy, text: "first", to: ["implementer"] });

				const checked = yield* answered(
					core091().checkWait(ada, done, recording(10_000, 10_000).wait),
					Status,
				);

				expect(checked.status).toBe("completed");

				const working = (yield* answered(core091().startWait(ada, { as: implementer }), Task))
					.taskId;

				yield* moveBoard(space, "b", "Board091", "Board");
				// The board catches up on what 0.9.1 wrote, as its start's alarm does at once.
				yield* runAlarm(boardIn(space, "b"));

				// This code's core, called by a 0.9.1 edge, which names no revision, each answer held to
				// 0.9.1's own schema with nothing to spare.
				const result = yield* answered(core().waitResult(ada, done), Schema.Json);
				expect(strictly(Page091, result)).toBe(true);
				expect(Schema.decodeUnknownSync(Page091)(result).entries.map(({ seq }) => seq)).toContain(
					first.seq,
				);

				const later = yield* postVia(r2In(space, BO), {
					as: alchemy,
					text: "later",
					to: ["implementer"],
				});

				const state = yield* answered(
					core().checkWait(ada, working, recording(10_000, 10_000).wait),
					Status,
				);

				expect(state.status).toBe("completed");
				const answer = yield* answered(core().waitResult(ada, working), Schema.Json);
				expect(strictly(Page091, answer)).toBe(true);
				expect(Schema.decodeUnknownSync(Page091)(answer).entries.map(({ seq }) => seq)).toContain(
					later.seq,
				);
			}),
		60_000,
	);
});

describe("what this code keeps one release for 0.9.1", () => {
	it.live(
		"answers 0.9.1's store calls null, null, false and no boards, and its cancel bare, writing nothing",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = r2In(space, ADA);
				const implementer = yield* tokenVia(ada, "b", "implementer");
				yield* postVia(ada, { as: implementer, text: "X" });
				const board = boardIn(space, "b");
				const calling = { revision: 1, build: buildOf(env) };
				const boardBefore = yield* everyBoardRow(board);
				const directoryBefore = yield* everyDirectoryRow(space);

				const directory = exports.Directory.getByName(space);

				const takeBack = yield* exitOf(async () =>
					stubOf(board).call(
						"takeBack",
						{ call: "c" },
						{ space, board: "b", person: ADA, ...calling },
					),
				);

				const waitingOn = yield* exitOf(async () =>
					directory.call("waitingOn", { call: "c", board: "b" }, calling),
				);

				const cancelled = yield* exitOf(async () =>
					directory.call("cancelled", { call: "c" }, calling),
				);

				const cancelCall = yield* exitOf(async () =>
					directory.call("cancelCall", { call: "c" }, calling),
				);

				expect(
					[takeBack, waitingOn, cancelled, cancelCall].map((exit) =>
						Exit.isSuccess(exit) ? exit.value : String(exit.cause),
					),
				).toEqual([null, null, false, []]);

				// A 0.9.1 edge's cancel of a 2025-era client's call, through this code's core, which serves
				// it one more release beside its RPC, naming no rpc.
				const cancel = yield* Effect.promise(async (): Promise<Answered> => {
					const { status, body } = await coreService().cancelCall(r1In(space, ADA), "c");

					return { status, body };
				});

				expect(cancel).toEqual({ status: 200, body: null });

				expect(yield* everyBoardRow(board)).toEqual(boardBefore);
				expect(yield* everyDirectoryRow(space)).toEqual(directoryBefore);
			}),
		60_000,
	);

	it.live(
		"answers a caller naming a later revision CoreBehind, as a value, running nothing",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const later: MessagesCaller = { space, person: ADA, revision: 3 };
				const directoryBefore = yield* everyDirectoryRow(space);

				// Answered as a value, which the core's adapter raises in its caller as `CallFailed`.
				const [answer] = yield* Effect.promise(async () =>
					Promise.allSettled([core().claim(later, { board: "b", name: "implementer" })]),
				);

				expect(answer).toMatchObject({
					status: "rejected",
					reason: { error: { code: "CoreBehind" } },
				});
				expect(yield* everyDirectoryRow(space)).toEqual(directoryBefore);
				expect(yield* queryIn("Board", space, "b", "SELECT COUNT(*) AS n FROM names")).toEqual([
					{ n: 0 },
				]);
			}),
		60_000,
	);
});
