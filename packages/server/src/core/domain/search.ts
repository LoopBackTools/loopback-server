import { type Ask, type Block, type Entry, plainText } from "@loopbacktools/contract";

/**
 * Search, as docs/agent-tools.md ("Recall") sets it out: one row per ask in a contentless FTS5 table,
 * holding the words of what the ask shows and of every turn of its thread, and a query read as words.
 */

/**
 * A search's words as an FTS5 query that looks for any of them: each whitespace-separated word
 * quoted, a quote inside it doubled, joined by ` OR `. Ranked by bm25, an ask matching more of the
 * words, and rarer ones, comes first, so a question asked in plain words ("what did they decide
 * about billing") finds the asks closest to it. Nothing in a quoted string is syntax, so `NEAR(a b)`,
 * `-x`, `col:x` or a word `OR` are looked for as the words they hold. A word that holds no letter or
 * number tokenizes to nothing, and matches nothing. No words at all is the empty query, which looks
 * for nothing.
 */
export const ftsQuery = (text: string): string =>
	text
		.split(/\s+/)
		.filter((word) => word !== "")
		.map((word) => `"${word.replaceAll('"', '""')}"`)
		.join(" OR ");

/**
 * What a block shows that is found by words: markdown as it reads, and the captions and region
 * labels of images, videos and diagrams. Code, diffs and a diagram's source are not prose, and are
 * left out.
 */
const blockWords = (block: Block): string[] => {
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
const prose = (markdown: string | undefined): string[] =>
	markdown === undefined ? [] : [plainText(markdown)];

/** What an ask shows now, as words: its title, questions and choices, context, steps, body and content. */
const shownWords = (ask: Ask): string[] => {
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
const turnWords = (entry: Entry): string[] => {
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
export const indexedText = (ask: Ask): string =>
	[...shownWords(ask), ...ask.thread.flatMap(turnWords)].filter((words) => words !== "").join("\n");
