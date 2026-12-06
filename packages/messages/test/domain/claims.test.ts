import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { NameState } from "../../src/domain/claims.ts";
import {
	checkHolder,
	isLive,
	lapsed,
	released,
	renewed,
	takeName,
	takeThread,
} from "../../src/domain/claims.ts";
import { NAME_LEASE_MS, RENEW_BELOW_MS } from "../../src/domain/limits.ts";

const held = (over: Partial<NameState> = {}): NameState => ({
	name: "ada",
	owner: "p1",
	epoch: 1,
	holder: { person: "p1", heardAt: 1000 },
	...over,
});

describe("names", () => {
	it.effect("gives a free name to the first person and makes them its owner", () =>
		Effect.gen(function* () {
			const { next, kind } = yield* takeName(undefined, "p1", false, 5000, "ada", NAME_LEASE_MS);
			expect(kind).toBe("claimed");
			expect(next).toEqual({
				name: "ada",
				owner: "p1",
				epoch: 1,
				holder: { person: "p1", heardAt: 5000 },
			});
		}),
	);

	it.effect("refuses another person's agent while the name is owned, live or not", () =>
		Effect.gen(function* () {
			const live = yield* Effect.flip(takeName(held(), "p2", true, 2000, "ada", NAME_LEASE_MS));
			expect(live._tag).toBe("NameOwned");
			const after = 1000 + NAME_LEASE_MS + 1;

			const lapsedRefusal = yield* Effect.flip(
				takeName(held(), "p2", true, after, "ada", NAME_LEASE_MS),
			);

			expect(lapsedRefusal._tag).toBe("NameOwned");
			expect(lapsedRefusal).toMatchObject({ name: "ada" });
		}),
	);

	it.effect("refuses the owner's second agent while the name is live, unless it takes over", () =>
		Effect.gen(function* () {
			const refused = yield* Effect.flip(takeName(held(), "p1", false, 2000, "ada", NAME_LEASE_MS));
			expect(refused._tag).toBe("NameHeld");
			const { next, kind } = yield* takeName(held(), "p1", true, 2000, "ada", NAME_LEASE_MS);
			expect(kind).toBe("taken_over");
			expect(next.epoch).toBe(2);
			expect(next.holder).toEqual({ person: "p1", heardAt: 2000 });
		}),
	);

	it.effect("lets the owner's next agent take a lapsed name without take", () =>
		Effect.gen(function* () {
			const now = 1000 + NAME_LEASE_MS;
			const { next, kind } = yield* takeName(held(), "p1", false, now, "ada", NAME_LEASE_MS);
			expect(kind).toBe("claimed");
			expect(next.epoch).toBe(2);
			const afterLapse = yield* takeName(lapsed(held()), "p1", false, now, "ada", NAME_LEASE_MS);
			expect(afterLapse.next.epoch).toBe(2);
		}),
	);

	it.effect("lets anyone take a released name", () =>
		Effect.gen(function* () {
			const { next, kind } = yield* takeName(
				released(held()),
				"p2",
				false,
				2000,
				"ada",
				NAME_LEASE_MS,
			);

			expect(kind).toBe("claimed");
			expect(next.owner).toBe("p2");
			expect(next.epoch).toBe(2);
		}),
	);

	it.effect("refuses a token from an ended epoch as claim.lost", () =>
		Effect.gen(function* () {
			const token = { epoch: 1, person: "p1" };

			const takenOver = yield* Effect.flip(
				checkHolder(held({ epoch: 2 }), token, "p1", 2000, NAME_LEASE_MS),
			);

			expect(takenOver._tag).toBe("ClaimLost");

			const gone = yield* Effect.flip(
				checkHolder(released(held()), token, "p1", 2000, NAME_LEASE_MS),
			);

			expect(gone._tag).toBe("ClaimLost");

			const lapsedOld = yield* Effect.flip(
				checkHolder(held(), token, "p1", 1000 + NAME_LEASE_MS, NAME_LEASE_MS),
			);

			expect(lapsedOld._tag).toBe("ClaimLost");
			const ok = yield* checkHolder(held(), token, "p1", 2000, NAME_LEASE_MS);
			expect(ok.epoch).toBe(1);
		}),
	);

	it.effect("refuses another person's token as name.not_held, saying nothing of the name", () =>
		Effect.gen(function* () {
			const other = yield* Effect.flip(
				checkHolder(held(), { epoch: 1, person: "p2" }, "p2", 2000, NAME_LEASE_MS),
			);

			expect(other._tag).toBe("NameNotHeld");
			expect(Object.keys(other)).not.toContain("name");
			expect(JSON.stringify(other)).not.toContain("ada");

			const unknown = yield* Effect.flip(
				checkHolder(undefined, { epoch: 1, person: "p1" }, "p1", 2000, NAME_LEASE_MS),
			);

			expect(unknown._tag).toBe("NameNotHeld");

			const mismatched = yield* Effect.flip(
				checkHolder(held(), { epoch: 1, person: "p1" }, "p2", 2000, NAME_LEASE_MS),
			);

			expect(mismatched._tag).toBe("NameNotHeld");
		}),
	);

	it.effect("refuses the old token as claim.lost after another person took the released name", () =>
		Effect.gen(function* () {
			const { next } = yield* takeName(released(held()), "p2", false, 2000, "ada", NAME_LEASE_MS);

			const refused = yield* Effect.flip(
				checkHolder(next, { epoch: 1, person: "p1" }, "p1", 2500, NAME_LEASE_MS),
			);

			expect(refused._tag).toBe("ClaimLost");
			expect(JSON.stringify(refused)).not.toContain("p2");
		}),
	);

	it.effect("refuses a token from an epoch the name hasn't reached as name.not_held", () =>
		Effect.gen(function* () {
			const refused = yield* Effect.flip(
				checkHolder(held(), { epoch: 2, person: "p1" }, "p1", 2000, NAME_LEASE_MS),
			);

			expect(refused._tag).toBe("NameNotHeld");
		}),
	);

	it("is live until exactly NAME_LEASE_MS after it was heard from, and not at it", () => {
		const state = held({ holder: { person: "p1", heardAt: 10_000 } });
		expect(isLive(state, 10_000 + NAME_LEASE_MS - 1, NAME_LEASE_MS)).toBe(true);
		expect(isLive(state, 10_000 + NAME_LEASE_MS, NAME_LEASE_MS)).toBe(false);
		expect(isLive(lapsed(state), 10_000, NAME_LEASE_MS)).toBe(false);
	});

	it("renews only when less than RENEW_BELOW_MS is left", () => {
		const state = held({ holder: { person: "p1", heardAt: 10_000 } });
		const left = NAME_LEASE_MS - RENEW_BELOW_MS;
		expect(renewed(state, 10_000 + left - 1, NAME_LEASE_MS)).toBeNull();
		expect(renewed(state, 10_000 + left, NAME_LEASE_MS)).toBeNull();
		const next = renewed(state, 10_000 + left + 1, NAME_LEASE_MS);
		expect(next?.holder?.heardAt).toBe(10_000 + left + 1);
		expect(next?.epoch).toBe(1);
		expect(renewed(lapsed(state), 10_000, NAME_LEASE_MS)).toBeNull();
	});

	it("releases and lapses as the spec says", () => {
		expect(released(held({ epoch: 3 }))).toEqual({
			name: "ada",
			owner: null,
			epoch: 3,
			holder: null,
		});
		expect(lapsed(held({ epoch: 3 }))).toEqual({
			name: "ada",
			owner: "p1",
			epoch: 3,
			holder: null,
		});
	});
});

describe("threads", () => {
	it.effect("refuses a thread held by a live name and gives one held by a lapsed name", () =>
		Effect.gen(function* () {
			const refused = yield* Effect.flip(
				takeThread({ heldBy: "ada", epoch: 1 }, "bob", () => true, "t1"),
			);

			expect(refused._tag).toBe("ThreadHeld");
			expect(refused).toMatchObject({ thread: "t1" });
			const given = yield* takeThread({ heldBy: "ada", epoch: 1 }, "bob", () => false, "t1");
			expect(given).toEqual({ heldBy: "bob", epoch: 2 });
			const free = yield* takeThread({ heldBy: null, epoch: 4 }, "bob", () => true, "t1");
			expect(free).toEqual({ heldBy: "bob", epoch: 5 });
		}),
	);

	it.effect("keeps a thread and its epoch for a name claiming again after its lapse", () =>
		Effect.gen(function* () {
			const again = yield* takeThread({ heldBy: "ada", epoch: 3 }, "ada", () => false, "t1");

			expect(again).toEqual({ heldBy: "ada", epoch: 3 });
		}),
	);

	it.effect("keeps a thread's epoch when its holder claims it again", () =>
		Effect.gen(function* () {
			const again = yield* takeThread({ heldBy: "ada", epoch: 3 }, "ada", () => true, "t1");
			expect(again).toEqual({ heldBy: "ada", epoch: 3 });
		}),
	);
});
