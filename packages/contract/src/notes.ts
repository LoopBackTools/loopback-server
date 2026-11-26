import { anchorProblem, headProblem, turnProblem } from "./anchors.ts";
import type { Head } from "./anchors.ts";
import type {
	Actor,
	Anchor,
	Approved,
	Block,
	ChangesRequested,
	Entry,
	FollowUp,
	NewNote,
	NoteMove,
	NoteReply,
	Reply,
	TurnAnchor,
} from "./generated/schemas.gen.ts";
import { hasWords } from "./words.ts";

// A review's notes, and where each stands, are never stored: they are folded from its thread. The
// server checks the person's replies and the agent's moves with this fold, and every frontend renders
// with it, so the two can't disagree about what a turn means. Folding takes messages as a reader
// decodes them, so a reply from a newer revision (an `unknown` one) is folded past rather than
// refused. See docs/agent-tools.md, "How notes are kept".

/**
 * Where a note stands: with the agent while the person wrote on it last without resolving it, with
 * the person once the agent replied on it, and done once the agent marked it done, the person
 * resolved it, or the review closed. Words from the person on a done note reopen it, while the review
 * is open.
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
	/** The version of the review the note is on: the version its reply named. */
	readonly version: number;
	readonly on: Anchor | TurnAnchor;
	readonly state: NoteState;
	readonly turns: ReadonlyArray<NoteTurn>;
}

/** A review's notes as its thread leaves them. */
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

/** The id of a review's note at `index`, counting from 0: `n1` for the first. */
export const noteId = (index: number): string => `n${index + 1}`;

/** What a reply says on a review's notes: the version it is on, its new notes, and its replies. */
export interface Noted {
	readonly version: number;
	readonly notes: ReadonlyArray<NewNote>;
	readonly replies: ReadonlyArray<NoteReply>;
}

/**
 * What a reply says on a review's notes (`Noted`): a verdict's, and a question back's that names the version its notes and replies are on, as one with any must. None
 * for any other reply, or a question back with words alone.
 */
export const notedBy = (reply: Reply): Noted | undefined => {
	switch (reply.outcome) {
		case "approved":
		case "changes_requested":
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
 * Whether a turn closes the review: the person's approval or dismissal, or the agent's close, an
 * expiry among them. Nothing is owed on a closed review, so every note still open is done with it.
 */
const closes = (entry: Entry): boolean =>
	entry.author === "human"
		? entry.reply.outcome === "approved" || entry.reply.outcome === "dismissed"
		: entry.closed !== undefined;

/**
 * Where every note of a review stands, from its thread. A verdict's new notes, or a question back's,
 * are numbered on from the notes before them, each on the version its reply named (`notedBy`), and
 * its replies follow them, so a reply may resolve a note the same verdict made, though none the
 * person sends does, since each names a note made before it. Replies and moves on a note the thread
 * doesn't hold change nothing.
 * A turn that closes the review settles every note still open, so an approval's notes are done as
 * they are made: the agent reads them, and owes no move on them, and nothing on a closed review
 * waits on it.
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

/** A review's note by its id. */
export const findNote = (tree: NoteTree, id: string): NoteNode | undefined =>
	tree.notes.find((note) => note.id === id);

/**
 * A review's versions as `promptAt` reads them: the version it is at, what that shows, and its thread,
 * whose agent's moves keep each version they replaced. Its prompt is read as the caller reads it, the
 * core's as it holds it and an inbox's as it decodes it.
 */
export interface Versions<P> {
	readonly version: number;
	readonly prompt: P;
	readonly thread: ReadonlyArray<
		| { readonly author: "human" }
		| {
				readonly author: "agent";
				readonly replaced?:
					| { readonly kind: "review"; readonly version: number; readonly prompt: P }
					| { readonly kind: "question" | "action" | "update" };
		  }
	>;
}

/**
 * What a review showed at `version`, the whole of it, title and summary with its blocks: what it shows
 * now, at the version it is at, or what the move that replaced that version kept. `undefined` for a
 * version it never had.
 */
export const promptAt = <P>(review: Versions<P>, version: number): P | undefined => {
	if (version === review.version) {
		return review.prompt;
	}

	for (const entry of review.thread) {
		if (
			entry.author === "agent" &&
			entry.replaced?.kind === "review" &&
			entry.replaced.version === version
		) {
			return entry.replaced.prompt;
		}
	}

	return undefined;
};

/** The blocks a review showed at `version` (`promptAt`). `undefined` for a version it never had. */
export const contentAt = <B>(
	review: Versions<{ readonly content: ReadonlyArray<B> }>,
	version: number,
): ReadonlyArray<B> | undefined => promptAt(review, version)?.content;

/** Why a question back that says nothing is refused: no words, no note and no reply on a note. */
export const ASK_SOMETHING = "Say what to ask: words, a note, or a reply on a note.";

/** "n2", "n2 and n3", "n1, n2 and n3". */
export const listNotes = (ids: ReadonlyArray<string>): string =>
	ids.length <= 1 ? (ids[0] ?? "") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;

/** Why a note's place doesn't fit what a review shows, or null when it does. */
const noteProblem = (
	shown: Head & { readonly content: ReadonlyArray<Block> },
	thread: ReadonlyArray<Entry>,
	on: Anchor | TurnAnchor,
): string | null => {
	if ("turn" in on) {
		return turnProblem(thread, on);
	}

	if (on.block === "title" || on.block === "summary") {
		return headProblem(shown, on.block, on);
	}

	const block = shown.content[on.block - 1];

	return block === undefined ? `This review has no block ${on.block}.` : anchorProblem(block, on);
};

/**
 * Why the person's verdict on a review, or their question back on one, doesn't fit it, or null when
 * it does. `shown` is what the version the reply names shows, and `thread` the review's before it. A request for changes says something: a comment, a note, or a reply on a note; so does a
 * question back: words, a note, or a reply on a note. Each new note has words, on a block that
 * version shows, anchored to a part of it the block has, on its title or summary, or on a message of the agent's
 * in the thread. Each reply names a
 * note the review has, once, with words or resolved.
 */
export const verdictProblem = (
	shown: Head & { readonly content: ReadonlyArray<Block> },
	thread: ReadonlyArray<Entry>,
	verdict: Approved | ChangesRequested | FollowUp,
): string | null => {
	const tree = foldNotes(thread);
	const made = verdict.notes ?? [];
	const replies = verdict.replies ?? [];
	const silent = made.length === 0 && replies.length === 0;

	if (verdict.outcome === "changes_requested" && !hasWords(verdict.comment) && silent) {
		return "Say what to change: a comment, a note, or a reply on a note.";
	}

	if (verdict.outcome === "follow_up" && !hasWords(verdict.question) && silent) {
		return ASK_SOMETHING;
	}

	for (const note of made) {
		if (!hasWords(note.text)) {
			return "Write something in each note.";
		}

		const problem = noteProblem(shown, thread, note.on);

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
 * Why the agent's moves on a review's notes don't fit, or null when they do. Each names a note the
 * review has, once, with done or a reply, and not one already done. On the agent's own move, after
 * the person wrote on notes (`owed`), every note with the agent has a move.
 */
export const movesProblem = (
	tree: NoteTree,
	moves: ReadonlyArray<NoteMove>,
	owed: boolean,
): string | null => {
	const seen = new Set<string>();

	for (const move of moves) {
		const note = findNote(tree, move.id);

		if (note === undefined) {
			return `This review has no note "${move.id}".`;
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
