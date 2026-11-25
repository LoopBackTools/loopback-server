import { describe, expect, it } from "vitest";
import { foldNotes, verdictProblem } from "../src/index.ts";
import type { Entry, NewNote, NoteMove, NoteReply } from "../src/index.ts";

/**
 * Where every note of a review stands, folded from its thread, never stored: the server checks
 * moves with it and every inbox renders with it. A note is with the agent while the person wrote on
 * it last without resolving it, with the person once the agent replied, and done once the agent
 * marked it done or the person resolved it. See docs/agent-tools.md, "How notes are kept".
 */

const AT = "2026-11-18T09:00:00.000Z";

const flat: NewNote = { on: { block: 1, quote: "a flat price of $20" }, text: "make it $25" };
const limit: NewNote = { on: { block: 2, lines: { start: 42, end: 42 } }, text: "why a constant?" };

const changes = (
	version: number,
	notes: ReadonlyArray<NewNote>,
	replies: ReadonlyArray<NoteReply> = [],
): Entry => {
	const asked = { outcome: "changes_requested" as const, version };
	const noted = notes.length === 0 ? asked : { ...asked, notes: [...notes] };

	return {
		author: "human",
		reply: replies.length === 0 ? noted : { ...noted, replies: [...replies] },
		at: AT,
	};
};

const moved = (...notes: Array<NoteMove>): Entry => ({ author: "agent", notes, at: AT });

const stateOf = (thread: ReadonlyArray<Entry>, id: string) =>
	foldNotes(thread).notes.find((note) => note.id === id)?.state;

describe("foldNotes", () => {
	it("numbers the notes the person wrote, on the version they named, with the agent and owed", () => {
		expect(foldNotes([changes(1, [flat, limit])])).toEqual({
			notes: [
				{
					id: "n1",
					version: 1,
					on: flat.on,
					state: "with_agent",
					turns: [{ author: "human", text: "make it $25", resolved: false, at: AT }],
				},
				{
					id: "n2",
					version: 1,
					on: limit.on,
					state: "with_agent",
					turns: [{ author: "human", text: "why a constant?", resolved: false, at: AT }],
				},
			],
			owed: ["n1", "n2"],
			open: ["n1", "n2"],
		});
	});

	it("puts a note with the person once the agent replies on it", () => {
		const thread = [changes(1, [flat]), moved({ id: "n1", reply: "It's $20 on purpose." })];
		expect(foldNotes(thread)).toMatchObject({
			notes: [
				{
					state: "with_person",
					turns: [
						{ author: "human" },
						{ author: "agent", reply: "It's $20 on purpose.", done: false },
					],
				},
			],
			owed: [],
			open: ["n1"],
		});
	});

	it("marks a note done when the agent says so, and it leaves the open notes", () => {
		const thread = [
			changes(1, [flat, limit]),
			moved({ id: "n1", done: true }, { id: "n2", done: true }),
		];

		expect(foldNotes(thread)).toMatchObject({ owed: [], open: [] });
		expect(stateOf(thread, "n1")).toBe("done");
	});

	it("reopens a done note with the agent when the person writes on it again", () => {
		const thread = [
			changes(1, [flat]),
			moved({ id: "n1", done: true }),
			changes(2, [], [{ note: "n1", text: "still $20 in the footer" }]),
		];

		expect(stateOf(thread, "n1")).toBe("with_agent");
		expect(foldNotes(thread).owed).toEqual(["n1"]);
	});

	it("makes a note done when the person resolves it, closing words and all", () => {
		const thread = [
			changes(1, [flat, limit]),
			moved({ id: "n1", reply: "Why $25?" }, { id: "n2", done: true }),
			changes(2, [], [{ note: "n1", text: "fine, keep it.", resolved: true }]),
		];

		expect(stateOf(thread, "n1")).toBe("done");
		expect(foldNotes(thread)).toMatchObject({ owed: [], open: [] });
	});

	it("numbers later notes on from the earlier, on the version their reply named", () => {
		const thread = [changes(1, [flat]), moved({ id: "n1", done: true }), changes(2, [limit])];
		expect(foldNotes(thread).notes.map(({ id, version }) => ({ id, version }))).toEqual([
			{ id: "n1", version: 1 },
			{ id: "n2", version: 2 },
		]);
	});

	it("keeps an approval's notes, as notes the agent reads, done: the review is closed and owes nothing", () => {
		const approved: Entry = {
			author: "human",
			reply: { outcome: "approved", version: 3, notes: [flat], comment: "Ship it." },
			at: AT,
		};

		expect(foldNotes([approved])).toEqual({
			notes: [
				{
					id: "n1",
					version: 3,
					on: flat.on,
					state: "done",
					turns: [{ author: "human", text: "make it $25", resolved: false, at: AT }],
				},
			],
			owed: [],
			open: [],
		});
	});

	it("keeps an approval's replies on the notes they answer, each done, its words resolving it or not", () => {
		const approved: Entry = {
			author: "human",
			reply: {
				outcome: "approved",
				version: 1,
				replies: [
					{ note: "n1", text: "Leave it, then." },
					{ note: "n2", resolved: true },
				],
			},
			at: AT,
		};

		const tree = foldNotes([
			changes(1, [flat, limit]),
			moved({ id: "n1", reply: "It's $20 on purpose." }),
			approved,
		]);

		expect(tree).toMatchObject({ owed: [], open: [] });
		expect(tree.notes.map(({ state }) => state)).toEqual(["done", "done"]);
		expect(tree.notes.map(({ turns }) => turns.at(-1))).toEqual([
			{ author: "human", text: "Leave it, then.", resolved: false, at: AT },
			{ author: "human", resolved: true, at: AT },
		]);
	});

	it("settles every note still open when the review closes: approved, dismissed, or closed by the agent", () => {
		const open = [
			changes(1, [flat, limit]),
			moved({ id: "n1", reply: "It's $20 on purpose." }),
		] satisfies Array<Entry>;

		// Before the close, n1 is with the person and n2 with the agent.
		expect(foldNotes(open)).toMatchObject({ owed: ["n2"], open: ["n1", "n2"] });

		const closings: ReadonlyArray<Entry> = [
			{ author: "human", reply: { outcome: "approved", version: 1 }, at: AT },
			{ author: "human", reply: { outcome: "dismissed" }, at: AT },
			{ author: "agent", closed: "Settled in chat.", at: AT },
		];

		for (const closing of closings) {
			const tree = foldNotes([...open, closing]);
			expect(tree, JSON.stringify(closing)).toMatchObject({ owed: [], open: [] });
			expect(tree.notes.map((note) => note.state)).toEqual(["done", "done"]);
		}
	});

	it("numbers a question back's notes and folds its replies, as a request for changes', on the version it named", () => {
		const thread: Array<Entry> = [
			changes(1, [flat]),
			moved({ id: "n1", reply: "It's $20 on purpose." }),
			{
				author: "human",
				reply: {
					outcome: "follow_up",
					question: "Which first?",
					version: 2,
					notes: [limit],
					replies: [{ note: "n1", text: "On purpose why?" }],
				},
				at: AT,
			},
		];

		expect(foldNotes(thread)).toMatchObject({
			notes: [
				{ id: "n1", version: 1, state: "with_agent" },
				{ id: "n2", version: 2, on: limit.on, state: "with_agent" },
			],
			owed: ["n1", "n2"],
			open: ["n1", "n2"],
		});
	});

	it("passes over every other reply, and moves on notes it doesn't hold", () => {
		const thread: Array<Entry> = [
			{ author: "human", reply: { outcome: "follow_up", question: "Why?" }, at: AT },
			moved({ id: "n7", done: true }),
			{ author: "human", reply: { outcome: "dismissed" }, at: AT },
		];

		expect(foldNotes(thread)).toEqual({ notes: [], owed: [], open: [] });
	});
});

describe("verdictProblem", () => {
	it("refuses a question back that says nothing, and checks its notes as a verdict's", () => {
		const block = { type: "markdown", text: "a flat price of $20" } as const;
		const asked = { outcome: "follow_up", version: 1 } as const;

		expect(verdictProblem({ title: "Pricing", content: [block] }, [], asked)).toBe(
			"Say what to ask: words, a note, or a reply on a note.",
		);
		expect(
			verdictProblem({ title: "Pricing", content: [block] }, [], {
				...asked,
				question: " ",
			}),
		).toBe("Say what to ask: words, a note, or a reply on a note.");
		expect(
			verdictProblem({ title: "Pricing", content: [block] }, [], {
				...asked,
				question: "Why?",
			}),
		).toBeNull();
		expect(
			verdictProblem({ title: "Pricing", content: [block] }, [], {
				...asked,
				notes: [flat],
			}),
		).toBeNull();
		expect(
			verdictProblem({ title: "Pricing", content: [block] }, [], {
				...asked,
				notes: [{ ...flat, text: " " }],
			}),
		).toBe("Write something in each note.");
		expect(
			verdictProblem({ title: "Pricing", content: [block] }, [], {
				...asked,
				replies: [{ note: "n1", text: "?" }],
			}),
		).toBe('No note "n1".');
	});

	it("checks a note on the title or the summary against their words, and nothing but words", () => {
		const shown = {
			title: "Retry failed webhooks with backoff",
			summary: "Adds a retries queue.\nNothing else changes.",
			content: [{ type: "markdown", text: "a flat price of $20" } as const],
		};

		const on = (anchor: NewNote["on"], prompt: Parameters<typeof verdictProblem>[0] = shown) =>
			verdictProblem(prompt, [], {
				outcome: "changes_requested",
				version: 1,
				notes: [{ on: anchor, text: "why?" }],
			});

		expect(on({ block: "title" })).toBeNull();
		expect(on({ block: "title", quote: "failed webhooks" })).toBeNull();
		expect(on({ block: "summary", quote: "queue. Nothing else" })).toBeNull();
		expect(on({ block: "title", quote: "a retries queue" })).toBe("The quote isn't in the title.");
		expect(on({ block: "summary", quote: "failed webhooks" })).toBe(
			"The quote isn't in the summary.",
		);
		expect(on({ block: "title", quote: " \n " })).toBe("The quote isn't in the title.");
		expect(on({ block: "summary", quote: " " })).toBe("The quote isn't in the summary.");
		expect(on({ block: "title", region: "AMN-0" })).toBe("The title takes a quote or nothing.");
		expect(on({ block: "summary" }, { title: "Retry", content: shown.content })).toBe(
			"This review has no summary.",
		);
	});

	it("checks a note on the agent's message against its words, and that the turn is one of theirs", () => {
		const block = { type: "markdown", text: "a flat price of $20" } as const;
		const shown = { title: "Pricing", content: [block] };

		const thread: ReadonlyArray<Entry> = [
			changes(1, [flat]),
			{
				author: "agent",
				message: "Kept it **flat**, as tiers\nconfuse.",
				notes: [{ id: "n1", done: true }],
				at: AT,
			},
			changes(1, [limit]),
			moved({ id: "n2", done: true }),
		];

		const on = (anchor: NewNote["on"]) =>
			verdictProblem(shown, thread, {
				outcome: "changes_requested",
				version: 1,
				notes: [{ on: anchor, text: "why?" }],
			});

		expect(on({ turn: 2 })).toBeNull();
		expect(on({ turn: 2, quote: "Kept it flat, as tiers confuse" })).toBeNull();
		expect(on({ turn: 2, quote: "a flat price" })).toBe("The quote isn't in that message.");
		expect(on({ turn: 2, quote: " " })).toBe("The quote isn't in that message.");

		// The person's own turn, the agent's without a message, and no turn at all.
		for (const turn of [1, 4, 5]) {
			expect(on({ turn })).toBe(`Turn ${turn} of this thread is no message of the agent's.`);
		}
	});

	it("keeps a note on a message as it was made, beside a block's", () => {
		const said = { on: { turn: 2, quote: "flat" }, text: "why?" } as const;

		expect(foldNotes([changes(1, [flat, said])]).notes.map(({ on }) => on)).toEqual([
			flat.on,
			said.on,
		]);
	});

	it("checks an approval's replies as a request for changes'", () => {
		const block = { type: "markdown", text: "a flat price of $20" } as const;
		const shown = { title: "Pricing", content: [block] };
		const thread = [changes(1, [flat])];
		const approved = { outcome: "approved", version: 1 } as const;
		expect(verdictProblem(shown, thread, approved)).toBeNull();
		expect(
			verdictProblem(shown, thread, { ...approved, replies: [{ note: "n1", text: "Leave it." }] }),
		).toBeNull();
		expect(
			verdictProblem(shown, thread, { ...approved, replies: [{ note: "n2", text: "Leave it." }] }),
		).toBe('No note "n2".');
		expect(verdictProblem(shown, thread, { ...approved, replies: [{ note: "n1" }] })).toBe(
			"Say something on n1, or resolve it.",
		);
	});

	// 256 KiB of unclosed emphasis, read once for every note on it, not once per note. Read once,
	// the verdict takes about 80 ms, and well under a second on a machine loaded past its cores;
	// read once per note, it took 2.7 s.
	const large = `${"**a ".repeat(65_000)}the end`;

	it.each([
		["a block", { block: 1 }, { content: [{ type: "markdown", text: large }] }, []],
		["a summary", { block: "summary" }, { summary: large, content: [] }, []],
		["an answer", { turn: 1 }, { content: [] }, [{ author: "agent", message: large, at: AT }]],
	] as const)(
		"checks a verdict of many quoted notes on %s as large as an ask under a second",
		(_, on, shown, thread) => {
			const notes: Array<NewNote> = Array.from({ length: 200 }, (__, index) => ({
				on: { ...on, quote: index % 2 === 0 ? "a a a" : "a the end" },
				text: "this",
			}));

			const start = performance.now();
			expect(
				verdictProblem({ title: "Pricing", ...shown }, thread, {
					outcome: "changes_requested",
					version: 1,
					notes,
				}),
			).toBeNull();
			expect(performance.now() - start).toBeLessThan(1000);
		},
		60_000,
	);
});
