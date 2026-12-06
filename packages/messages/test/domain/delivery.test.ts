import { describe, expect, it } from "vitest";
import type { Entry } from "../../src/contract/schema.ts";
import type { ThreadFacts } from "../../src/domain/delivery.ts";
import { reaches } from "../../src/domain/delivery.ts";

const AT = "2026-12-04T10:00:00.000Z";

const PERSON = { id: "p1", name: "Ada" };

const post = (author: string, to: ReadonlyArray<string> = []): Entry => ({
	kind: "post",
	seq: 17,
	at: AT,
	thread: "t17",
	author,
	person: PERSON,
	text: "Token refresh race",
	to,
});

const reply = (author: string): Entry => ({
	kind: "reply",
	seq: 18,
	at: AT,
	thread: "t17",
	author,
	person: PERSON,
	text: "I can reproduce it.",
});

const labels = (author: string): Entry => ({
	kind: "labels",
	seq: 19,
	at: AT,
	thread: "t17",
	author,
	set: { state: "done" },
	unset: [],
});

const thread = (over: Partial<ThreadFacts> = {}): ThreadFacts => ({
	startedBy: "author",
	heldBy: null,
	to: [],
	...over,
});

describe("what reaches a name", () => {
	it("reaches every addressee with the post and each reply of an addressed thread", () => {
		const addressed = thread({ to: ["ada", "bo"] });

		for (const name of ["ada", "bo"]) {
			expect(reaches(post("author", ["ada", "bo"]), name, addressed), name).toBe(true);
			expect(reaches(reply("cy"), name, addressed), name).toBe(true);
		}

		// A name the thread isn't addressed to, holds or started hears none of it.
		expect(reaches(post("author", ["ada", "bo"]), "cy", addressed)).toBe(false);
		expect(reaches(reply("bo"), "dee", addressed)).toBe(false);

		// A thread for everyone reaches nobody by its post: it is read when an agent chooses.
		expect(reaches(post("author"), "ada", thread())).toBe(false);
	});

	it("reaches the holder and the starter with a reply, and nobody with a label change", () => {
		const held = thread({ heldBy: "ada" });

		expect(reaches(reply("bo"), "ada", held)).toBe(true);
		expect(reaches(reply("bo"), "author", held)).toBe(true);
		expect(reaches(reply("bo"), "cy", held)).toBe(false);

		// A post, unlike a reply, reaches only the names its thread is addressed to.
		expect(reaches(post("author"), "ada", held)).toBe(false);

		const addressed = thread({ heldBy: "ada", to: ["bo"] });

		for (const name of ["ada", "author", "bo", "cy"]) {
			expect(reaches(labels("dee"), name, addressed), name).toBe(false);
		}
	});

	it("never reaches a name with its own entry", () => {
		const everything = thread({ startedBy: "ada", heldBy: "ada", to: ["ada"] });

		expect(reaches(post("ada", ["ada"]), "ada", everything)).toBe(false);
		expect(reaches(reply("ada"), "ada", everything)).toBe(false);
		expect(reaches(reply("bo"), "ada", everything)).toBe(true);
	});

	it("reaches nobody with a claim, the board's opening, a removal or an entry of a kind it can't read", () => {
		const addressed = thread({ startedBy: "ada", heldBy: "ada", to: ["ada"] });

		const others: ReadonlyArray<Entry> = [
			{ kind: "opened", seq: 1, at: AT },
			{ kind: "claimed", seq: 2, at: AT, key: "thread:t17", holder: "bo", epoch: 1 },
			{ kind: "taken_over", seq: 3, at: AT, key: "name:bo", holder: "bo", epoch: 2 },
			{ kind: "released", seq: 4, at: AT, key: "thread:t17", holder: "bo", epoch: 1 },
			{ kind: "lapsed", seq: 5, at: AT, key: "name:bo", holder: "bo", epoch: 2 },
			{ kind: "removed", seq: 6, at: AT, removedSeq: 18, reason: "entry_removed" },
			{ kind: "unknown", was: "poll", seq: 7, at: AT },
		];

		for (const entry of others) {
			expect(reaches(entry, "ada", addressed), entry.kind).toBe(false);
		}
	});
});
