import { askKey, permissionsOf, UNSHARED } from "@loopbacktools/contract";
import type { Audience, Me } from "@loopbacktools/contract";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Caller } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { drain, personStub, renameAsk } from "./stores.ts";

/**
 * Whatever a workspace's people share, each of them is listed exactly the asks they may see: their
 * own, and those of everyone else whose audience names them, by the workspace or a group they're
 * in. The lists are paged to their end, a few asks at a time, through the core, as an inbox reads
 * them; and the check is `permissionsOf`, the one rule every part of a deployment refuses and draws
 * by.
 */

const PEOPLE = ["ada", "bo", "cy"] as const;

type Person = (typeof PEOPLE)[number];

/** A number from `minimum` to `maximum`. */
const between = (minimum: number, maximum: number) =>
	Schema.Int.check(Schema.isBetween({ minimum, maximum }));

/**
 * A workspace's people, its groups, and the asks they open: two or three groups, each holding one
 * to three of the people, and four to twelve asks, each by any of them, open or closed, and some
 * given the id of an earlier ask of someone else's (`twinOf`, by index), placed a second after it.
 * Who an ask is shared with is drawn from `audience`, 0 to 9: no one below 2, the whole workspace
 * below 4, and otherwise one or two of the groups (`groups`, by index into the world's), so most
 * asks are shared with some groups and not others. Then most worlds hold someone in a group an ask
 * isn't shared with, whom a check that let any group's member see any group's ask would list it:
 * the listing tells the two apart.
 */
const worldArbitrary = Schema.Struct({
	groups: Schema.Array(
		Schema.Array(Schema.Literals(PEOPLE)).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
	).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
	asks: Schema.Array(
		Schema.Struct({
			asker: Schema.Literals(PEOPLE),
			closed: Schema.Boolean,
			audience: between(0, 9),
			groups: Schema.Array(between(0, 2)).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
			canDecide: Schema.Boolean,
			twinOf: Schema.NullOr(between(0, 11)),
		}),
	).check(Schema.isMinLength(4), Schema.isMaxLength(12)),
});

type World = typeof worldArbitrary.Type;

/**
 * Who an ask is shared with, as the world says: no one, which it opened with, the whole workspace,
 * or each of its groups once, in order, as a store keeps them.
 */
const audienceOf = (spec: World["asks"][number], groupIds: ReadonlyArray<string>): Audience => {
	if (spec.audience < 2) {
		return UNSHARED;
	}

	if (spec.audience < 4) {
		return { workspace: true, groups: [], canDecide: spec.canDecide };
	}

	const groups = spec.groups.flatMap((index) => groupIds[index % groupIds.length] ?? []);

	return { workspace: false, groups: [...new Set(groups)].toSorted(), canDecide: spec.canDecide };
};

/** A group the caller makes and fills, through the core. */
const made = (caller: Caller, index: number, members: ReadonlyArray<string>) =>
	Effect.promise(async () => {
		const created = await core().Groups_create(caller, { name: `Group ${index}` });

		if (created.status !== 201) {
			throw new Error(JSON.stringify(created.body));
		}

		const set = await core().Groups_setMembers(caller, {
			id: created.body.id,
			members: [...new Set(members)],
		});

		if (set.status !== 200) {
			throw new Error(JSON.stringify(set.body));
		}

		return created.body.id;
	});

/** A question the caller's agent opens, and closes when `closed`: its id and when it last moved. */
const opened = (caller: Caller, index: number, closed: boolean) =>
	Effect.promise(async () => {
		const outcome = await core().askQuestion(
			caller,
			{
				questions: [{ question: `Ask ${index}?` }],
				project: "property",
			},
			undefined,
			undefined,
			undefined,
		);

		if (outcome.outcome !== "started") {
			throw new Error(outcome.outcome);
		}

		if (closed) {
			const done = await core().closeAsk(caller, { askId: outcome.askId, reason: "Closed." });

			if (done.outcome !== "done") {
				throw new Error(done.outcome);
			}
		}

		const read = await core().Asks_read(caller, { id: outcome.askId, owner: caller.actor.id });

		if (read.status !== 200) {
			throw new Error(JSON.stringify(read.body));
		}

		return { id: outcome.askId, at: Date.parse(read.body.closedAt ?? read.body.createdAt) };
	});

/** Every ask of one of the caller's lists, paged through three at a time to its end. */
const listed = (caller: Caller, list: "open" | "recent") =>
	Effect.promise(async () => {
		const keys: Array<string> = [];
		let before: string | undefined;

		for (let pages = 0; pages < 50; pages += 1) {
			const listing = list === "open" ? { limit: 3, open: true } : { limit: 3 };

			// oxlint-disable-next-line no-await-in-loop -- each page is read from where the page before it ended
			const page = await core().Asks_list(
				caller,
				before === undefined ? listing : { ...listing, before },
			);

			if (page.status !== 200) {
				throw new Error(JSON.stringify(page.body));
			}

			keys.push(...page.body.items.map(askKey));
			before = page.body.nextBefore;

			if (before === undefined) {
				return keys;
			}
		}

		throw new Error("The list never ended.");
	});

/** Builds the world in a fresh workspace, through the core, and drains every store's relay. */
const built = (world: World) =>
	Effect.gen(function* () {
		const space = crypto.randomUUID();

		// SAFETY: the record holds a caller for each of PEOPLE, by their name.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.fromEntries types its keys as strings; telling each is a Person would add a refusal the test doesn't make today
		const callers = Object.fromEntries(
			PEOPLE.map((person) => [person, callerFor(person, space)]),
		) as Record<Person, Caller>;

		const groupIds: Array<string> = [];

		for (const [index, members] of world.groups.entries()) {
			groupIds.push(yield* made(callers.ada, index, members));
		}

		const asks: Array<{ id: string; asker: Person; at: number; audience: Audience }> = [];

		for (const [index, spec] of world.asks.entries()) {
			const ask = yield* opened(callers[spec.asker], index, spec.closed);
			asks.push({ ...ask, asker: spec.asker, audience: audienceOf(spec, groupIds) });
		}

		// Some take the id of an earlier ask of another person's, a second after every ask holding it.
		for (const [index, spec] of world.asks.entries()) {
			const twin = spec.twinOf === null ? undefined : asks[spec.twinOf];
			const ask = asks[index];

			if (twin === undefined || ask === undefined || spec.twinOf === null) {
				continue;
			}

			if (spec.twinOf >= index) {
				continue;
			}

			const holding = asks.filter((other) => other.id === twin.id);

			if (holding.some((other) => other.asker === ask.asker)) {
				continue;
			}

			const at = Math.max(...holding.map((other) => other.at)) + 1000;
			yield* Effect.promise(() => renameAsk(space, ask.asker, ask.id, twin.id, { at }));
			ask.id = twin.id;
			ask.at = at;
		}

		for (const ask of asks) {
			if (ask.audience === UNSHARED) {
				continue;
			}

			const set = yield* Effect.promise(async () =>
				core().Asks_setAudience(callers[ask.asker], {
					id: ask.id,
					owner: ask.asker,
					...ask.audience,
				}),
			);

			if (set.status !== 200) {
				throw new Error(JSON.stringify(set.body));
			}

			// The store keeps the audience the world says, as the check reads it, and lets no one decide.
			expect(set.body.audience).toEqual({ ...ask.audience, canDecide: false });
		}

		for (const person of PEOPLE) {
			yield* Effect.promise(() => drain(personStub(space, person), "relay"));
		}

		return { callers, groupIds, asks };
	});

describe("an ask's audience, whatever is shared", () => {
	it.effect.prop(
		"lists exactly the asks the check allows",
		{ world: worldArbitrary },
		({ world }) =>
			Effect.gen(function* () {
				const { callers, groupIds, asks } = yield* built(world);

				for (const person of PEOPLE) {
					const me: Me = {
						id: person,
						groups: groupIds.filter((_, index) => world.groups[index]?.includes(person)),
					};

					const keys = [
						...(yield* listed(callers[person], "open")),
						...(yield* listed(callers[person], "recent")),
					];

					const allowed = asks
						.filter(
							(ask) =>
								permissionsOf({ owner: ask.asker, audience: ask.audience, hook: false }, me).see,
						)
						.map((ask) => askKey({ id: ask.id, owner: ask.asker }));

					expect(keys.toSorted(), person).toEqual(allowed.toSorted());
				}
			}),
		{ timeout: 240_000, arbitrary: { runs: 20 } },
	);
});
