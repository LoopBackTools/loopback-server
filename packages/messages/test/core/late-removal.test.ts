import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Exit, Fiber } from "effect";
import type { Person } from "../../src/contract/schema.ts";
import { REVISION } from "../../src/contract/schema.ts";
import type { DirectoryOperation } from "../../src/core/directory.ts";
import { decodeExit } from "../../src/core/rpc.ts";
import { ADA, BO, rowsOf, stubOf } from "./board.ts";
import { hangAt } from "./landing.ts";
import {
	boardIn,
	callerIn,
	claimVia,
	core,
	directoryRows,
	freshSpace,
	postVia,
	rawCore,
	readVia,
	releaseVia,
	startWaitVia,
	tokenVia,
	until,
} from "./messages.ts";

/**
 * A person's removal that comes late to a workspace's boards, once they are back, takes nothing of
 * theirs since: each removal goes by a number, and whatever a board holds of a person was let in with
 * the number of their last one (docs/messages.md, "When someone leaves").
 */

/** What every text Ada's agents write once she is back carries. */
const SINCE = "written since she came back";

const removing = (space: string, person: string, removal?: number) =>
	Effect.promise(() =>
		core().removePerson(space, person, removal === undefined ? undefined : { removal }),
	);

/** The host's word that the person is paused, which the directory keeps. */
const pausing = (space: string, person: string) =>
	Effect.promise(() =>
		core().pause(
			space,
			[
				{
					person,
					pause: {
						until: Date.now() + 60_000,
						status: 402,
						code: "seats.over",
						message: "Full.",
					},
				},
			],
			1,
		),
	);

/** What a host's call failed with; one that went ahead fails the test. */
const failureOf = <A>(call: () => Promise<A>) =>
	Effect.map(Effect.flip(Effect.tryPromise(call)), ({ cause }) => cause);

/** A removal that came late, where `standing` is the highest number the directory holds. */
const late = (standing: number) => ({ error: { code: "RemovalLate", standing } });

/** What the directory holds of removals. */
const removalsOf = (space: string) =>
	Effect.all({
		marks: Effect.map(directoryRows(space, "removals"), (rows) =>
			rows.map(({ person, place }) => ({ person, place })),
		),
		last: directoryRows(space, "last_removals"),
		counts: Effect.map(directoryRows(space, "removal_counts"), ([row]) => ({
			given: row?.given,
			begun: row?.begun,
		})),
	});

/** Runs SQL in the directory of `space`, as code before the numbers would have left it. */
const inDirectoryOf = (space: string, ...statements: ReadonlyArray<string>) =>
	Effect.promise(() =>
		runInDurableObject(exports.Directory.getByName(space), (_directory, { storage }) => {
			for (const statement of statements) {
				storage.sql.exec(statement);
			}
		}),
	);

/** One of the person's agents, holding `name` on the board, having posted `text`. */
const writes = (space: string, person: Person, board: string, name: string, text: string) =>
	Effect.gen(function* () {
		const token = yield* tokenVia(callerIn(space, person), board, name);
		yield* postVia(callerIn(space, person), { as: token, text });

		return token;
	});

describe("a removal that comes late", () => {
	it.live("sets no mark, and drops no word, of someone back who has been on no board since", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");
			yield* removing(space, ADA.id, 6);
			// Someone else's, so that the highest number held isn't hers.
			yield* removing(space, BO.id, 9);

			yield* pausing(space, ADA.id);
			const kept = yield* directoryRows(space, "pause_words");
			expect(kept).toHaveLength(1);

			// An earlier one, and the very one that is done, arriving again.
			for (const removal of [5, 6]) {
				expect(
					yield* failureOf(() => core().removePerson(space, ADA.id, { removal })),
				).toMatchObject(late(9));
			}

			expect(yield* directoryRows(space, "pause_words")).toEqual(kept);
			expect((yield* removalsOf(space)).marks).toEqual([]);
			yield* tokenVia(callerIn(space), "beta", "reviewer");
		}),
	);

	it.each([
		["released", undefined],
		["released, and claimed by another person since", BO],
	] as const)("leaves all she wrote under a name she has %s", (_, next) =>
		Effect.runPromise(
			Effect.gen(function* () {
				const space = freshSpace();
				const alpha = boardIn(space, "alpha");
				const ada = callerIn(space);
				yield* writes(space, ADA, "alpha", "reviewer", "Before she went");

				// The fifth has begun and knows its boards, and hangs before it reaches one.
				const fifth = hangAt(space, "after begun");

				const running = yield* Effect.forkDetach(
					failureOf(() => core().removePerson(space, ADA.id, { removal: 5 })),
				);

				yield* until(fifth.held, "held the fifth removal once it had begun");
				yield* removing(space, ADA.id, 6);
				yield* removing(space, "cy", 9);

				const token = yield* writes(space, ADA, "alpha", "reviewer", SINCE);
				yield* startWaitVia(ada, { board: "alpha", everything: true });
				yield* releaseVia(ada, { as: token });

				if (next !== undefined) {
					yield* tokenVia(callerIn(space, next), "alpha", "reviewer");
				}

				const held = ["entries", "wait_tasks", "person_keys", "names", "people", "holders"];
				const before = yield* Effect.forEach(held, (table) => rowsOf(alpha, table));
				fifth.letGo();

				expect(yield* Fiber.join(running)).toMatchObject(late(9));
				expect(yield* Effect.forEach(held, (table) => rowsOf(alpha, table))).toEqual(before);

				// And it still opens: her key stayed.
				const { entries } = yield* readVia(callerIn(space, BO), { board: "alpha" });
				expect(entries.flatMap((entry) => (entry.kind === "post" ? [entry.text] : []))).toEqual([
					SINCE,
				]);
			}),
		),
	);

	it.live("takes nothing since, where another run of the very same one has ended it", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const alpha = boardIn(space, "alpha");
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");

			const first = hangAt(space, "after begun");
			const running = core().removePerson(space, ADA.id, { removal: 6 });
			yield* until(first.held, "held the first run once it had begun");
			yield* removing(space, ADA.id, 6);

			yield* writes(space, ADA, "alpha", "reviewer", SINCE);
			yield* pausing(space, ADA.id);

			const held = Effect.all([
				...["entries", "person_keys", "names", "people"].map((table) => rowsOf(alpha, table)),
				directoryRows(space, "pause_words"),
			]);

			const before = yield* held;
			first.letGo();
			yield* Effect.promise(() => running);

			expect(yield* held).toEqual(before);
		}),
	);

	it.live("lets no claim past that was on its way, whichever number came first", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const alpha = boardIn(space, "alpha");
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");
			yield* writes(space, BO, "alpha", "builder", "Before he went");
			yield* removing(space, BO.id, 7);
			yield* pausing(space, ADA.id);

			const claiming = hangAt(space, "after reached");
			const claim = core().claim(callerIn(space), { board: "alpha", name: "scout" });
			yield* until(claiming.held, "held the directory's answer to the claim");
			yield* removing(space, ADA.id, 6);
			claiming.letGo();

			expect(yield* failureOf(() => claim)).toMatchObject({ error: { code: "StoreUnreachable" } });
			expect(yield* rowsOf(alpha, "people")).toEqual([]);
			// The word the directory told it of her neither.
			expect(yield* rowsOf(alpha, "pause_words")).toEqual([]);

			// Made again, once she is let in again, it goes through.
			yield* claimVia(callerIn(space), { board: "alpha", name: "scout" });
			expect(yield* rowsOf(alpha, "people")).toEqual([{ person: ADA.id, removal: 6 }]);
		}),
	);
});

describe("many removals", () => {
	it.live("all end at the first try, and hold up no one who stays", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const alpha = boardIn(space, "alpha");
			const people = Array.from({ length: 10 }, (_, at): Person => ({ id: `person-${at}` }));
			yield* writes(space, BO, "alpha", "builder", "He stays");

			for (const person of people) {
				yield* writes(space, person, "alpha", person.id, "Before they went");
			}

			// The higher the number, the sooner it is sent.
			yield* Effect.all(
				people.map(({ id }, at) => removing(space, id, 20 - at)),
				{ concurrency: "unbounded" },
			);

			expect(yield* rowsOf(alpha, "people")).toEqual([{ person: BO.id, removal: 0 }]);
			expect((yield* removalsOf(space)).marks).toEqual([]);

			// In since before all ten, on a board he knows and on one he doesn't.
			yield* claimVia(callerIn(space, BO), { board: "alpha", name: "second" });
			yield* claimVia(callerIn(space, BO), { board: "beta", name: "second" });
		}),
	);
});

describe("a removal's number", () => {
	it.live("is given by the directory where the host names none, above every one it holds", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");
			yield* removing(space, ADA.id, 4);
			yield* removing(space, BO.id);
			yield* removing(space, ADA.id);

			expect(yield* removalsOf(space)).toEqual({
				marks: [],
				last: [
					{ person: ADA.id, removal: 6 },
					{ person: BO.id, removal: 5 },
				],
				counts: { given: 6, begun: 3 },
			});
		}),
	);

	it.live("is that of the one under way, whose place it keeps", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");

			const first = hangAt(space, "after begun");
			const running = core().removePerson(space, ADA.id);
			yield* until(first.held, "held the first run once it had begun");
			yield* removing(space, ADA.id);
			first.letGo();
			yield* Effect.promise(() => running);

			expect(yield* removalsOf(space)).toEqual({
				marks: [],
				last: [{ person: ADA.id, removal: 1 }],
				counts: { given: 1, begun: 1 },
			});
		}),
	);

	it.each([{ removal: 0 }, { removal: 1.5 }, { removal: "4" }, {}])(
		"is refused when it is anything but a whole number above 0: %j",
		(named) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const space = freshSpace();

					const answer = yield* Effect.promise(() =>
						// SAFETY: a caller over RPC can send anything, which the types here can't say.
						// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the malformed value is the case: the core reads what it is sent, never trusting the type
						rawCore().removePerson(space, ADA.id, named as { removal: number }),
					);

					expect(answer).toMatchObject({ ok: false, error: { code: "CallInvalid" } });
					expect((yield* removalsOf(space)).last).toEqual([]);
				}),
			),
	);

	it.live("goes with the workspace, as it is erased", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");
			yield* removing(space, ADA.id, 4);
			yield* Effect.promise(() => core().erase(space));

			expect(yield* removalsOf(space)).toEqual({
				marks: [],
				last: [],
				counts: { given: 0, begun: 0 },
			});
		}),
	);
});

describe("beside code before the numbers", () => {
	it.live("takes up a removal that code began, and gives it a number and a place", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const alpha = boardIn(space, "alpha");
			yield* writes(space, ADA, "alpha", "reviewer", "Before she went");

			// As that code leaves them: a mark alone in the directory, and no number on the board.
			yield* inDirectoryOf(space, "INSERT INTO removals (person, begun_at) VALUES ('ada', 1)");
			yield* Effect.promise(() =>
				runInDurableObject(stubOf(alpha), (_board, { storage }) => {
					storage.sql.exec("DELETE FROM people");
				}),
			);
			yield* removing(space, ADA.id);

			expect(yield* removalsOf(space)).toEqual({
				marks: [],
				last: [{ person: ADA.id, removal: 1 }],
				counts: { given: 1, begun: 1 },
			});
			expect(yield* rowsOf(alpha, "person_keys")).toEqual([]);
			expect(yield* rowsOf(alpha, "removals_reached")).toEqual([{ id: 1, place: 1 }]);
		}),
	);

	it.live(
		"takes all of someone back whose removal that code began and left, after a rollback",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const alpha = boardIn(space, "alpha");
				yield* writes(space, ADA, "alpha", "reviewer", "Before she went");
				yield* removing(space, ADA.id, 3);
				yield* writes(space, ADA, "alpha", "reviewer", SINCE);

				// That code knows her last number no more than its own mark's.
				yield* inDirectoryOf(space, "INSERT INTO removals (person, begun_at) VALUES ('ada', 1)");

				// The third is done, whatever is under way: it neither goes on nor lets that code's mark go.
				expect(
					yield* failureOf(() => core().removePerson(space, ADA.id, { removal: 3 })),
				).toMatchObject(late(3));
				expect((yield* removalsOf(space)).marks).toEqual([{ person: ADA.id, place: null }]);

				yield* removing(space, ADA.id);

				expect(yield* removalsOf(space)).toEqual({
					marks: [],
					last: [{ person: ADA.id, removal: 4 }],
					counts: { given: 4, begun: 2 },
				});
				expect(yield* rowsOf(alpha, "person_keys")).toEqual([]);
				expect(yield* rowsOf(alpha, "people")).toEqual([]);
			}),
	);

	it.each(["beginRemoval", "endRemoval"] satisfies ReadonlyArray<DirectoryOperation>)(
		"refuses that code's %s, which names no number, to be made again from newer code",
		(operation) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const space = freshSpace();

					const answer = decodeExit(
						yield* Effect.promise(async () =>
							structuredClone(
								await exports.Directory.getByName(space).call(
									operation,
									{ person: ADA.id },
									{ revision: REVISION - 1 },
								),
							),
						),
					);

					expect(Exit.isFailure(answer) && JSON.stringify(answer)).toContain("Outdated");
					expect((yield* removalsOf(space)).marks).toEqual([]);
				}),
			),
	);
});
