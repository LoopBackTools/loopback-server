import { plainText } from "@loopbacktools/contract";
import type { Block, Entry } from "@loopbacktools/contract";
import type { AskRecord } from "./ask.ts";

/**
 * Search, as docs/agent-tools.md ("Recall") sets it out: one row per ask in a contentless FTS5 table,
 * holding the words of what the ask shows and of every turn of its thread, and a query read as words.
 */

/**
 * A search's words as an FTS5 query that looks for any of them. Words are split where the index's
 * `unicode61` tokenizer splits them, at anything that isn't a letter, a number or a mark that combines
 * with one, so `orange,overall`, `NEAR(orange)` and `plan.ts:42` look for each word they hold, as the
 * index holds them, and never for a phrase. Each is quoted, so a word `OR`, `NEAR` or `AND` is a word,
 * not syntax, and joined by ` OR `. Ranked by bm25, an ask matching more of the words, and rarer ones,
 * comes first, so a question asked in plain words ("what did they decide about billing") finds the
 * asks closest to it. No words at all is the empty query, which lists the newest asks instead; text
 * that holds only punctuation is the empty phrase, `""`, which matches nothing.
 */
export const ftsQuery = (text: string): string => {
	const words = text.split(/[^\p{L}\p{N}\p{M}]+/u).filter((word) => word !== "");

	if (words.length === 0) {
		return text.trim() === "" ? "" : '""';
	}

	// A word holds no quote, nor anything else FTS5 reads as syntax inside one.
	return words.map((word) => `"${word}"`).join(" OR ");
};

/**
 * What a block shows that is found by words: markdown as it reads, and the captions and region
 * labels of images, videos and diagrams. Code, diffs and a diagram's source are not prose, and are
 * left out.
 */
const blockWords = (block: Block): Array<string> => {
	switch (block.type) {
		case "markdown":
			return [plainText(block.text)];
		case "image":
			return [
				...(block.caption === undefined ? [] : [plainText(block.caption)]),
				...(block.regions ?? []).map((region) => region.label),
			];
		case "video":
		case "diagram":
			return block.caption === undefined ? [] : [plainText(block.caption)];
		default:
			return [];
	}
};

/** Markdown as it reads, when there is any. */
const prose = (markdown: string | undefined): Array<string> =>
	markdown === undefined ? [] : [plainText(markdown)];

/** What an ask shows now, as words: its title, questions and choices, context, steps, body and content. */
const shownWords = (ask: AskRecord): Array<string> => {
	switch (ask.kind) {
		case "question":
			return [
				...prose(ask.prompt.context),
				...ask.prompt.questions.flatMap((question) => [
					...(question.header === undefined ? [] : [question.header]),
					plainText(question.question),
					...(question.options ?? []).flatMap((option) => [
						option.label,
						...prose(option.description),
					]),
				]),
			];
		case "review":
			return [
				ask.prompt.title,
				...prose(ask.prompt.summary),
				...ask.prompt.content.flatMap(blockWords),
			];
		case "action":
			return [ask.prompt.title, ...prose(ask.prompt.steps)];
		case "update":
			return [
				ask.prompt.title,
				...prose(ask.prompt.body),
				...(ask.prompt.content ?? []).flatMap(blockWords),
			];
	}
};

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
				...reply.answers.flatMap((answer) => [...answer.selected, ...prose(answer.text)]),
				...prose(reply.comment),
			];
		case "approved":
			return [...prose(reply.comment), ...(reply.notes ?? []).flatMap((note) => prose(note.text))];
		case "changes_requested":
			return [
				...prose(reply.comment),
				...(reply.notes ?? []).flatMap((note) => prose(note.text)),
				...(reply.replies ?? []).flatMap((item) => prose(item.text)),
			];
		case "done":
			return prose(reply.note);
		case "cant_do":
			return prose(reply.reason);
		case "follow_up":
			return prose(reply.question);
		case "read":
		case "dismissed":
			return [];
	}
};

/**
 * The words an ask is found by, one line for each part: what it shows now, and every turn of its
 * thread, each read as it shows, markup aside. A version a change replaced is not among them.
 */
export const indexedText = (ask: AskRecord, thread: ReadonlyArray<Entry>): string =>
	[...shownWords(ask), ...thread.flatMap(turnWords)].filter((words) => words !== "").join("\n");
