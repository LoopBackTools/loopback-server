import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import {
	Claimed as Claimed091,
	Page as Page091,
	Posted as Posted091,
	Released as Released091,
} from "@loopbacktools/messages-091/contract/schema";
import { recording } from "../core/messages.ts";
import { r1In } from "../core/owed.ts";
import {
	answerOf,
	DRIVER_010,
	EXAMPLES,
	holdingThrough,
	isRefused,
	neverShownIn,
	play,
	refusing,
	Sequence,
	withoutBoardReads,
} from "../core-heavy/model.ts";
import type { Driver } from "../core-heavy/model.ts";
import { core091 } from "./stores.ts";

/**
 * The invariant property (the design's T9; test/core-heavy/model.ts) against the published 0.9.1's
 * core, its agents following 0.9.1's moves: the incident's scenario, and the seeds that find it
 * there, are pinned and seen to break the property on 0.9.1, as an agent following its moves is
 * never shown the reply a board read's `after` skipped, and to keep it on this code.
 */

/** A wait task's state as 0.9.1 answers it. */
const State = Schema.NullOr(Schema.Struct({ status: Schema.String }));

/** 0.9.1's core over 0.9.1's own stores, whose board keeps no owed rows, receipts or marks, and no held clock. */
const DRIVER_091: Driver = {
	owes: false,
	callerOf: (space, person) => r1In(space, person),
	hold: () => Effect.void,
	alarm: () => Effect.void,
	claim: (caller, name, take) =>
		Effect.map(
			refusing(
				core091().claim(caller, take ? { board: "b", name, take } : { board: "b", name }),
				Claimed091,
			),
			(claimed) => (isRefused(claimed) ? claimed : { token: claimed.token, epoch: claimed.epoch }),
		),
	claimThread: (caller, token, thread) =>
		Effect.map(refusing(core091().claim(caller, { as: token, thread }), Schema.Json), (claimed) =>
			isRefused(claimed) ? claimed : true,
		),
	post: (caller, input) => refusing(core091().post(caller, input), Posted091),
	held: (caller, input, budgetMs) =>
		Effect.map(
			refusing(core091().wait(caller, input, recording(budgetMs, budgetMs).wait), Page091),
			(page) => (isRefused(page) ? page : answerOf(page)),
		),
	holding: (caller, input) =>
		holdingThrough((wait) => core091().wait(caller, input, wait), Page091),
	startWait: (caller, input) =>
		refusing(core091().startWait(caller, input), Schema.Struct({ taskId: Schema.String })),
	checkWait: (caller, taskId, budgetMs) =>
		Effect.map(
			refusing(core091().checkWait(caller, taskId, recording(budgetMs, budgetMs).wait), State),
			(state) => (state === null || isRefused(state) ? null : state.status),
		),
	waitResult: (caller, taskId) =>
		Effect.map(refusing(core091().waitResult(caller, taskId), Schema.NullOr(Page091)), (page) =>
			page === null || isRefused(page) ? page : answerOf(page),
		),
	cancelWait: (caller, taskId) =>
		Effect.asVoid(refusing(core091().cancelWait(caller, taskId), Schema.Json)),
	readFor: (caller, input) =>
		Effect.map(refusing(core091().read(caller, input), Page091), (page) =>
			isRefused(page) ? page : answerOf(page),
		),
	readBoard: (caller, input) =>
		Effect.map(refusing(core091().read(caller, input), Page091), (page) =>
			isRefused(page) ? page : answerOf(page),
		),
	release: (caller, input) =>
		Effect.map(refusing(core091().release(caller, input), Released091), (released) =>
			isRefused(released) ? released : {},
		),
	owedOf: () => Effect.succeed([]),
};

/**
 * Seeds whose one sequence finds the incident on 0.9.1: a board read's head, taken as the next wait's
 * `after`, has an agent that follows 0.9.1's moves never shown what reached its name, which the same
 * sequence without its board reads shows. Found by drawing seeds 1 to 600 against 0.9.1.
 */
const PINNED = [3, 310, 461, 596];

/**
 * What a sequence breaks on 0.9.1 for the incident's reason: the entries an agent following its
 * moves was never shown, which it is shown once the board reads that fed its waits' `after` are gone.
 */
const incident = (sequence: Sequence) =>
	Effect.gen(function* () {
		const withReads = neverShownIn((yield* play(DRIVER_091, sequence)).broken);
		const without = neverShownIn((yield* play(DRIVER_091, withoutBoardReads(sequence))).broken);

		return withReads.filter((each) => !without.includes(each));
	});

describe("the invariant property against the published 0.9.1", () => {
	it.live("breaks on the incident's own steps, and holds on this code", () =>
		Effect.gen(function* () {
			const example = EXAMPLES.find(({ scenario }) => scenario === "T1");

			if (example === undefined) {
				return yield* Effect.die(new Error("No T1 scenario."));
			}

			expect(yield* incident(example.sequence)).not.toEqual([]);
			expect((yield* play(DRIVER_010, example.sequence)).broken).toEqual([]);
		}),
	);

	it.live("breaks on each pinned seed for the incident's reason, and holds on this code", () =>
		Effect.gen(function* () {
			for (const seed of PINNED) {
				const [sequence] = yield* Arbitrary.sampleEffect(Arbitrary.schema(Sequence), {
					seed,
					count: 1,
				});

				if (sequence === undefined) {
					return yield* Effect.die(new Error(`Seed ${seed} drew nothing.`));
				}

				expect(yield* incident(sequence), `seed ${seed} on 0.9.1`).not.toEqual([]);
				expect((yield* play(DRIVER_010, sequence)).broken, `seed ${seed} on this code`).toEqual([]);
			}
		}),
	);
});
