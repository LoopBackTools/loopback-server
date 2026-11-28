import { it } from "@effect/vitest";
import { Schema } from "effect";
import { describe, expect } from "vitest";
import {
	allows,
	askKey,
	cursorOf,
	mayManageGroups,
	neededFor,
	peopleOf,
	permissionsOf,
	positionOf,
	principalsOf,
	readerPrincipals,
	UNSHARED,
} from "../src/index.ts";
import type { Me, Reply } from "../src/index.ts";

const people = ["ada", "bo", "cy"] as const;
const groupIds = ["g1", "g2", "g3"] as const;

const audienceArbitrary = Schema.Struct({
	workspace: Schema.Boolean,
	groups: Schema.mutable(Schema.Array(Schema.Literals(groupIds))),
	people: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Literals(people)))),
	canDecide: Schema.Boolean,
});

/**
 * Asks as they are stored: each with its owner and its audience, which may be no one, whether a hook
 * opened it, and whether no agent hears a question back on it, which the store says or leaves out.
 */
const shareableArbitrary = Schema.Struct({
	owner: Schema.Literals(people),
	audience: audienceArbitrary,
	hook: Schema.Boolean,
	unheard: Schema.optionalKey(Schema.Boolean),
});

const meArbitrary = Schema.Struct({
	id: Schema.Literals(people),
	groups: Schema.Array(Schema.Literals(groupIds)),
});

const ada: Me = { id: "ada", groups: ["g1"] };
const bo: Me = { id: "bo", groups: [] };

describe("who may do what with an ask", () => {
	it("lets a person it names see it and ask back, and decide when allowed", () => {
		const ask = {
			owner: "dee",
			audience: { workspace: false, groups: [], people: ["priya"], canDecide: true },
			hook: false,
		};

		expect(permissionsOf(ask, { id: "priya", groups: [] })).toEqual({
			see: true,
			askBack: true,
			decide: true,
			dismiss: false,
			share: false,
		});
		expect(permissionsOf(ask, { id: "marcus", groups: [] }).see).toBe(false);
	});

	it("reads no people from an audience that leaves them out, and carries none when unshared", () => {
		expect(peopleOf({ workspace: true, groups: [], canDecide: false })).toEqual([]);
		expect(peopleOf({ workspace: false, groups: [], people: ["priya"], canDecide: false })).toEqual(
			["priya"],
		);
		expect(UNSHARED).not.toHaveProperty("people");
	});

	it("holds an ask under each person it names, after its groups", () =>
		expect(
			principalsOf({
				owner: "dee",
				audience: { workspace: false, groups: ["g1"], people: ["priya"], canDecide: false },
			}),
		).toEqual(["u:dee", "g:g1", "u:priya"]));

	it("lets the asker do anything", () =>
		expect(permissionsOf({ owner: "ada", audience: UNSHARED, hook: false }, ada)).toEqual({
			see: true,
			askBack: true,
			decide: true,
			dismiss: true,
			share: true,
		}));

	it("hides an unshared ask from everyone else", () =>
		expect(permissionsOf({ owner: "ada", audience: UNSHARED, hook: false }, bo).see).toBe(false));

	it("lets the people it's shared with see it and ask back, and decide only when allowed", () => {
		const shared = {
			owner: "bo",
			audience: { workspace: false, groups: ["g1"], canDecide: false },
			hook: false,
		};

		expect(permissionsOf(shared, ada)).toEqual({
			see: true,
			askBack: true,
			decide: false,
			dismiss: false,
			share: false,
		});
		expect(
			permissionsOf({ ...shared, audience: { ...shared.audience, canDecide: true } }, ada).decide,
		).toBe(true);
	});

	it("lets the people a hook's ask is shared with see it, and nothing more, and its asker anything", () => {
		// A permission prompt or a plan's review: only the person answers what their Claude Code runs.
		for (const canDecide of [false, true]) {
			const hooks = {
				owner: "bo",
				audience: { workspace: true, groups: ["g1"], canDecide },
				hook: true,
			};

			expect(permissionsOf(hooks, ada), String(canDecide)).toEqual({
				see: true,
				askBack: false,
				decide: false,
				dismiss: false,
				share: false,
			});
			expect(permissionsOf(hooks, bo), String(canDecide)).toEqual({
				see: true,
				askBack: true,
				decide: true,
				dismiss: true,
				share: true,
			});
		}
	});

	it("lets no one ask back on an update no agent follows, its owner included, and leaves everything else as it was", () => {
		// An update telling of a call auto mode blocked: no agent hears what is asked back on it.
		for (const canDecide of [false, true]) {
			const told = {
				owner: "bo",
				audience: { workspace: true, groups: ["g1"], canDecide },
				hook: false,
				unheard: true,
			};

			expect(permissionsOf(told, ada), String(canDecide)).toEqual({
				see: true,
				askBack: false,
				decide: canDecide,
				dismiss: false,
				share: false,
			});
			expect(permissionsOf(told, bo), String(canDecide)).toEqual({
				see: true,
				askBack: false,
				decide: true,
				dismiss: true,
				share: true,
			});
		}
	});

	it("keeps an ask shared with no one to its owner", () => {
		const nothing = { see: false, askBack: false, decide: false, dismiss: false, share: false };
		expect(permissionsOf({ owner: "ada", audience: UNSHARED, hook: false }, bo)).toEqual(nothing);
		expect(permissionsOf({ owner: "ada", audience: UNSHARED, hook: true }, bo)).toEqual(nothing);
		expect(principalsOf({ owner: "ada", audience: UNSHARED })).toEqual(["u:ada"]);
	});

	it("names the permission each reply needs", () =>
		expect(
			(
				[
					{ outcome: "follow_up", question: "Why?" },
					{ outcome: "dismissed" },
					{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
					{ outcome: "approved", version: 1 },
					{ outcome: "changes_requested", version: 1, comment: "Shorter." },
					{ outcome: "done", version: 1 },
					{ outcome: "cant_do", version: 1, reason: "No access." },
					{ outcome: "read", version: 1 },
				] satisfies Array<Reply>
			).map((reply) => neededFor(reply)),
		).toEqual(["askBack", "dismiss", "decide", "decide", "decide", "decide", "decide", "decide"]));

	it("needs decide for a follow-up that carries diagrams, and askBack for one that doesn't", () => {
		expect(
			neededFor({ outcome: "follow_up", version: 1, diagrams: [{ block: 1, source: "x" }] }),
		).toBe("decide");
		expect(neededFor({ outcome: "follow_up", version: 1, diagrams: [] })).toBe("askBack");
		expect(neededFor({ outcome: "follow_up", question: "Why?" })).toBe("askBack");
	});

	it("needs the right permission for each reply", () => {
		const sharee = { see: true, askBack: true, decide: false, dismiss: false, share: false };
		expect(allows(sharee, { outcome: "follow_up", question: "Why?" })).toBe(true);
		expect(
			allows(sharee, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Red"] }],
			}),
		).toBe(false);
		expect(allows(sharee, { outcome: "dismissed" })).toBe(false);
	});

	it("needs decide for each final answer revision 4 adds: done, can't do, and read", () => {
		const everything = { see: true, askBack: true, decide: true, dismiss: true, share: true };
		const decideAlone = { see: false, askBack: false, decide: true, dismiss: false, share: false };

		const finals: Array<Reply> = [
			{ outcome: "done", version: 1 },
			{ outcome: "cant_do", version: 1, reason: "The staging keys have expired." },
			{ outcome: "read", version: 1 },
		];

		for (const reply of finals) {
			expect(allows({ ...everything, decide: false }, reply), reply.outcome).toBe(false);
			expect(allows(decideAlone, reply), reply.outcome).toBe(true);
		}
	});

	it("lets owners and admins manage groups", () =>
		expect((["owner", "admin", "member"] as const).map((role) => mayManageGroups(role))).toEqual([
			true,
			true,
			false,
		]));

	it.prop(
		"gives each permission to exactly those the rules name",
		{ ask: shareableArbitrary, me: meArbitrary },
		({ ask, me }) => {
			const got = permissionsOf(ask, me);
			const isOwner = ask.owner === me.id;
			const { audience } = ask;

			const sharee =
				!isOwner &&
				(audience.workspace ||
					audience.groups.some((group) => me.groups.includes(group)) ||
					peopleOf(audience).includes(me.id));

			return (
				got.see === principalsOf(ask).some((p) => readerPrincipals(me).includes(p)) &&
				got.see === (isOwner || sharee) &&
				got.askBack === (ask.unheard !== true && (isOwner || (sharee && !ask.hook))) &&
				got.decide === (isOwner || (sharee && audience.canDecide && !ask.hook)) &&
				got.dismiss === isOwner &&
				got.share === isOwner
			);
		},
		// Enough runs to meet a reader and an ask whose groups are both non-empty and disjoint.
		{ arbitrary: { runs: 1000 } },
	);
});

describe("a list's cursor", () => {
	it("reads back every cursor it writes", () => {
		expect(positionOf(cursorOf({ at: 1_795_478_400_000, id: "a_b" }))).toEqual({
			at: 1_795_478_400_000,
			id: "a_b",
		});
		expect(positionOf("12_")).toEqual({ at: 12, id: "" });
		expect(positionOf(cursorOf({ at: 0, id: "x" }))).toEqual({ at: 0, id: "x" });
	});

	it("reads no position from a cursor it didn't write", () =>
		expect(["", "x_1", "12", "-1_a", "1.5_a", "050_x", "00_x"].map(positionOf)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		]));
});

describe("an ask named outside its store", () => {
	it("names an ask by its owner and id", () => {
		expect(askKey({ id: "a", owner: "x" })).not.toBe(askKey({ id: "a", owner: "y" }));

		// Pairs a key joined by `/` or `,`, or quoted without escaping, would run together: each names
		// one ask.
		const runTogether = [
			[
				{ id: "c", owner: "a/b" },
				{ id: "b/c", owner: "a" },
			],
			[
				{ id: "c", owner: "a,b" },
				{ id: "b,c", owner: "a" },
			],
			[
				{ id: "c", owner: 'a","b' },
				{ id: 'b","c', owner: "a" },
			],
		] as const;

		for (const [one, other] of runTogether) {
			expect(askKey(one), JSON.stringify([one, other])).not.toBe(askKey(other));
		}
	});
});
