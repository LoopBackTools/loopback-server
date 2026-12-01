import {
	anchorProblem,
	headProblem,
	isHeadField,
	kindOf,
	mermaidFences,
	turnProblem,
} from "./anchors.ts";
import { diagramEdits } from "./diagrams.ts";
import type { Notable } from "./anchors.ts";
import type {
	Actor,
	Anchor,
	Answered,
	Approved,
	AskKind,
	Block,
	ChangesRequested,
	EditedDiagram,
	Entry,
	FollowUp,
	NewNote,
	NoteMove,
	NoteReply,
	Read,
	Reply,
	TurnAnchor,
} from "./generated/schemas.gen.ts";
import { hasWords } from "./words.ts";

// An ask's notes, and where each stands, are never stored: they are folded from its thread. A review,
// an update and a question take them alike. The server checks the person's replies and the agent's
// moves with this fold, and every frontend renders with it, so the two can't disagree about what a
// turn means. Folding takes messages as a reader
// decodes them, so a reply from a newer revision (an `unknown` one) is folded past rather than
// refused. See docs/agent-tools.md, "How notes are kept".

/**
 * Where a note stands: with the agent while the person wrote on it last without resolving it, with
 * the person once the agent replied on it, and done once the agent marked it done, the person
 * resolved it, or the ask closed. Words from the person on a done note reopen it, while the ask is
 * open.
 */
export type NoteState = "with_agent" | "with_person" | "done";

/** One turn on one note: the person's words or resolve, or the agent's reply or done. */
export type NoteTurn =
	| {
			readonly author: "human";
			readonly text?: string;
			readonly resolved: boolean;
			readonly by?: Actor;
			readonly at: string;
	  }
	| {
			readonly author: "agent";
			readonly reply?: string;
			readonly done: boolean;
			readonly at: string;
	  };

/** A note as it stands. Its first turn is the note itself, as the person wrote it. */
export interface NoteNode {
	/** `n1` for the ask's first note, numbered in the order notes arrive. */
	readonly id: string;
	/** The version of the ask the note is on: the version its reply named. */
	readonly version: number;
	readonly on: Anchor | TurnAnchor;
	readonly state: NoteState;
	readonly turns: ReadonlyArray<NoteTurn>;
}

/** An ask's notes as its thread leaves them. */
export interface NoteTree {
	readonly notes: ReadonlyArray<NoteNode>;
	/** The notes the agent owes a move on, in order: those with it. */
	readonly owed: ReadonlyArray<string>;
	/** The notes not done, in order. */
	readonly open: ReadonlyArray<string>;
}

/** A note while the fold is building it. */
interface Building {
	readonly id: string;
	readonly version: number;
	readonly on: Anchor | TurnAnchor;
	state: NoteState;
	readonly turns: Array<NoteTurn>;
}

/** The id of an ask's note at `index`, counting from 0: `n1` for the first. */
export const noteId = (index: number): string => `n${index + 1}`;

/** What a reply says on an ask's notes: the version it is on, its new notes, and its replies. */
export interface Noted {
	readonly version: number;
	readonly notes: ReadonlyArray<NewNote>;
	readonly replies: ReadonlyArray<NoteReply>;
}

/**
 * What a reply says on an ask's notes (`Noted`): a verdict's, a read's or an answer's, and a question
 * back's that names the version its notes and replies are on, as one with any must. None for any
 * other reply, or a question back with words alone.
 */
export const notedBy = (reply: Reply): Noted | undefined => {
	switch (reply.outcome) {
		case "approved":
		case "changes_requested":
		case "read":
		case "answered":
			return { version: reply.version, notes: reply.notes ?? [], replies: reply.replies ?? [] };
		case "follow_up":
			return reply.version === undefined
				? undefined
				: { version: reply.version, notes: reply.notes ?? [], replies: reply.replies ?? [] };
		default:
			return undefined;
	}
};

/**
 * Whether a turn closes an ask that takes notes: the person's approval, read, answer or dismissal, or
 * the agent's close, an expiry among them. Nothing is owed on a closed ask, so every note still open
 * is done with it.
 */
const closes = (entry: Entry): boolean =>
	entry.author === "human"
		? entry.reply.outcome === "approved" ||
			entry.reply.outcome === "read" ||
			entry.reply.outcome === "answered" ||
			entry.reply.outcome === "dismissed"
		: entry.closed !== undefined;

/**
 * Where every note of an ask stands, from its thread. A reply's new notes, a verdict's, a read's, an
 * answer's or a question back's, are numbered on from the notes before them, each on the version its
 * reply named (`notedBy`), and its replies follow them, so a reply may resolve a note the same reply
 * made, though none the person sends does, since each names a note made before it. Replies and moves
 * on a note the thread doesn't hold change nothing.
 * A turn that closes the ask settles every note still open, so an approval's, a read's or an answer's
 * notes are done as they are made: the agent reads them, and owes no move on them, and nothing on a
 * closed ask waits on it.
 */
export const foldNotes = (thread: ReadonlyArray<Entry>): NoteTree => {
	const notes: Array<Building> = [];
	const byId = new Map<string, Building>();

	/** A reply's turn on the notes: the notes it makes, then its replies on notes made before. */
	const noting = (noted: Noted, by: { by?: Actor }, at: string) => {
		for (const made of noted.notes) {
			const note: Building = {
				id: noteId(notes.length),
				version: noted.version,
				on: made.on,
				state: "with_agent",
				turns: [{ author: "human", text: made.text, resolved: false, ...by, at }],
			};

			notes.push(note);
			byId.set(note.id, note);
		}

		for (const item of noted.replies) {
			const note = byId.get(item.note);

			if (note === undefined) {
				continue;
			}

			const resolved = item.resolved === true;
			note.turns.push(
				item.text === undefined
					? { author: "human", resolved, ...by, at }
					: { author: "human", text: item.text, resolved, ...by, at },
			);

			// Words sent with a resolve are closing words: the note is done all the same.
			if (resolved) {
				note.state = "done";
			} else if (hasWords(item.text)) {
				note.state = "with_agent";
			}
		}
	};

	for (const entry of thread) {
		if (entry.author === "human") {
			const noted = notedBy(entry.reply);

			if (noted !== undefined) {
				noting(noted, entry.by === undefined ? {} : { by: entry.by }, entry.at);
			}
		} else {
			for (const move of entry.notes ?? []) {
				const note = byId.get(move.id);

				if (note === undefined) {
					continue;
				}

				if (move.done === true) {
					note.turns.push({ author: "agent", done: true, at: entry.at });
					note.state = "done";
				} else if (move.reply !== undefined) {
					note.turns.push({ author: "agent", reply: move.reply, done: false, at: entry.at });
					note.state = "with_person";
				}
			}
		}

		if (closes(entry)) {
			for (const note of notes) {
				note.state = "done";
			}
		}
	}

	return {
		notes,
		owed: notes.flatMap((note) => (note.state === "with_agent" ? [note.id] : [])),
		open: notes.flatMap((note) => (note.state === "done" ? [] : [note.id])),
	};
};

/** An ask's note by its id. */
export const findNote = (tree: NoteTree, id: string): NoteNode | undefined =>
	tree.notes.find((note) => note.id === id);

/**
 * A version of an ask that an agent's move replaced, as the move keeps it: one of the ask's own kind,
 * `K`, with what it showed, `P`. Every version an ask's moves keep is of its own kind, as an ask never
 * changes kind; the other kinds are named only so a thread of any ask fits.
 */
export type Replaced<P, K extends AskKind> =
	| { readonly kind: K; readonly version: number; readonly prompt: P }
	| { readonly kind: Exclude<AskKind, K> };

/**
 * An ask's versions as `promptAt` reads them: its kind, the version it is at, what that shows, and its
 * thread, whose agent's moves keep each version they replaced. Its prompt is read as the caller reads
 * it, the core's as it holds it and an inbox's as it decodes it. A review's, `K` left out, an update's
 * and a question's alike.
 */
export interface Versions<P, K extends AskKind = "review"> {
	readonly kind: K;
	readonly version: number;
	readonly prompt: P;
	readonly thread: ReadonlyArray<
		| { readonly author: "human" }
		| { readonly author: "agent"; readonly replaced?: Replaced<NoInfer<P>, NoInfer<K>> }
	>;
}

/** Whether a version a move replaced is of the ask's own kind, `kind`, and so holds what it showed. */
const ofKind = <P, K extends AskKind>(
	replaced: Replaced<P, K>,
	kind: K,
): replaced is { readonly kind: K; readonly version: number; readonly prompt: P } =>
	replaced.kind === kind;

/**
 * What an ask showed at `version`, the whole of it: what it shows now, at the version it is at, or
 * what the move that replaced that version kept. A review's title and summary with its blocks, an
 * update's title and body with its blocks, a question's questions and context. `undefined` for a
 * version it never had.
 */
export const promptAt = <P, K extends AskKind>(
	ask: Versions<P, K>,
	version: number,
): P | undefined => {
	if (version === ask.version) {
		return ask.prompt;
	}

	for (const entry of ask.thread) {
		if (
			entry.author === "agent" &&
			entry.replaced !== undefined &&
			ofKind(entry.replaced, ask.kind) &&
			entry.replaced.version === version
		) {
			return entry.replaced.prompt;
		}
	}

	return undefined;
};

/**
 * The blocks a review or an update showed at `version` (`promptAt`). `undefined` for a version it never
 * had, and for an update's that showed none.
 */
export const contentAt = <B, K extends AskKind = "review">(
	ask: Versions<{ readonly content?: ReadonlyArray<B> | undefined }, K>,
	version: number,
): ReadonlyArray<B> | undefined => promptAt(ask, version)?.content;

/**
 * Why a question back that says nothing is refused: no words, no note, no reply on a note and no
 * edit to a diagram.
 */
export const ASK_SOMETHING =
	"Say what to ask: words, a note, a reply on a note, or an edit to a diagram.";

/** "n2", "n2 and n3", "n1, n2 and n3". */
export const listNotes = (ids: ReadonlyArray<string>): string =>
	ids.length <= 1 ? (ids[0] ?? "") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;

/** The blocks an ask shows, by its kind (`Notable`): a question shows none a note may be on. */
const blocksOf = (shown: Notable): ReadonlyArray<Block> =>
	shown.kind === "question" ? [] : (shown.prompt.content ?? []);

/** Why a note's place doesn't fit what an ask shows, or null when it does. */
const noteProblem = (
	shown: Notable,
	thread: ReadonlyArray<Entry>,
	on: Anchor | TurnAnchor,
	edited: ReadonlyMap<number, string>,
): string | null => {
	if ("turn" in on) {
		return turnProblem(thread, on);
	}

	if (isHeadField(on.block)) {
		return headProblem(shown, on.block, on);
	}

	const block = blocksOf(shown)[on.block - 1];

	return block === undefined
		? `This ${shown.kind} has no block ${on.block}.`
		: anchorProblem(block, on, edited.get(on.block));
};

/** A source with its line ends as `\n` and no final newline, so sources that differ only there match. */
const withLfEnds = (source: string): string => source.replaceAll("\r\n", "\n").replace(/\n$/, "");

/**
 * A line break a source may not hold: any but a line feed, alone or after a carriage return. A
 * reader of the agent's message may split lines at one, and what a person wrote never starts a
 * line of that message, a fence's end among them.
 */
const LONE_BREAK = /\r(?!\n)|[\v\f\u0085\u2028\u2029]/u;

/** A diagram a person sent back, beside the version's source it was edited from. */
interface SentDiagram {
	readonly block: number;
	/** Which Mermaid fence of a markdown block, for a diagram fenced in one. */
	readonly fence?: number | undefined;
	readonly before: string;
	readonly after: string;
}

/**
 * The diagrams a person sent back, each beside the version's source it was edited from, or why
 * they don't fit what a review showed: each is a block of the version, a Mermaid diagram (the
 * server never parses it, and dot can't be edited), named once, with no line break but a line feed
 * (`LONE_BREAK`), and not as the agent sent it (a
 * source that differs only in its line ends or its final newline is as it was sent). Only a
 * review's and an update's diagrams are edited.
 */
const sentDiagrams = (
	shown: Notable,
	diagrams: ReadonlyArray<EditedDiagram>,
): { readonly problem: string } | { readonly sent: ReadonlyArray<SentDiagram> } => {
	if (diagrams.length > 0 && shown.kind !== "review" && shown.kind !== "update") {
		return { problem: "Diagrams are edited on a review or an update." };
	}

	const sent: Array<SentDiagram> = [];

	for (const one of diagrams) {
		const block = blocksOf(shown)[one.block - 1];

		if (block === undefined) {
			return { problem: `This ${shown.kind} has no block ${one.block}.` };
		}

		if (one.fence !== undefined) {
			if (block.type !== "markdown") {
				return { problem: `Block ${one.block} is ${kindOf(block.type)}, which fences no diagram.` };
			}

			const fenced = mermaidFences(block.text)[one.fence - 1];

			if (fenced === undefined) {
				return { problem: `Block ${one.block} has no Mermaid diagram ${one.fence}.` };
			}

			if (sent.some((earlier) => earlier.block === one.block && earlier.fence === one.fence)) {
				return { problem: `Diagram ${one.fence} of block ${one.block} is in the reply twice.` };
			}

			if (LONE_BREAK.test(one.source)) {
				return {
					problem: `Diagram ${one.fence} of block ${one.block} ends a line with a character other than a line feed: end each with "\\n".`,
				};
			}

			if (withLfEnds(one.source) === withLfEnds(fenced.source)) {
				return {
					problem: `Diagram ${one.fence} of block ${one.block} is as the agent sent it: leave it out.`,
				};
			}

			sent.push({ block: one.block, fence: one.fence, before: fenced.source, after: one.source });
			continue;
		}

		if (block.type !== "diagram") {
			return { problem: `Block ${one.block} is ${kindOf(block.type)}, not a diagram.` };
		}

		if (block.syntax !== "mermaid") {
			return { problem: `Block ${one.block} is a dot diagram, which can't be edited.` };
		}

		if (sent.some((earlier) => earlier.block === one.block && earlier.fence === undefined)) {
			return { problem: `Diagram ${one.block} is in the reply twice.` };
		}

		if (LONE_BREAK.test(one.source)) {
			return {
				problem: `Diagram ${one.block} ends a line with a character other than a line feed: end each with "\\n".`,
			};
		}

		if (withLfEnds(one.source) === withLfEnds(block.source)) {
			return { problem: `Diagram ${one.block} is as the agent sent it: leave it out.` };
		}

		sent.push({ block: one.block, before: block.source, after: one.source });
	}

	return { sent };
};

/**
 * Why the person's reply doesn't fit what it says on an ask's notes and diagrams, or null when it
 * does: a verdict on a review, a read of an update, an answer to a question, or a question back on
 * any of them. `shown` is what the version the reply names shows, by the ask's kind, and `thread`
 * the ask's before it. The diagrams it carries come only on a review's verdict, an update's read, or
 * a question back on either,
 * each a Mermaid diagram block of that version, named once and changed from the agent's source. A
 * request for changes says something: a comment, a note, a reply on a note, or an edit to a
 * diagram; so does a question back: words, a note, a reply on a note, or an edit to a diagram. An
 * edit is a changed line of the diagram's source; positions alone, boxes only moved, are not one.
 * Each new note has words, on a block that version shows, anchored to a part of it the block has
 * (for a diagram sent back, lines of the source sent, and a node of it or of the version's), on a
 * field of the ask it has (a review's title or summary, an update's title or body, a question's
 * context), or on a message of the agent's in the thread. Each reply names a note the ask has,
 * once, with words or resolved.
 */
export const verdictProblem = (
	shown: Notable,
	thread: ReadonlyArray<Entry>,
	verdict: Approved | ChangesRequested | FollowUp | Read | Answered,
): string | null => {
	const tree = foldNotes(thread);
	const made = verdict.notes ?? [];
	const replies = verdict.replies ?? [];
	const checked = sentDiagrams(shown, "diagrams" in verdict ? (verdict.diagrams ?? []) : []);

	if ("problem" in checked) {
		return checked.problem;
	}

	// A diagram fenced in markdown leaves the block's notes on its markdown.
	const edits = new Map(
		checked.sent.flatMap((one) =>
			one.fence === undefined ? [[one.block, one.after] as const] : [],
		),
	);

	const editsAny = checked.sent.some((one) => diagramEdits(one.before, one.after).count > 0);
	const silent = made.length === 0 && replies.length === 0 && !editsAny;

	if (verdict.outcome === "changes_requested" && !hasWords(verdict.comment) && silent) {
		return "Say what to change: a comment, a note, a reply on a note, or an edit to a diagram.";
	}

	if (verdict.outcome === "follow_up" && !hasWords(verdict.question) && silent) {
		return ASK_SOMETHING;
	}

	for (const note of made) {
		if (!hasWords(note.text)) {
			return "Write something in each note.";
		}

		const problem = noteProblem(shown, thread, note.on, edits);

		if (problem !== null) {
			return problem;
		}
	}

	const seen = new Set<string>();

	for (const item of replies) {
		if (findNote(tree, item.note) === undefined) {
			return `No note "${item.note}".`;
		}

		if (seen.has(item.note)) {
			return `Note ${item.note} appears twice.`;
		}

		seen.add(item.note);

		if (!hasWords(item.text) && item.resolved !== true) {
			return `Say something on ${item.note}, or resolve it.`;
		}
	}

	return null;
};

/**
 * Why the agent's moves on an ask's notes don't fit, or null when they do. Each names a note the ask,
 * of `kind`, has, once, with done or a reply, and not one already done. On the agent's own move,
 * after the person wrote on notes (`owed`), every note with the agent has a move.
 */
export const movesProblem = (
	kind: AskKind,
	tree: NoteTree,
	moves: ReadonlyArray<NoteMove>,
	owed: boolean,
): string | null => {
	const seen = new Set<string>();

	for (const move of moves) {
		const note = findNote(tree, move.id);

		if (note === undefined) {
			return `This ${kind} has no note "${move.id}".`;
		}

		if (seen.has(move.id)) {
			return `Note ${move.id} appears twice.`;
		}

		seen.add(move.id);

		if ((move.done === true) === hasWords(move.reply)) {
			return `Move on ${move.id} with done or a reply: one of the two.`;
		}

		if (note.state === "done") {
			return `Note ${move.id} is done already.`;
		}
	}

	if (!owed) {
		return null;
	}

	const missing = tree.owed.filter((id) => !seen.has(id));

	return missing.length === 0
		? null
		: `Move on every note they wrote: ${listNotes(missing)} ${missing.length === 1 ? "is" : "are"} missing.`;
};
