import { it } from "@effect/vitest";
import { Schema } from "effect";
import { describe, expect } from "vitest";
import {
	allows,
	askKey,
	cursorOf,
	mayManageGroups,
	type Me,
	neededFor,
	permissionsOf,
	positionOf,
	principalsOf,
	readerPrincipals,
	type Reply,
	type Role,
	UNSHARED,
} from "../src/index.ts";

const people = ["ada", "bo", "cy"] as const;
const groupIds = ["g1", "g2", "g3"] as const;

const audienceArbitrary = Schema.Struct({
	workspace: Schema.Boolean,
	groups: Schema.mutable(Schema.Array(Schema.Literals(groupIds))),
	canDecide: Schema.Boolean,
});

/** Asks as they are stored: shared or not, and some from before audiences, which have neither. */
const shareableArbitrary = Schema.Union([
	Schema.Struct({}),
	Schema.Struct({ owner: Schema.Literals(people), audience: audienceArbitrary }),
	Schema.Struct({ owner: Schema.Literals(people) }),
]);

const meArbitrary = Schema.Struct({
	id: Schema.Literals(people),
	groups: Schema.Array(Schema.Literals(groupIds)),
});

const ada: Me = { id: "ada", groups: ["g1"] };
const bo: Me = { id: "bo", groups: [] };

describe("who may do what with an ask", () => {
	it("lets the asker do anything", () =>
		expect(permissionsOf({ owner: "ada", audience: UNSHARED }, ada)).toEqual({
			see: true,
			askBack: true,
			decide: true,
			dismiss: true,
			share: true,
		}));

	it("hides an unshared ask from everyone else", () =>
		expect(permissionsOf({ owner: "ada", audience: UNSHARED }, bo).see).toBe(false));

	it("lets the people it's shared with see it and ask back, and decide only when allowed", () => {
		const shared = {
			owner: "bo",
			audience: { workspace: false, groups: ["g1"], canDecide: false },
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

	it("keeps an ask with an owner and no audience to its owner", () => {
		const nothing = { see: false, askBack: false, decide: false, dismiss: false, share: false };
		expect(permissionsOf({ owner: "ada" }, bo)).toEqual(nothing);
		expect(permissionsOf({ owner: "ada", audience: null }, ada)).toEqual(
			permissionsOf({ owner: "ada", audience: UNSHARED }, ada),
		);
		expect(permissionsOf({ owner: "ada" }, ada).dismiss).toBe(true);
		expect(principalsOf({ owner: "ada" })).toEqual(["u:ada"]);
	});

	it("lets everyone do anything but share an ask from before audiences", () =>
		expect(permissionsOf({}, bo)).toEqual({
			see: true,
			askBack: true,
			decide: true,
			dismiss: true,
			share: false,
		}));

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
				] satisfies Reply[]
			).map((reply) => neededFor(reply)),
		).toEqual(["askBack", "dismiss", "decide", "decide", "decide", "decide", "decide", "decide"]));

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
		const finals: Reply[] = [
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
		expect(["owner", "admin", "member"].map((role) => mayManageGroups(role as Role))).toEqual([
			true,
			true,
			false,
		]));

	it.prop(
		"gives each permission to exactly those the rules name",
		{ ask: shareableArbitrary, me: meArbitrary },
		({ ask, me }) => {
			const got = permissionsOf(ask, me);
			const owner = "owner" in ask ? ask.owner : undefined;
			const isOwner = owner === me.id;
			const ownerless = owner === undefined;
			const audience = "audience" in ask ? ask.audience : undefined;
			const sharee =
				!isOwner &&
				!ownerless &&
				audience !== undefined &&
				(audience.workspace || audience.groups.some((group) => me.groups.includes(group)));
			return (
				got.see === principalsOf(ask).some((p) => readerPrincipals(me).includes(p)) &&
				got.see === (isOwner || ownerless || sharee) &&
				got.askBack === got.see &&
				got.decide === (isOwner || ownerless || (sharee && audience?.canDecide === true)) &&
				got.dismiss === (isOwner || ownerless) &&
				got.share === isOwner
			);
		},
		// Enough runs to meet a reader and an ask whose groups are both non-empty and disjoint.
		{ arbitrary: { runs: 1000 } },
	);
});

describe("a list's cursor", () => {
	it("reads back every cursor it writes", () => {
		expect(positionOf(cursorOf({ at: 1795478400000, id: "a_b" }))).toEqual({
			at: 1795478400000,
			id: "a_b",
		});
		expect(positionOf("12_")).toEqual({ at: 12, id: "" });
	});

	it("reads no position from a cursor it didn't write", () =>
		expect(["", "x_1", "12", "-1_a", "1.5_a"].map(positionOf)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		]));
});

describe("an ask named outside its store", () => {
	it("names an ask by its owner and id, and one from before audiences by its id", () => {
		const keys = [
			askKey({ id: "a", owner: "x" }),
			askKey({ id: "a", owner: "y" }),
			askKey({ id: "a" }),
			askKey({ id: "a", owner: undefined }),
		];
		expect(new Set(keys).size).toBe(3);
		expect(keys[2]).toBe(keys[3]);
		// Pairs a key joined by `/` or `,`, or quoted without escaping, would run together: each names
		// one ask, as an owner named "null" does apart from no owner.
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
			[{ id: "a", owner: "null" }, { id: "a" }],
		] as const;
		for (const [one, other] of runTogether) {
			expect(askKey(one), JSON.stringify([one, other])).not.toBe(askKey(other));
		}
	});
});
