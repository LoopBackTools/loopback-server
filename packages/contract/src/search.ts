import { plainLines } from "./anchors.ts";
import type {
	ActionPrompt,
	Block,
	Entry,
	QuestionPrompt,
	ReviewPrompt,
	UpdatePrompt,
} from "./generated/schemas.gen.ts";

/**
 * Search, one reading for every part of a deployment: the words an ask is found by, which the store
 * matches a search against and a front end marks a search's hits in, where a search's words part,
 * and how each is folded before two are compared. See docs/agent-tools.md, "Recall".
 */

/** Anything that isn't a letter, a number or a mark that combines with one: where words part. */
const BETWEEN_WORDS = /[^\p{L}\p{N}\p{M}]+/u;

/**
 * A text's words, split at anything that isn't a letter, a number or a mark that combines with one:
 * so `orange,overall`, `NEAR(orange)` and `plan.ts:42` hold each word apart, and never a phrase.
 */
export const splitWords = (text: string): Array<string> =>
	text.split(BETWEEN_WORDS).filter((word) => word !== "");

/**
 * A word as search compares it: in lower case, with the accents of its Latin letters dropped, so an
 * accent written as one character or as a mark after its letter, and either written or left off, is
 * the same word. The marks other scripts spell with stay, recomposed: a voiced kana is another
 * sound, and a Devanagari vowel sign part of its word. Never stemmed: a search finds a word as
 * written.
 */
export const foldWord = (word: string): string =>
	word
		.normalize("NFKD")
		.replaceAll(/(\p{Script=Latin})\p{M}+/gu, "$1")
		.normalize("NFC")
		.toLowerCase();

/**
 * An ask as search reads it: what it shows, by its kind, and its thread. One of a kind this reader
 * can't read is found by nothing it can read.
 */
export type Searchable =
	| ((
			| { readonly kind: "question"; readonly prompt: QuestionPrompt }
			| { readonly kind: "review"; readonly prompt: ReviewPrompt }
			| { readonly kind: "action"; readonly prompt: ActionPrompt }
			| { readonly kind: "update"; readonly prompt: UpdatePrompt }
	  ) & { readonly thread: ReadonlyArray<Entry> })
	| { readonly kind: "unknown" };

/**
 * The words an ask is found by, each part one line as it reads, markup aside: its title, the rest of
 * what it shows now, and what each turn of its thread says. Markdown reads a block a line
 * (`plainLines`), so a front end shows a hit in the line it is in, as it is drawn. A version a
 * change replaced is not among them. The store indexes exactly these, in `searchLines`' order.
 */
export interface SearchWords {
	/** Its title, where its kind has one: a review's, an action's and an update's. */
	readonly title: string | undefined;
	/**
	 * The rest of what it shows now, in order: a question ask's context, then each question's header,
	 * words and choices; a review's summary and content; an action's steps; an update's body and
	 * content. Of a block, markdown as it reads, and the captions and region labels of images, videos
	 * and diagrams: code, diffs and a diagram's source are not prose, and are left out.
	 */
	readonly shown: ReadonlyArray<string>;
	/**
	 * What each turn of the thread says, one list for each turn, in the thread's order: every answer
	 * and choice, comment, note, reason and question the person sent, and every message, reply on a
	 * note and close the agent wrote. A turn that says nothing has none.
	 */
	readonly turns: ReadonlyArray<ReadonlyArray<string>>;
}

/** Text that isn't markdown, on one line: every run of whitespace one space. None where it is blank. */
const line = (text: string): Array<string> => {
	const shown = text.replaceAll(/\s+/g, " ").trim();

	return shown === "" ? [] : [shown];
};

/** A title on one line, or none where it is blank. */
const titleOf = (title: string): string | undefined => line(title)[0];

/** Markdown as it reads, a block a line, when there is any. */
const prose = (markdown: string | undefined): Array<string> =>
	markdown === undefined ? [] : plainLines(markdown);

/** What a block shows that is found by words: markdown as it reads, captions and region labels. */
const blockWords = (block: Block): Array<string> => {
	switch (block.type) {
		case "markdown":
			return prose(block.text);
		case "image":
			return [
				...prose(block.caption),
				...(block.regions ?? []).flatMap(({ label }) => line(label)),
			];
		case "video":
		case "diagram":
			return prose(block.caption);
		default:
			return [];
	}
};

/** What a reply says on an ask's notes, as words: its new notes, then its replies on notes made. */
const notesWords = (reply: {
	readonly notes?: ReadonlyArray<{ readonly text: string }>;
	readonly replies?: ReadonlyArray<{ readonly text?: string }>;
}): Array<string> => [
	...(reply.notes ?? []).flatMap((note) => prose(note.text)),
	...(reply.replies ?? []).flatMap((item) => prose(item.text)),
];

/** What one turn of a thread says, as words: every reply, note and message in it. */
const turnWords = (entry: Entry): Array<string> => {
	if (entry.author === "agent") {
		return [
			...prose(entry.message),
			...(entry.notes ?? []).flatMap((move) => prose(move.reply)),
			...prose(entry.closed),
		];
	}

	const { reply } = entry;

	switch (reply.outcome) {
		case "answered":
			return [
				...reply.answers.flatMap((answer) => [
					...answer.selected.flatMap(line),
					...prose(answer.text),
				]),
				...prose(reply.comment),
				...notesWords(reply),
			];
		case "approved":
		case "changes_requested":
		case "read":
			return [...prose(reply.comment), ...notesWords(reply)];
		case "done":
			return prose(reply.note);
		case "cant_do":
			return prose(reply.reason);
		case "follow_up":
			return [...prose(reply.question), ...notesWords(reply)];
		case "dismissed":
		case "unknown":
			return [];
	}
};

/** The words an ask is found by (`SearchWords`): its title, what else it shows, and its thread's. */
export const searchWords = (ask: Searchable): SearchWords => {
	if (ask.kind === "unknown") {
		return { title: undefined, shown: [], turns: [] };
	}

	const turns = ask.thread.map(turnWords);

	switch (ask.kind) {
		case "question":
			return {
				title: undefined,
				shown: [
					...prose(ask.prompt.context),
					...ask.prompt.questions.flatMap((question) => [
						...(question.header === undefined ? [] : line(question.header)),
						...prose(question.question),
						...(question.options ?? []).flatMap((option) => [
							...line(option.label),
							...prose(option.description),
						]),
					]),
				],
				turns,
			};
		case "review":
			return {
				title: titleOf(ask.prompt.title),
				shown: [...prose(ask.prompt.summary), ...ask.prompt.content.flatMap(blockWords)],
				turns,
			};
		case "action":
			return { title: titleOf(ask.prompt.title), shown: prose(ask.prompt.steps), turns };
		case "update":
			return {
				title: titleOf(ask.prompt.title),
				shown: [...prose(ask.prompt.body), ...(ask.prompt.content ?? []).flatMap(blockWords)],
				turns,
			};
	}
};

/** Every line of an ask's words, in the order the store indexes them: its title, then what else it shows, then each turn's. */
export const searchLines = (words: SearchWords): Array<string> => [
	...(words.title === undefined ? [] : [words.title]),
	...words.shown,
	...words.turns.flat(),
];
