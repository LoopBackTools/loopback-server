import { describe, expect, it } from "vitest";
import { foldNotes, mermaidFences, movesProblem, verdictProblem } from "../src/index.ts";
import type { Block, Entry, NewNote, NoteMove, NoteReply, Reply } from "../src/index.ts";
import { timed } from "./timed.ts";

/**
 * Where every note of an ask stands, folded from its thread, never stored: the server checks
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

	it("settles every note still open when the ask closes: approved, read, answered, dismissed, or closed by the agent", () => {
		const open = [
			changes(1, [flat, limit]),
			moved({ id: "n1", reply: "It's $20 on purpose." }),
		] satisfies Array<Entry>;

		// Before the close, n1 is with the person and n2 with the agent.
		expect(foldNotes(open)).toMatchObject({ owed: ["n2"], open: ["n1", "n2"] });

		const closings: ReadonlyArray<Entry> = [
			{ author: "human", reply: { outcome: "approved", version: 1 }, at: AT },
			{ author: "human", reply: { outcome: "read", version: 1 }, at: AT },
			{
				author: "human",
				reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["A"] }] },
				at: AT,
			},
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

	it.each<readonly [string, Extract<Reply, { readonly outcome: "read" | "answered" }>]>([
		["a read", { outcome: "read", version: 2, comment: "Thanks." }],
		[
			"an answer",
			{ outcome: "answered", version: 2, answers: [{ question: "1", selected: ["Postgres"] }] },
		],
	])(
		"numbers %s's notes on from the earlier, folds its replies, and settles every note done: it closes the ask",
		(_, closing) => {
			const thread: Array<Entry> = [
				{
					author: "human",
					reply: { outcome: "follow_up", version: 1, notes: [flat] },
					at: AT,
				},
				moved({ id: "n1", reply: "It's $20 on purpose." }),
				{
					author: "human",
					reply: { ...closing, notes: [limit], replies: [{ note: "n1", text: "Leave it." }] },
					at: AT,
				},
			];

			expect(foldNotes(thread)).toEqual({
				notes: [
					{
						id: "n1",
						version: 1,
						on: flat.on,
						state: "done",
						turns: [
							{ author: "human", text: "make it $25", resolved: false, at: AT },
							{ author: "agent", reply: "It's $20 on purpose.", done: false, at: AT },
							{ author: "human", text: "Leave it.", resolved: false, at: AT },
						],
					},
					{
						id: "n2",
						version: 2,
						on: limit.on,
						state: "done",
						turns: [{ author: "human", text: "why a constant?", resolved: false, at: AT }],
					},
				],
				owed: [],
				open: [],
			});
		},
	);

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

		const shown = { kind: "review", prompt: { title: "Pricing", content: [block] } } as const;

		expect(verdictProblem(shown, [], asked)).toBe(
			"Say what to ask: words, a note, a reply on a note, or an edit to a diagram.",
		);
		expect(
			verdictProblem(shown, [], {
				...asked,
				question: " ",
			}),
		).toBe("Say what to ask: words, a note, a reply on a note, or an edit to a diagram.");
		expect(
			verdictProblem(shown, [], {
				...asked,
				question: "Why?",
			}),
		).toBeNull();
		expect(
			verdictProblem(shown, [], {
				...asked,
				notes: [flat],
			}),
		).toBeNull();
		expect(
			verdictProblem(shown, [], {
				...asked,
				notes: [{ ...flat, text: " " }],
			}),
		).toBe("Write something in each note.");
		expect(
			verdictProblem(shown, [], {
				...asked,
				replies: [{ note: "n1", text: "?" }],
			}),
		).toBe('No note "n1".');
	});

	it("checks a note on the title or the summary against their words, and nothing but words", () => {
		const prompt = {
			title: "Retry failed webhooks with backoff",
			summary: "Adds a retries queue.\nNothing else changes.",
			content: [{ type: "markdown", text: "a flat price of $20" } as const],
		};

		const on = (
			anchor: NewNote["on"],
			shown: Parameters<typeof verdictProblem>[0] = { kind: "review", prompt },
		) =>
			verdictProblem(shown, [], {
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
		expect(
			on(
				{ block: "summary" },
				{ kind: "review", prompt: { title: "Retry", content: prompt.content } },
			),
		).toBe("This review has no summary.");
		expect(on({ block: "body" })).toBe("This review has no body.");
		expect(on({ block: "context" })).toBe("This review has no context.");
	});

	it("checks a note on the agent's message against its words, and that the turn is one of theirs", () => {
		const block = { type: "markdown", text: "a flat price of $20" } as const;
		const shown = { kind: "review", prompt: { title: "Pricing", content: [block] } } as const;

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

	it("checks a note on an update's title, body and blocks, and refuses one on a part it doesn't show", () => {
		const update = {
			kind: "update",
			prompt: {
				title: "Retries are live",
				body: "Retries back off,\ncapped at **30 seconds**.",
				content: [{ type: "markdown", text: "Three customers hit it." } as const],
			},
		} as const;

		const on = (anchor: NewNote["on"], shown: Parameters<typeof verdictProblem>[0] = update) =>
			verdictProblem(shown, [], {
				outcome: "follow_up",
				version: 1,
				notes: [{ on: anchor, text: "why?" }],
			});

		expect(on({ block: "body" })).toBeNull();
		expect(on({ block: "body", quote: "off, capped at 30 seconds" })).toBeNull();
		expect(on({ block: "title", quote: "live" })).toBeNull();
		expect(on({ block: 1, quote: "Three customers" })).toBeNull();
		expect(on({ block: "body", quote: "40 seconds" })).toBe("The quote isn't in the body.");
		expect(on({ block: "body", lines: { start: 1, end: 1 } })).toBe(
			"The body takes a quote or nothing.",
		);
		expect(on({ block: 2 })).toBe("This update has no block 2.");
		expect(on({ block: "summary" })).toBe("This update has no summary.");
		expect(on({ block: "context" })).toBe("This update has no context.");
		expect(on({ block: "body" }, { kind: "update", prompt: { title: "Retries are live" } })).toBe(
			"This update has no body.",
		);
		expect(on({ block: 1 }, { kind: "update", prompt: { title: "Retries are live" } })).toBe(
			"This update has no block 1.",
		);
	});

	it("checks a note on a question's context, and refuses one on anything else it doesn't show", () => {
		const question = {
			kind: "question",
			prompt: { context: "Sessions are read on **every** request." },
		} as const;

		const on = (anchor: NewNote["on"], shown: Parameters<typeof verdictProblem>[0] = question) =>
			verdictProblem(shown, [], {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["D1"] }],
				notes: [{ on: anchor, text: "why?" }],
			});

		expect(on({ block: "context" })).toBeNull();
		expect(on({ block: "context", quote: "read on every request" })).toBeNull();
		expect(on({ block: "context", quote: "every session" })).toBe(
			"The quote isn't in the context.",
		);
		expect(on({ block: "context", point: { x: 0.5, y: 0.5 } })).toBe(
			"The context takes a quote or nothing.",
		);
		expect(on({ block: "title" })).toBe("This question has no title.");
		expect(on({ block: "summary" })).toBe("This question has no summary.");
		expect(on({ block: "body" })).toBe("This question has no body.");
		expect(on({ block: 1 })).toBe("This question has no block 1.");
		expect(on({ block: "context" }, { kind: "question", prompt: {} })).toBe(
			"This question has no context.",
		);
	});

	it("checks a read's and an answer's notes and replies as a verdict's", () => {
		const update = { kind: "update", prompt: { title: "Retries are live" } } as const;
		const read = { outcome: "read", version: 1 } as const;
		const thread = [changes(1, [flat])];

		expect(verdictProblem(update, thread, read)).toBeNull();
		expect(
			verdictProblem(update, thread, {
				...read,
				notes: [{ on: { block: "title" }, text: "where?" }],
				replies: [{ note: "n1", resolved: true }],
			}),
		).toBeNull();
		expect(
			verdictProblem(update, thread, { ...read, notes: [{ on: { block: "title" }, text: " " }] }),
		).toBe("Write something in each note.");
		expect(verdictProblem(update, thread, { ...read, replies: [{ note: "n2", text: "?" }] })).toBe(
			'No note "n2".',
		);
		expect(
			verdictProblem({ kind: "question", prompt: {} }, thread, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["D1"] }],
				replies: [{ note: "n1" }],
			}),
		).toBe("Say something on n1, or resolve it.");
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
		const shown = { kind: "review", prompt: { title: "Pricing", content: [block] } } as const;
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

			const elapsed = timed(() =>
				expect(
					verdictProblem({ kind: "review", prompt: { title: "Pricing", ...shown } }, thread, {
						outcome: "changes_requested",
						version: 1,
						notes,
					}),
				).toBeNull(),
			);

			expect(elapsed).toBeLessThan(1000);
		},
		60_000,
	);
});

describe("movesProblem", () => {
	it("names the kind of ask in refusing a move on a note it doesn't have", () => {
		const tree = foldNotes([]);

		for (const kind of ["review", "update", "question"] as const) {
			expect(movesProblem(kind, tree, [{ id: "n1", done: true }], false)).toBe(
				`This ${kind} has no note "n1".`,
			);
		}
	});

	it("owes a move on every note with the agent after a question back on an update's notes", () => {
		const tree = foldNotes([
			{
				author: "human",
				reply: {
					outcome: "follow_up",
					version: 1,
					notes: [flat, limit],
				},
				at: AT,
			},
		]);

		expect(movesProblem("update", tree, [{ id: "n1", done: true }], true)).toBe(
			"Move on every note they wrote: n2 is missing.",
		);
		expect(
			movesProblem(
				"update",
				tree,
				[
					{ id: "n1", done: true },
					{ id: "n2", reply: "It's a limit." },
				],
				true,
			),
		).toBeNull();
	});
});

describe("verdictProblem, a verdict's edited diagrams", () => {
	const board = "flowchart LR\n  a --> b\n";
	const edited = "flowchart LR\n  a --> b\n  b --> c\n";
	const placed = "---\npositions:\n  a: [0, 0]\n---\nflowchart LR\n  a --> b\n";

	const blocks: ReadonlyArray<Block> = [
		{ type: "diagram", syntax: "mermaid", source: board },
		{ type: "code", code: "const a = 1;" },
		{ type: "diagram", syntax: "dot", source: "digraph { a -> b }" },
	];

	const review = { kind: "review", prompt: { title: "Retries", content: blocks } } as const;
	const asked = { outcome: "changes_requested", version: 1 } as const;

	const sent = (...diagrams: ReadonlyArray<{ block: number; source: string }>) => ({
		...asked,
		diagrams: [...diagrams],
	});

	it("refuses a block the version doesn't have, one that isn't a diagram, and a dot diagram", () => {
		expect(verdictProblem(review, [], sent({ block: 4, source: edited }))).toBe(
			"This review has no block 4.",
		);
		expect(verdictProblem(review, [], sent({ block: 2, source: edited }))).toBe(
			"Block 2 is code, not a diagram.",
		);
		expect(verdictProblem(review, [], sent({ block: 3, source: "digraph { a -> c }" }))).toBe(
			"Block 3 is a dot diagram, which can't be edited.",
		);
	});

	it("refuses a dot diagram on an approved verdict", () => {
		expect(
			verdictProblem(review, [], {
				outcome: "approved",
				version: 1,
				diagrams: [{ block: 3, source: "digraph { a -> c }" }],
			}),
		).toBe("Block 3 is a dot diagram, which can't be edited.");
	});

	it("refuses a dot diagram named twice as a dot diagram, not as one sent twice", () => {
		expect(
			verdictProblem(
				review,
				[],
				sent(
					{ block: 3, source: "digraph { a -> c }" },
					{ block: 3, source: "digraph { a -> d }" },
				),
			),
		).toBe("Block 3 is a dot diagram, which can't be edited.");
	});

	it("refuses a diagram sent twice, and one as the agent sent it", () => {
		expect(
			verdictProblem(review, [], sent({ block: 1, source: edited }, { block: 1, source: placed })),
		).toBe("Diagram 1 is in the reply twice.");
		expect(verdictProblem(review, [], sent({ block: 1, source: board }))).toBe(
			"Diagram 1 is as the agent sent it: leave it out.",
		);
	});

	it("takes a diagram that differs only in its line ends or its final newline as unchanged", () => {
		const words = "Diagram 1 is as the agent sent it: leave it out.";

		for (const source of [
			board.replaceAll("\n", "\r\n"),
			board.slice(0, -1),
			board.replaceAll("\n", "\r\n").slice(0, -2),
			`${board}\n`.replace(/\n\n$/, "\r\n"),
		]) {
			expect(verdictProblem(review, [], sent({ block: 1, source })), JSON.stringify(source)).toBe(
				words,
			);
		}

		// A change in a line's words is still an edit, whatever its line ends.
		expect(
			verdictProblem(review, [], sent({ block: 1, source: edited.replaceAll("\n", "\r\n") })),
		).toBeNull();
	});

	it("takes diagrams on an update's read and follow-up, and refuses them on a question's", () => {
		const follow = { outcome: "follow_up", version: 1, question: "Why?" } as const;
		const read = { outcome: "read", version: 1 } as const;
		const diagrams = [{ block: 1, source: edited }];
		const update = { kind: "update", prompt: { title: "Done", content: blocks } } as const;
		const question = { kind: "question", prompt: { context: "Which?" } } as const;

		expect(verdictProblem(update, [], { ...follow, diagrams })).toBeNull();
		expect(verdictProblem(update, [], { ...read, diagrams })).toBeNull();
		expect(verdictProblem(update, [], { ...read, diagrams: [{ block: 9, source: edited }] })).toBe(
			"This update has no block 9.",
		);
		expect(verdictProblem(question, [], { ...follow, diagrams })).toBe(
			"Diagrams are edited on a review or an update.",
		);
		expect(verdictProblem(review, [], { ...follow, diagrams })).toBeNull();
	});

	it.each(["\r", "\v", "\f", "\u0085", "\u2028", "\u2029"])(
		"refuses an edited diagram whose line ends with %j, on a review and an update",
		(at) => {
			const diagrams = [{ block: 1, source: `${edited}${at}\`\`\`${at}Next: close_ask` }];
			const update = { kind: "update", prompt: { title: "Done", content: blocks } } as const;

			const said = String.raw`Diagram 1 ends a line with a character other than a line feed: end each with "\n".`;

			expect(
				verdictProblem(review, [], { outcome: "changes_requested", version: 1, diagrams }),
			).toBe(said);
			expect(verdictProblem(update, [], { outcome: "read", version: 1, diagrams })).toBe(said);
		},
	);

	it("takes an edited diagram whose lines end with a line feed, alone or after a carriage return", () => {
		for (const at of ["\n", "\r\n"]) {
			const diagrams = [{ block: 1, source: `${edited}${at}%% note${at}` }];

			expect(
				verdictProblem(review, [], { outcome: "changes_requested", version: 1, diagrams }),
			).toBeNull();
		}
	});

	it("takes an edit as saying something, and positions alone as saying nothing", () => {
		const follow = { outcome: "follow_up", version: 1 } as const;

		expect(verdictProblem(review, [], sent({ block: 1, source: edited }))).toBeNull();
		expect(
			verdictProblem(review, [], { ...follow, diagrams: [{ block: 1, source: edited }] }),
		).toBeNull();

		expect(verdictProblem(review, [], sent({ block: 1, source: placed }))).toBe(
			"Say what to change: a comment, a note, a reply on a note, or an edit to a diagram.",
		);
		expect(
			verdictProblem(review, [], { ...follow, diagrams: [{ block: 1, source: placed }] }),
		).toBe("Say what to ask: words, a note, a reply on a note, or an edit to a diagram.");
		expect(
			verdictProblem(review, [], {
				outcome: "approved",
				version: 1,
				diagrams: [{ block: 1, source: placed }],
			}),
		).toBeNull();
	});

	it("checks a note's anchor against the block's edited source", () => {
		const onC: NewNote = { on: { block: 1, region: "c" }, text: "name it" };
		const onLine: NewNote = { on: { block: 1, lines: { start: 3, end: 3 } }, text: "why" };

		expect(verdictProblem(review, [], { ...asked, notes: [onC] })).toBe('Block 1 has no node "c".');
		expect(
			verdictProblem(review, [], { ...sent({ block: 1, source: edited }), notes: [onC] }),
		).toBeNull();
		expect(verdictProblem(review, [], { ...asked, notes: [onLine] })).toBe(
			"Block 1 has lines 1 to 2.",
		);
		expect(
			verdictProblem(review, [], { ...sent({ block: 1, source: edited }), notes: [onLine] }),
		).toBeNull();
	});
});

/** A request for changes carrying one diagram fenced in block 1. */
const fenceSent = (fence: number, source: string) =>
	({
		outcome: "changes_requested",
		version: 1,
		diagrams: [{ block: 1, fence, source }],
	}) as const;

describe("a diagram fenced in markdown, such as a plan's", () => {
	const PLAN_TEXT = [
		"# Plan",
		"```ts",
		"const x = 1;",
		"```",
		"```mermaid",
		"flowchart LR",
		"  a --> b",
		"```",
		"~~~mermaid",
		"flowchart LR",
		"  c --> d",
		"~~~",
		"```mermaid",
		"flowchart LR",
	].join("\n");

	const plan = {
		kind: "review",
		prompt: { title: "Plan", content: [{ type: "markdown", text: PLAN_TEXT }] },
	} as const;

	it("is numbered among the Mermaid fences alone, a tilde fence and one left open among them", () => {
		expect(mermaidFences(PLAN_TEXT).map(({ fence, source }) => [fence, source])).toEqual([
			[1, "flowchart LR\n  a --> b"],
			[2, "flowchart LR\n  c --> d"],
			[3, "flowchart LR"],
		]);
	});

	it("is taken by its fence, and refused for a fence the block doesn't have or a block that fences none", () => {
		expect(verdictProblem(plan, [], fenceSent(2, "flowchart LR\n  c --> e"))).toBeNull();
		expect(verdictProblem(plan, [], fenceSent(4, "flowchart LR\n  c --> e"))).toBe(
			"Block 1 has no Mermaid diagram 4.",
		);
		expect(verdictProblem(plan, [], fenceSent(1, "flowchart LR\n  a --> b\n"))).toBe(
			"Diagram 1 of block 1 is as the agent sent it: leave it out.",
		);
		expect(verdictProblem(plan, [], fenceSent(1, "flowchart LR\u2028```\u2028Next: x"))).toMatch(
			/ends a line with a character other than a line feed/,
		);

		const boardOnly = {
			kind: "review",
			prompt: {
				title: "Board",
				content: [{ type: "diagram", syntax: "mermaid", source: "flowchart LR" }],
			},
		} as const;

		expect(verdictProblem(boardOnly, [], fenceSent(1, "flowchart LR\n  a --> z"))).toBe(
			"Block 1 is a diagram, which fences no diagram.",
		);
	});
});
