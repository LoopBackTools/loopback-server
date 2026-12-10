import { describe, expect, it } from "vitest";
import { reasonsAt, recipientsOf } from "../../src/domain/recipients.ts";
import type { ThreadAt } from "../../src/domain/recipients.ts";

/**
 * Who a post reaches, as the domain decides it of an entry and its thread as they stood when it was
 * written (docs/messages.md, "Who a post reaches"), and the reasons each revision of the contract
 * knows.
 */

/** A thread, as it stood: started by atmos, addressed to no one, held by no one, followed by no one. */
const thread = (changes: Partial<ThreadAt> = {}): ThreadAt => ({
	startedBy: "atmos",
	to: [],
	heldBy: null,
	followers: new Map(),
	...changes,
});

describe("recipientsOf", () => {
	it("reaches a post's addressees, and nobody for a post for everyone", () => {
		expect(recipientsOf({ kind: "post", author: "atmos", to: ["bo", "cy"] }, undefined)).toEqual([
			{ name: "bo", reason: "addressed" },
			{ name: "cy", reason: "addressed" },
		]);
		expect(recipientsOf({ kind: "post", author: "atmos", to: [] }, undefined)).toEqual([]);
	});

	it("reaches a reply's audience by precedence, never its author", () => {
		const at = thread({
			to: ["bo"],
			heldBy: "cy",
			followers: new Map([
				["dee", "took_part"],
				["bo", "took_part"],
				["eve", "unfollowed"],
			]),
		});

		expect(recipientsOf({ kind: "reply", author: "dee", to: [] }, at)).toEqual([
			{ name: "bo", reason: "addressed" },
			{ name: "cy", reason: "holds" },
			{ name: "atmos", reason: "started" },
		]);
	});

	it("reaches a reply's own `to` and its holder even when they stopped following", () => {
		const at = thread({
			heldBy: "cy",
			followers: new Map([
				["cy", "unfollowed"],
				["fay", "unfollowed"],
				["atmos", "unfollowed"],
			]),
		});

		expect(recipientsOf({ kind: "reply", author: "dee", to: ["fay"] }, at)).toEqual([
			{ name: "fay", reason: "addressed" },
			{ name: "cy", reason: "holds" },
		]);
	});

	it("reaches nobody with an entry of any other kind", () => {
		for (const kind of [
			"labels",
			"claimed",
			"released",
			"lapsed",
			"removed",
			"opened",
			"unfollowed",
		]) {
			expect(recipientsOf({ kind, author: "dee", to: [] }, thread({ to: ["bo"] }))).toEqual([]);
		}
	});
});

describe("reasonsAt", () => {
	it("gives revisions 1 and 2 the same four reasons", () => {
		expect(reasonsAt(1)).toEqual(["addressed", "holds", "started", "took_part"]);
		expect(reasonsAt(2)).toEqual(["addressed", "holds", "started", "took_part"]);
	});
});
