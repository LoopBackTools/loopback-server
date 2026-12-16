import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Exit, Schema } from "effect";
import { REVISION } from "../../src/contract/schema.ts";
import { KeepWordsArguments } from "../../src/core/pause-words.ts";
import type { Pause, PauseWord } from "../../src/rpc/index.ts";
import { ADA, BO } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { countThreads } from "./counts.ts";
import { hangAt } from "./landing.ts";
import {
	boardIn,
	boardsVia,
	callerIn,
	claimVia,
	core,
	directoryRows,
	freshSpace,
	postVia,
	readVia,
	tokenVia,
	until,
} from "./messages.ts";
import { claimThreadNow, query, releaseNow, waitNow } from "./owed.ts";
import { readArguments } from "../../../server/src/core/space/arguments.ts";

/**
 * A host's pauses (docs/messages.md, "Counting and pausing"): the workspace's directory keeps the last
 * word on each person, its boards carry copies, and an agent of a paused person opens no new thread,
 * while everything else on a board carries on.
 */

const DAY = 86_400_000;

/** A workspace no test has touched, its boards' clock held, and the moment held. */
const heldSpace = () => {
	const space = freshSpace();
	const now = Date.now() + DAY;

	holdWorkspace(space, now);

	return { space, now };
};

/** The pause of someone out of free threads, as the hosted service says it, until `end`. */
const subscribe = (end: number): Pause => ({
	until: end,
	status: 402,
	code: "plan.subscribe",
	message: "You've used this week's 100 free threads. Subscribe to open more.",
});

/** The pause of someone at the paid limit, until `end`. */
const limit = (end: number): Pause => ({
	until: end,
	status: 429,
	code: "plan.limit",
	message: "This workspace has reached this week's limit.",
});

/** Says the host's words to the workspace `space`, at `revision`. */
const say = (space: string, said: ReadonlyArray<PauseWord>, revision = 5) =>
	Effect.promise(() => core().pause(space, said, revision));

const paused = (pause: Pause, person = ADA.id): PauseWord => ({ person, pause });

const carriesOn: PauseWord = { person: ADA.id, pause: null };

/** The words the workspace `space`'s directory keeps, and those its board `board` carries. */
const wordsIn = (space: string, board: string) =>
	Effect.all({
		directory: directoryRows(space, "pause_words"),
		board: query(boardIn(space, board), "SELECT * FROM pause_words"),
	});

const refusal = { status: 403, body: expect.objectContaining({ code: "plan.subscribe" }) };

describe("a paused person's agent", () => {
	it.effect("can't open a thread: 403 plan.subscribe with the host's words", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			const token = yield* tokenVia(ada, "alpha", "reviewer");

			yield* say(space, [paused(subscribe(now + DAY))]);

			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toEqual({
				status: 403,
				body: { code: "plan.subscribe", message: subscribe(0).message },
			});

			// Marked beside its body, so an edge tells the host's code from one the contract declares.
			expect(
				yield* Effect.promise(() => core().post(ada, { as: token, text: "The plan" })),
			).toMatchObject({ status: 403, paused: true });

			// Someone else's agent opens threads as ever.
			const bo = callerIn(space, BO);

			yield* postVia(bo, { as: yield* tokenVia(bo, "alpha", "builder"), text: "Another plan" });
		}),
	);

	it.effect("at the paid limit: 429 plan.limit, retryAfterSeconds until the week turns", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			const token = yield* tokenVia(ada, "alpha", "reviewer");

			yield* say(space, [paused(limit(now + 90_500))]);

			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toEqual({
				status: 429,
				body: { code: "plan.limit", message: limit(0).message, retryAfterSeconds: 91 },
			});

			// What is left as each post is refused, never what was left as the word came.
			holdWorkspace(space, now + 60_000);
			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toMatchObject({
				body: { retryAfterSeconds: 31 },
			});
		}),
	);

	it.effect("can reply, label, release, claim, read and wait", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			const batches = countThreads(space);
			const token = yield* tokenVia(ada, "alpha", "reviewer");
			const { thread } = yield* postVia(ada, { as: token, text: "Opened before" });

			yield* say(space, [paused(subscribe(now + DAY))]);

			yield* postVia(ada, { as: token, thread, text: "A reply", to: ["builder"] });
			yield* postVia(ada, { as: token, thread, labels: { state: "done" } });
			yield* claimThreadNow(ada, token, thread);
			yield* releaseNow(ada, { as: token, thread, text: "Done with it" });
			expect((yield* readVia(ada, { board: "alpha" })).entries.map(({ kind }) => kind)).toEqual([
				"claimed",
				"opened",
				"post",
				"reply",
				"labels",
				"claimed",
				"reply",
				"released",
			]);

			const builder = yield* tokenVia(ada, "alpha", "builder");

			expect((yield* waitNow(ada, { as: builder })).entries).toHaveLength(1);
			// And none of it counts.
			expect(yield* query(boardIn(space, "alpha"), "SELECT * FROM count_outbox")).toHaveLength(1);
			expect(batches).toEqual([]);
		}),
	);

	it.effect("writes nothing and no count row by a post refused, nor opens the board with it", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);

			countThreads(space);

			const token = yield* tokenVia(ada, "alpha", "reviewer");

			yield* say(space, [paused(subscribe(now + DAY))]);
			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toEqual(refusal);

			const board = boardIn(space, "alpha");

			expect(yield* query(board, "SELECT kind FROM entries")).toEqual([{ kind: "claimed" }]);
			expect(yield* query(board, "SELECT * FROM count_outbox")).toEqual([]);
			expect((yield* boardsVia(ada)).boards).toEqual([]);
		}),
	);

	it.effect("is let post again at the pause's end, without another word", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			const token = yield* tokenVia(ada, "alpha", "reviewer");
			const end = now + 60_000;

			yield* say(space, [paused(subscribe(end))]);
			holdWorkspace(space, end - 1);
			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toEqual(refusal);

			holdWorkspace(space, end);
			yield* postVia(ada, { as: token, text: "The plan" });
		}),
	);
});

describe("the host's words", () => {
	it.effect("a carry-on at revision 6 before a pause at revision 5 stays carried on", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			const token = yield* tokenVia(ada, "alpha", "reviewer");

			yield* say(space, [carriesOn], 6);
			yield* say(space, [paused(subscribe(now + DAY))], 5);

			const kept = [
				{ person: ADA.id, revision: 6, until: null, status: null, code: null, message: null },
			];

			expect(yield* wordsIn(space, "alpha")).toEqual({ directory: kept, board: kept });
			yield* postVia(ada, { as: token, text: "The plan" });
		}),
	);

	it.effect("a later word lands over an earlier, and the same revision again changes nothing", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			const token = yield* tokenVia(ada, "alpha", "reviewer");
			const words = [paused(subscribe(now + DAY)), paused(limit(now + DAY), BO.id)];

			yield* say(space, words, 5);

			const first = yield* wordsIn(space, "alpha");

			yield* say(space, words, 5);
			expect(yield* wordsIn(space, "alpha")).toEqual(first);
			expect(first.directory).toHaveLength(2);
			expect(first.board).toEqual(first.directory);

			yield* say(space, [carriesOn], 6);
			yield* postVia(ada, { as: token, text: "The plan" });
		}),
	);

	it.effect("a board made after the word gets it at its first claim", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);

			yield* say(space, [paused(subscribe(now + DAY))]);

			const token = yield* tokenVia(ada, "late", "reviewer");

			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toEqual(refusal);
		}),
	);

	it.live("a board that reaches the directory during the fan-out still gets the word", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);
			// The directory has answered the board's claim, with no word yet, and the board hasn't heard.
			const gate = hangAt(space, "after reached");
			const claiming = Effect.runPromise(claimVia(ada, { board: "alpha", name: "reviewer" }));

			yield* until(gate.held, "held the claim at the directory");
			yield* say(space, [paused(subscribe(now + DAY))]);
			gate.letGo();

			const { token } = yield* Effect.promise(() => claiming);

			expect(yield* Effect.flip(postVia(ada, { as: token, text: "The plan" }))).toEqual(refusal);
		}),
	);

	it.live("an older word a claim brings late never lands over the fan-out's later one", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const ada = callerIn(space);

			yield* say(space, [paused(subscribe(now + DAY))], 5);

			const gate = hangAt(space, "after reached");
			const claiming = Effect.runPromise(claimVia(ada, { board: "alpha", name: "reviewer" }));

			yield* until(gate.held, "held the claim at the directory");
			yield* say(space, [carriesOn], 6);
			gate.letGo();

			const { token } = yield* Effect.promise(() => claiming);

			yield* postVia(ada, { as: token, text: "The plan" });
		}),
	);

	it.effect("a word for a workspace with no boards is kept", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();

			yield* say(space, [paused(subscribe(now + DAY))]);
			expect(yield* directoryRows(space, "pause_words")).toEqual([
				{ person: ADA.id, revision: 5, ...subscribe(now + DAY) },
			]);
			expect(yield* directoryRows(space, "boards")).toEqual([]);
		}),
	);

	it.effect("removePerson drops the person's word, and erase every word", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();

			yield* tokenVia(callerIn(space), "alpha", "reviewer");
			yield* say(space, [paused(subscribe(now + DAY)), paused(limit(now + DAY), BO.id)]);

			yield* Effect.promise(() => core().removePerson(space, ADA.id));

			const left = yield* wordsIn(space, "alpha");

			expect(left.directory.map(({ person }) => person)).toEqual([BO.id]);
			expect(left.board.map(({ person }) => person)).toEqual([BO.id]);

			yield* Effect.promise(() => core().erase(space));
			expect(yield* wordsIn(space, "alpha")).toEqual({ directory: [], board: [] });
		}),
	);

	it.effect("a word the server's stores refuse is refused, and kept nowhere", () =>
		Effect.gen(function* () {
			const { space, now } = heldSpace();
			const good = subscribe(now + DAY);
			const last = Date.UTC(2100, 0, 1);

			const cases: ReadonlyArray<readonly [Pause | null, number, boolean]> = [
				[good, 5, true],
				[null, 0, true],
				[{ ...good, until: last, status: 400 }, 5, true],
				[{ ...good, until: 0, status: 599 }, 5, true],
				[{ ...good, until: last + 1 }, 5, false],
				[{ ...good, until: -1 }, 5, false],
				[{ ...good, until: now + 0.5 }, 5, false],
				[{ ...good, status: 399 }, 5, false],
				[{ ...good, status: 600 }, 5, false],
				[{ ...good, status: 402.5 }, 5, false],
				[good, -1, false],
				[good, 5.5, false],
			];

			const here = Schema.is(KeepWordsArguments);

			for (const [pause, revision, taken] of cases) {
				const said = [{ person: ADA.id, pause }];

				expect(here({ said, revision }), JSON.stringify([pause, revision])).toBe(taken);

				// As the server's own stores read the same word.
				const there = yield* Effect.exit(
					Effect.suspend(() => readArguments("setPauses", [said, revision])),
				);

				expect(Exit.isSuccess(there), JSON.stringify([pause, revision])).toBe(taken);
			}

			yield* Effect.promise(() =>
				expect(core().pause(space, [paused({ ...good, status: 399 })], 5)).rejects.toMatchObject({
					code: "CallDied",
				}),
			);
			expect(yield* directoryRows(space, "pause_words")).toEqual([]);
		}),
	);

	it.effect("an old board's reached still gets a boolean from a new directory", () =>
		Effect.promise(async () => {
			const { space, now } = heldSpace();

			await core().pause(space, [paused(subscribe(now + DAY))], 5);

			// As a 0.11.4 board calls it: its own operation, read as a boolean alone.
			expect(
				await runInDurableObject(exports.Directory.getByName(space), async (directory) =>
					directory.call(
						"reached",
						{ board: "alpha", person: ADA.id },
						{ revision: REVISION, build: undefined },
					),
				),
			).toMatchObject({ value: true });
		}),
	);
});
