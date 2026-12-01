import type {
	Anchor,
	Block,
	CodeBlock,
	DiagramBlock,
	DiffBlock,
	Entry,
	ImageBlock,
	LineRange,
	Region,
	Spot,
	TurnAnchor,
} from "./generated/schemas.gen.ts";
import { hasWords } from "./words.ts";

// What a note is on, checked against the block it names, in the version the note is on. The server
// refuses a note that doesn't fit with this, and an inbox can check before it sends one. Blocks are
// taken as a reader decodes them, so a block from a newer revision (an `unknown` one) is let through
// rather than refused: only the server, which holds the exact shapes, has the last word.

// Everything here reads text an agent sent, up to an ask's 256 KiB, on the space that holds it. Each
// pass is linear in the text's length. A regular expression never scans ahead for a closing mark it
// may not find, from every opening one, and never has two runs side by side that could take the same
// character, nor a run before a mark it could take too: each such shape backtracks in time that grows
// with the square of a line's length. Pairing marks, fences and a line's marks are read by hand.

/**
 * Text held aside while markup is stripped around it, and put back after: code, and escapes. Each is
 * held as its number between two private-use characters, which no markup matches.
 */
const HELD = /\uE000(\d+)\uE001/g;

/** Character references by name, each with the text it stands for. */
interface Entities {
	readonly [name: string]: string;
}

const ENTITIES: Entities = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** HTML's character references, as a page shows them. */
const decodeEntities = (text: string): string =>
	text.replaceAll(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,32});/gi, (whole, name: string) => {
		if (name.startsWith("#")) {
			const code =
				name[1] === "x" || name[1] === "X"
					? Number.parseInt(name.slice(2), 16)
					: Number(name.slice(1));

			return Number.isInteger(code) && code > 0 && code <= 0x10_ff_ff
				? String.fromCodePoint(code)
				: whole;
		}

		return ENTITIES[name.toLowerCase()] ?? whole;
	});

/** Runs of whitespace as one space, the ends trimmed, in one normal form. */
const collapse = (text: string): string => text.normalize("NFC").replaceAll(/\s+/g, " ").trim();

const SPACE = /\s/;
const PUNCTUATION = /[\p{P}\p{S}]/u;

/** Whether a character beside a run of marks is space: the start and end of the text count as space. */
const isSpace = (char: string | undefined): boolean => char === undefined || SPACE.test(char);

const isPunctuation = (char: string | undefined): boolean =>
	char !== undefined && PUNCTUATION.test(char);

/** A run of one emphasis mark, and how much of it is still unpaired. */
interface Run {
	readonly start: number;
	readonly end: number;
	/** Marks still unpaired, counted from the end of an opening run or the start of a closing one. */
	remaining: number;
	/** Marks a closing run has paired, from its start. */
	paired: number;
}

/**
 * One paragraph with its emphasis, strong and strikethrough marks dropped, paired as CommonMark and
 * GFM pair them: a run of `*`, `_` or `~` opens or closes by what flanks it, `_` never inside a word,
 * and a closing run takes the nearest open run of its mark. Two tildes pair with two, one with one.
 * Unpaired marks stay, as they show. Each run is opened and closed at most once, so this is linear.
 */
const unemphasiseParagraph = (text: string): string => {
	const dropped = new Uint8Array(text.length);
	const open = new Map<string, Array<Run>>();
	let index = 0;

	while (index < text.length) {
		const mark = text[index];

		if (mark !== "*" && mark !== "_" && mark !== "~") {
			index++;
			continue;
		}

		let end = index + 1;

		while (text[end] === mark) {
			end++;
		}

		const before = text[index - 1];
		const after = text[end];

		const left =
			!isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));

		const right =
			!isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));

		const opens = mark === "_" ? left && (!right || isPunctuation(before)) : left;
		const closes = mark === "_" ? right && (!left || isPunctuation(after)) : right;
		const length = end - index;
		const run: Run = { start: index, end, remaining: length, paired: 0 };
		index = end;

		// Strikethrough is one or two tildes, paired with as many; a longer run shows as it is.
		if (mark === "~" && length > 2) {
			continue;
		}

		const key = mark === "~" ? `~${length}` : mark;
		const stack = open.get(key) ?? [];
		open.set(key, stack);

		for (let opener = closes ? stack.at(-1) : undefined; opener !== undefined;) {
			const take = mark === "~" ? length : run.remaining >= 2 && opener.remaining >= 2 ? 2 : 1;
			dropped.fill(1, opener.start + opener.remaining - take, opener.start + opener.remaining);
			dropped.fill(1, run.start + run.paired, run.start + run.paired + take);
			opener.remaining -= take;
			run.remaining -= take;
			run.paired += take;

			if (opener.remaining === 0) {
				stack.pop();
			}

			opener = run.remaining > 0 ? stack.at(-1) : undefined;
		}

		if (opens && run.remaining > 0 && run.paired === 0) {
			stack.push(run);
		}
	}

	let kept = "";
	let from = 0;

	for (let at = 0; at <= text.length; at++) {
		if (at === text.length || dropped[at] === 1) {
			kept += text.slice(from, at);
			from = at + 1;
		}
	}

	return kept;
};

/** Emphasis dropped paragraph by paragraph: marks never pair across a blank line. */
const unemphasise = (text: string): string =>
	text
		.split(/(\n[ \t]*\n)/)
		.map(unemphasiseParagraph)
		.join("");

/** A code span: where it starts and ends, its backticks included, and where its code does. */
interface CodeSpan {
	readonly start: number;
	readonly end: number;
	readonly code: string;
}

/**
 * The code spans of a paragraph, as CommonMark finds them: a run of backticks, up to the next run of
 * as many. A run with no such run after it shows as it is. Each run's partner is found by walking the
 * runs once, from the end.
 */
const codeSpans = (text: string): Array<CodeSpan> => {
	const runs = Array.from(text.matchAll(/`+/g), (match) => ({
		start: match.index,
		end: match.index + match[0].length,
	}));

	const partner = Array.from({ length: runs.length }, () => -1);
	const nextOfLength = new Map<number, number>();

	for (let index = runs.length - 1; index >= 0; index--) {
		const run = runs[index];

		if (run === undefined) {
			continue;
		}

		const length = run.end - run.start;
		partner[index] = nextOfLength.get(length) ?? -1;
		nextOfLength.set(length, index);
	}

	const spans: Array<CodeSpan> = [];

	for (let index = 0; index < runs.length;) {
		const opening = runs[index];
		const closing = runs[partner[index] ?? -1];

		if (opening === undefined || closing === undefined) {
			index++;
			continue;
		}

		const code = text.slice(opening.end, closing.start);

		const padded =
			code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "";

		spans.push({ start: opening.start, end: closing.end, code: padded ? code.slice(1, -1) : code });
		index = (partner[index] ?? index) + 1;
	}

	return spans;
};

/** Code spans held aside, their code as it shows. */
const holdCodeSpans = (text: string, hold: (code: string) => string): string => {
	let shown = "";
	let from = 0;

	for (const span of codeSpans(text)) {
		shown += text.slice(from, span.start) + hold(span.code);
		from = span.end;
	}

	return shown + text.slice(from);
};

/** HTML comments dropped. One left open hides nothing: it shows as it is. */
const dropComments = (text: string): string => {
	let shown = "";
	let from = 0;

	for (;;) {
		const opening = text.indexOf("<!--", from);

		if (opening === -1) {
			break;
		}

		const closing = text.indexOf("-->", opening + 4);

		if (closing === -1) {
			break;
		}

		shown += text.slice(from, opening);
		from = closing + 3;
	}

	return shown + text.slice(from);
};

/** A line of a fence: up to three spaces, a run of three or more backticks or tildes, and the rest. */
const fenceOf = (
	line: string,
): { readonly mark: string; readonly length: number; readonly rest: string } | undefined => {
	let at = 0;

	while (at < 3 && line[at] === " ") {
		at++;
	}

	const mark = line[at];

	if (mark !== "`" && mark !== "~") {
		return undefined;
	}

	let end = at;

	while (line[end] === mark) {
		end++;
	}

	return end - at >= 3 ? { mark, length: end - at, rest: line.slice(end) } : undefined;
};

/** A Mermaid diagram a markdown text fences: its number among them, from 1, and its source. */
export interface MermaidFence {
	readonly fence: number;
	readonly source: string;
	/** The lines its source spans, from the line after its opening fence to before its closing one. */
	readonly start: number;
	readonly end: number;
}

/**
 * The Mermaid diagrams a markdown text fences, in order: each fenced code block whose info string's
 * first word is `mermaid`, read as `holdFences` reads fences, numbered from 1. An edited diagram of
 * markdown (`EditedDiagram.fence`) names one by its number, and the inbox numbers them with this.
 */
export const mermaidFences = (markdown: string): ReadonlyArray<MermaidFence> => {
	const lines = markdown.replaceAll(/\r\n?/g, "\n").split("\n");
	const found: Array<MermaidFence> = [];

	for (let index = 0; index < lines.length; index++) {
		const opening = fenceOf(lines[index] ?? "");

		if (opening === undefined || (opening.mark === "`" && opening.rest.includes("`"))) {
			continue;
		}

		let end = index + 1;

		for (; end < lines.length; end++) {
			const closing = fenceOf(lines[end] ?? "");

			if (
				closing !== undefined &&
				closing.mark === opening.mark &&
				closing.length >= opening.length &&
				isBlank(closing.rest)
			) {
				break;
			}
		}

		if (opening.rest.trim().split(/\s+/u)[0] === "mermaid") {
			found.push({
				fence: found.length + 1,
				source: lines.slice(index + 1, end).join("\n"),
				start: index + 1,
				end,
			});
		}

		index = end;
	}

	return found;
};

/**
 * A markdown text with its Mermaid diagram `fence` (`mermaidFences`) given `source` in place of
 * its own, the fences around it kept; as it was, with no such diagram.
 */
export const withFence = (markdown: string, fence: number, source: string): string => {
	const found = mermaidFences(markdown)[fence - 1];

	if (found === undefined) {
		return markdown;
	}

	const lines = markdown.replaceAll(/\r\n?/g, "\n").split("\n");

	return [
		...lines.slice(0, found.start),
		...source.replaceAll(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"),
		...lines.slice(found.end),
	].join("\n");
};

/**
 * Fenced code held aside as it is written, read a line at a time: from a fence to the next fence of
 * the same mark, at least as long, with nothing after it. A backtick fence's opening line holds no
 * other backtick, and one left open runs to the end.
 */
const holdFences = (
	lines: ReadonlyArray<string>,
	hold: (code: string) => string,
): Array<string> => {
	const shown: Array<string> = [];

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const opening = fenceOf(line);

		if (opening === undefined || (opening.mark === "`" && opening.rest.includes("`"))) {
			shown.push(line);
			continue;
		}

		let end = index + 1;

		for (; end < lines.length; end++) {
			const closing = fenceOf(lines[end] ?? "");

			if (
				closing !== undefined &&
				closing.mark === opening.mark &&
				closing.length >= opening.length &&
				isBlank(closing.rest)
			) {
				break;
			}
		}

		shown.push(hold(lines.slice(index + 1, end).join("\n")));
		index = end;
	}

	return shown;
};

/** Whether text is only spaces and tabs. */
const isBlank = (text: string): boolean => {
	for (const char of text) {
		if (char !== " " && char !== "\t") {
			return false;
		}
	}

	return true;
};

/** Up to three spaces, as a line may start with before its block's mark. */
const indent = (line: string): number => {
	let at = 0;

	while (at < 3 && line[at] === " ") {
		at++;
	}

	return at;
};

/** A thematic break: three or more of one of `-`, `*` and `_`, spaced as they like. */
const isBreak = (line: string): boolean => {
	const at = indent(line);
	const mark = line[at];

	if (mark !== "-" && mark !== "*" && mark !== "_") {
		return false;
	}

	let count = 0;

	for (const char of line.slice(at)) {
		if (char === mark) {
			count++;
		} else if (char !== " " && char !== "\t") {
			return false;
		}
	}

	return count >= 3;
};

/** A setext heading's underline: a run of `=` or `-`, then nothing but spaces. */
const isUnderline = (line: string): boolean => {
	const at = indent(line);
	const mark = line[at];

	if (mark !== "=" && mark !== "-") {
		return false;
	}

	let end = at;

	while (line[end] === mark) {
		end++;
	}

	return isBlank(line.slice(end));
};

/** A line's quote marks, `>`, however many and however spaced, dropped. */
const unquoted = (line: string): string => {
	let from = 0;

	for (;;) {
		let at = from;

		while (line[at] === " " || line[at] === "\t") {
			at++;
		}

		if (line[at] !== ">") {
			return line.slice(from);
		}

		from = at + 1;

		if (line[from] === " " || line[from] === "\t") {
			from++;
		}
	}
};

const REFERENCE = /^ {0,3}\[[^[\]]+\]:[ \t]*\S/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const LIST_MARK = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const DELIMITER_CELL = /^:?-+:?$/;

/** A table's delimiter row: cells of dashes, each with a colon at either end if it likes. */
const isDelimiterRow = (line: string): boolean => {
	if (!line.includes("|")) {
		return false;
	}

	let cells = line.trim();

	if (cells.startsWith("|")) {
		cells = cells.slice(1);
	}

	if (cells.endsWith("|")) {
		cells = cells.slice(0, -1);
	}

	return cells.split("|").every((cell) => DELIMITER_CELL.test(cell.trim()));
};

/**
 * How a line of markdown stands among the blocks it reads as: it parts the blocks either side of it
 * and shows nothing (`apart`: a blank line, a thematic break, a setext underline, a reference's
 * definition), or is a table's delimiter row, which parts them too and makes a table of the lines
 * around it (`delimiter`); it is a block of its own (`alone`: a heading, a table's row); it starts a
 * block the lines after it carry on (`opens`: a list's item); it carries on the block before it, or
 * starts one after a part (`carries`: a paragraph's line); or it is fenced code, each line of which
 * is a line (`code`).
 */
type Standing = "apart" | "delimiter" | "alone" | "opens" | "carries" | "code";

/** One line of markdown as it shows, and how it stands among the blocks around it. */
interface ShownLine {
	readonly text: string;
	readonly standing: Standing;
}

/**
 * One line as it shows: without its quote, heading or list marks, a table's cells apart, and nothing
 * of a thematic break, a setext underline, a reference's definition or a table's delimiter row.
 */
const shownLine = (line: string): ShownLine => {
	const body = unquoted(line);

	if (REFERENCE.test(body) || isBreak(body) || isUnderline(body)) {
		return { text: "", standing: "apart" };
	}

	const unmarked = body.replace(HEADING, "").replace(LIST_MARK, "");

	if (isDelimiterRow(unmarked)) {
		return { text: "", standing: "delimiter" };
	}

	const row = unmarked.trimStart();

	// A table's cells show apart: its pipes, a closing one too, as spaces.
	if (row.startsWith("|")) {
		return { text: row.slice(1).replaceAll("|", " "), standing: "alone" };
	}

	const standing: Standing = HEADING.test(body)
		? "alone"
		: LIST_MARK.test(body)
			? "opens"
			: isBlank(unmarked)
				? "apart"
				: "carries";

	return { text: unmarked, standing };
};

/**
 * Lines as they stand once a table's rows are read as rows, as GFM reads a table whose rows have no
 * pipe at their start: the header over a delimiter row, and each line under it until a part.
 */
const tabled = (lines: ReadonlyArray<ShownLine>): Array<ShownLine> => {
	const rows = lines.map((line, index) => {
		const next = lines[index + 1];

		return line.standing === "carries" && next?.standing === "delimiter"
			? { ...line, standing: "alone" as const }
			: line;
	});

	let inTable = false;

	return rows.map((line) => {
		if (line.standing === "delimiter") {
			inTable = true;

			return line;
		}

		inTable &&= line.standing === "carries" || line.standing === "alone";

		return inTable ? { ...line, standing: "alone" } : line;
	});
};

/**
 * Markdown as a reader sees it once it is rendered, a line of it at a time, each with how it stands
 * among the blocks it reads as: links and images as their text, code without its backticks, no
 * emphasis, heading, quote or list marks, escapes and entities as what they show. A link's text and
 * destination hold no brackets or parentheses of their own here, so each is bounded by the next one.
 * Fences and a line's marks are read a line at a time, by hand.
 */
const readMarkdown = (markdown: string): Array<ShownLine> => {
	const held: Array<string> = [];
	const hold = (text: string) => `\uE000${held.push(text) - 1}\uE001`;
	const fences = new Set<string>();

	// Fenced code shows as it is written, and inline code too: nothing in either is markup.
	const fenced = holdFences(markdown.replaceAll(/\r\n?/g, "\n").split("\n"), (code) => {
		const mark = hold(code);
		fences.add(mark);

		return mark;
	}).join("\n");

	const inline = dropComments(
		// A backslash before punctuation shows the punctuation alone, so an escaped `<` opens no comment.
		holdCodeSpans(fenced, hold).replaceAll(/\\([!-/:-@[-`{-~])/g, (_, escaped: string) =>
			hold(escaped),
		),
	)
		.replaceAll(/<((?:https?|mailto):[^<>\s]+)>/gi, (_, url: string) => hold(url))
		// Tags that break a line show as a space between what they part; any other shows nothing.
		.replaceAll(/<\/?(?:br|p|div|li|ul|ol|tr|td|th|table|h[1-6]|hr|blockquote|pre)\b[^<>]*>/gi, " ")
		.replaceAll(/<\/?[a-z][a-z0-9-]*(?:[\s/][^<>]*)?>/gi, "")
		.replaceAll(/!\[([^[\]]*)\]\([^()]*\)/g, "$1")
		.replaceAll(/!\[([^[\]]*)\]\[[^[\]]*\]/g, "$1")
		.replaceAll(/\[([^[\]]+)\]\([^()]*\)/g, "$1")
		.replaceAll(/\[([^[\]]+)\]\[[^[\]]*\]/g, "$1");

	const lines = tabled(
		inline.split("\n").map((line) => {
			const shown = shownLine(line);

			return fences.has(shown.text.trim()) ? { ...shown, standing: "code" as const } : shown;
		}),
	);

	// Emphasis pairs across a paragraph's lines, and dropping it leaves every line where it was.
	const unemphasised = unemphasise(lines.map((line) => line.text).join("\n")).split("\n");

	// Held text can hold what looked like a held mark, so it is put back last, in one pass.
	return lines.map((line, index) => ({
		text: decodeEntities(unemphasised[index] ?? "").replaceAll(
			HELD,
			(_, at: string) => held[Number(at)] ?? "",
		),
		standing: line.standing,
	}));
};

/**
 * Markdown as a reader sees it once it is rendered, for matching what they select against it: what
 * `readMarkdown` reads, with whitespace collapsed.
 */
export const plainText = (markdown: string): string =>
	collapse(
		readMarkdown(markdown)
			.map((line) => line.text)
			.join("\n"),
	);

/**
 * Markdown as a reader sees it once it is rendered, a block a line, as it is drawn: each paragraph
 * and heading one line, however its source is wrapped, so each item of a list is one; a table a line
 * a row; fenced code a line a line. Whitespace is collapsed in each, and a block that shows nothing
 * gives none. Joined by spaces, they are `plainText`.
 */
export const plainLines = (markdown: string): Array<string> => {
	const blocks: Array<Array<string>> = [];
	let carried: Array<string> | undefined;

	for (const { text, standing } of readMarkdown(markdown)) {
		switch (standing) {
			case "apart":
			case "delimiter":
				carried = undefined;
				break;
			case "alone":
				blocks.push([text]);
				carried = undefined;
				break;
			case "code":
				blocks.push(...text.split("\n").map((line) => [line]));
				carried = undefined;
				break;
			case "opens":
				carried = [text];
				blocks.push(carried);
				break;
			case "carries":
				if (carried === undefined) {
					carried = [text];
					blocks.push(carried);
				} else {
					carried.push(text);
				}

				break;
		}
	}

	return blocks.flatMap((block) => {
		const line = collapse(block.join("\n"));

		return line === "" ? [] : [line];
	});
};

/** Text without the marks that differ most between one renderer and another, for a looser match. */
const loose = (text: string): string => collapse(text.replaceAll(/[*_~`|\\]/g, ""));

/** The text a block shows, in each form a quote of it may be matched against. */
const shownText = (block: Block): Array<string> => {
	switch (block.type) {
		case "markdown":
			return [plainText(block.text)];
		case "code":
			return [block.code];
		case "diff":
			return [block.diff, block.diff.replaceAll(/^[ +-]/gm, "")];
		case "image":
		case "video":
			return block.caption === undefined ? [] : [plainText(block.caption)];
		case "diagram":
			return [...(block.caption === undefined ? [] : [plainText(block.caption)]), block.source];
		default:
			return [];
	}
};

/**
 * What each block shows, in the forms a quote is matched against, worked out once for each block, so
 * a verdict with many notes on one large block reads it once. Blocks are messages, never changed in
 * place, so a block is its own key.
 */
const shownForms = new WeakMap<
	Block,
	ReadonlyArray<{ readonly exact: string; readonly near: string }>
>();

/**
 * Whether a quote appears in what a block shows: as it is, or as it is without the marks renderers
 * differ on. A quote of those marks alone is matched only as it is: without them it is nothing,
 * which every text holds.
 */
const quotes = (block: Block, quote: string): boolean => {
	const exact = collapse(quote);

	if (exact === "") {
		return false;
	}

	const near = loose(quote);
	let forms = shownForms.get(block);

	if (forms === undefined) {
		forms = shownText(block).map((text) => ({ exact: collapse(text), near: loose(text) }));
		shownForms.set(block, forms);
	}

	return forms.some(
		(form) => form.exact.includes(exact) || (near !== "" && form.near.includes(near)),
	);
};

/** The lines of code, the closing newline starting none. */
const codeLines = (code: string): Array<string> => code.replace(/\r?\n$/, "").split(/\r?\n/);

/** The lines a code block numbers: from its startLine, or from 1. */
export const codeLineRange = (block: CodeBlock): readonly [first: number, last: number] => {
	const first = block.startLine ?? 1;

	return [first, first + codeLines(block.code).length - 1];
};

/** One line of a diff: unchanged, added or removed, with its number on each side it is numbered on. */
export interface DiffLine {
	readonly kind: "context" | "added" | "removed";
	/**
	 * Its number in the old file: none for an added line, and none for a line its hunk doesn't
	 * number, past what its range counts or in a hunk with no range.
	 */
	readonly old?: number;
	/** Its number in the new file: none for a removed line, and none for a line its hunk doesn't number. */
	readonly new?: number;
	readonly text: string;
	/** That no line break ends it: git's "\ No newline at end of file" follows it. */
	readonly noNewline?: true;
}

/** Where a hunk starts in one side's file, and how many of that file's lines its range counts. */
export interface HunkRange {
	readonly start: number;
	readonly count: number;
}

/** A run of changed lines and the unchanged ones around them. */
export interface DiffHunk {
	/**
	 * Its range on each side, as `@@ -14,9 +14,13 @@` gives it; none for changes a diff gives with no
	 * range before them, as an agent's hand-written one can, whose lines are numbered on neither side.
	 */
	readonly range?: { readonly old: HunkRange; readonly new: HunkRange };
	/**
	 * How many unchanged lines of the new file lie between the hunk before it and this one, which the
	 * diff leaves out, as their ranges say: none before a file's first hunk, and none where either
	 * hunk has no range.
	 */
	readonly hiddenBefore: number;
	readonly lines: ReadonlyArray<DiffLine>;
}

/**
 * One file of a diff: its path as the diff names it, its hunks, and its numbered lines by the number
 * each side gives them, which are the lines a note on that side may be on.
 */
export interface DiffFile {
	/** Where the file is now, or where it was for one deleted, without git's `a/` or `b/`. */
	readonly path: string;
	/** Where it was, for one renamed. */
	readonly from?: string;
	/** Whether git gave it as a binary file, which has no lines to show. */
	readonly binary: boolean;
	readonly hunks: ReadonlyArray<DiffHunk>;
	/** How many lines it adds, numbered or not. */
	readonly added: number;
	/** How many lines it removes, numbered or not. */
	readonly removed: number;
	readonly old: ReadonlyMap<number, string>;
	readonly new: ReadonlyMap<number, string>;
}

/** A path as a diff's header writes it: without a timestamp after a tab, or git's `a/` or `b/`. */
const headerPath = (raw: string): string | undefined => {
	const tab = raw.indexOf("\t");
	const path = (tab === -1 ? raw : raw.slice(0, tab)).trim();

	if (path === "/dev/null") {
		return undefined;
	}

	return path.startsWith("a/") || path.startsWith("b/") ? path.slice(2) : path;
};

/** A hunk's header: where it starts on each side, and how many lines each counts, one when unsaid. */
const RANGE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * What a line of a hunk is, by its first character: an unchanged line starts with a space, or is
 * blank, as some tools write an empty one; any other is no line of a hunk.
 */
const lineKind = (line: string): DiffLine["kind"] | undefined => {
	switch (line.charAt(0)) {
		case "-":
			return "removed";
		case "+":
			return "added";
		case " ":
		case "":
			return "context";
		default:
			return undefined;
	}
};

/**
 * How many of a file's lines lie between two hunks' ranges on one side: a range of no lines names the
 * line before where its lines would be.
 */
const hiddenBetween = (before: HunkRange, after: HunkRange): number => {
	const end = before.count === 0 ? before.start : before.start + before.count - 1;
	const resumes = after.count === 0 ? after.start + 1 : after.start;

	return Math.max(0, resumes - end - 1);
};

/**
 * Reads a unified diff, as `git diff` writes several files or an agent writes one by hand (`diffFiles`).
 * Read a line at a time, by hand.
 */
const readDiff = (diff: string, filename: string | undefined): ReadonlyArray<DiffFile> => {
	interface Reading {
		readonly range?: { readonly old: HunkRange; readonly new: HunkRange };
		readonly lines: Array<DiffLine>;
	}

	interface Building {
		path: string | undefined;
		from: string | undefined;
		binary: boolean;
		readonly hunks: Array<Reading>;
	}

	const files: Array<Building> = [];
	let file: Building | undefined;
	let hunk: Reading | undefined;
	let oldAt = 0;
	let newAt = 0;
	// How many lines the hunk's range says are still to come on each side.
	let oldLeft = 0;
	let newLeft = 0;
	// Blank lines no range counts, held back: lines of the hunk if more of it follows, and the end of
	// the diff if nothing does.
	let blanks = 0;

	const start = (): Building => {
		const made: Building = { path: undefined, from: undefined, binary: false, hunks: [] };
		files.push(made);
		file = made;
		hunk = undefined;
		oldLeft = 0;
		newLeft = 0;
		blanks = 0;

		return made;
	};

	const rows = diff.split(/\r?\n/);

	for (const [at, line] of rows.entries()) {
		// A new file, whatever the hunk before says is still to come: no hunk's line starts with "d",
		// and a hunk an agent trimmed may say it has more lines than it gives.
		if (line.startsWith("diff --git ")) {
			const made = start();
			// "diff --git a/<from> b/<path>": the last " b/" parts them.
			const split = line.lastIndexOf(" b/");

			if (line.startsWith("diff --git a/") && split > "diff --git a/".length) {
				made.from = line.slice("diff --git a/".length, split);
				made.path = line.slice(split + " b/".length);
			}

			continue;
		}

		const counting = oldLeft > 0 || newLeft > 0;

		// A file's header is "---" over "+++". Inside a hunk that hasn't run its course, the same pair
		// is a removed line starting "--" and an added one starting "++".
		if (!counting) {
			if (line.startsWith("--- ") && rows[at + 1]?.startsWith("+++ ") === true) {
				const named = file === undefined || file.hunks.length > 0 ? start() : file;
				named.from = headerPath(line.slice(4)) ?? named.from;
				continue;
			}

			if (file !== undefined && file.hunks.length === 0) {
				if (line.startsWith("+++ ")) {
					file.path = headerPath(line.slice(4)) ?? file.path;
					continue;
				}

				if (line.startsWith("rename from ")) {
					file.from = line.slice("rename from ".length);
					continue;
				}

				if (line.startsWith("rename to ")) {
					file.path = line.slice("rename to ".length);
					continue;
				}

				if (line.startsWith("Binary files ") || line === "GIT binary patch") {
					file.binary = true;
					continue;
				}
			}
		}

		const range = RANGE.exec(line);

		if (range !== null) {
			const old = { start: Number(range[1]), count: range[2] === undefined ? 1 : Number(range[2]) };

			const fresh = {
				start: Number(range[3]),
				count: range[4] === undefined ? 1 : Number(range[4]),
			};

			const opened: Reading = { range: { old, new: fresh }, lines: [] };
			(file ?? start()).hunks.push(opened);
			hunk = opened;
			oldAt = old.start;
			oldLeft = old.count;
			newAt = fresh.start;
			newLeft = fresh.count;
			blanks = 0;
			continue;
		}

		if (line.startsWith("\\")) {
			// "\ No newline at end of file", after the line it is about.
			const last = hunk?.lines.at(-1);

			if (hunk !== undefined && last !== undefined) {
				hunk.lines[hunk.lines.length - 1] = { ...last, noNewline: true };
			}

			continue;
		}

		const kind = lineKind(line);

		if (kind === undefined) {
			continue;
		}

		// Whether its range still counts it: on its own side, or on both for an unchanged line.
		const counted = {
			removed: oldLeft > 0,
			added: newLeft > 0,
			context: oldLeft > 0 && newLeft > 0,
		}[kind];

		// A blank line is an unchanged empty one while its hunk's range counts it; past that, it is one
		// only once more of the hunk follows it, and before any hunk it is nothing.
		if (line === "" && !counted) {
			blanks += hunk === undefined ? 0 : 1;
			continue;
		}

		// Changes with no range before them, as an agent writes a diff by hand: numbered on neither side.
		let into = hunk;

		if (into === undefined) {
			into = { lines: [] };
			(file ?? start()).hunks.push(into);
			hunk = into;
		}

		for (; blanks > 0; blanks--) {
			into.lines.push({ kind: "context", text: "" });
		}

		const text = line.slice(1);

		if (!counted) {
			into.lines.push({ kind, text });
		} else if (kind === "removed") {
			into.lines.push({ kind, old: oldAt++, text });
			oldLeft--;
		} else if (kind === "added") {
			into.lines.push({ kind, new: newAt++, text });
			newLeft--;
		} else {
			into.lines.push({ kind, old: oldAt++, new: newAt++, text });
			oldLeft--;
			newLeft--;
		}
	}

	return files.flatMap((built): Array<DiffFile> => {
		// A file the diff names with no line to show, as one whose mode alone changed, is none.
		if (!built.binary && built.hunks.every((each) => each.lines.length === 0)) {
			return [];
		}

		const old = new Map<number, string>();
		const fresh = new Map<number, string>();
		let added = 0;
		let removed = 0;

		for (const each of built.hunks) {
			for (const line of each.lines) {
				if (line.old !== undefined) {
					old.set(line.old, line.text);
				}

				if (line.new !== undefined) {
					fresh.set(line.new, line.text);
				}

				added += line.kind === "added" ? 1 : 0;
				removed += line.kind === "removed" ? 1 : 0;
			}
		}

		const hunks = built.hunks.map(({ range, lines }, index): DiffHunk => {
			const before = built.hunks[index - 1]?.range;

			const hiddenBefore =
				before === undefined || range === undefined ? 0 : hiddenBetween(before.new, range.new);

			return range === undefined ? { hiddenBefore, lines } : { range, hiddenBefore, lines };
		});

		const path = built.path ?? built.from ?? filename ?? "";
		const read = { path, binary: built.binary, hunks, added, removed, old, new: fresh };

		return [built.from === undefined || built.from === path ? read : { ...read, from: built.from }];
	});
};

/** Diffs' files as read, by the diff's text and then the filename it was given. */
const readDiffs = new Map<string, Map<string | undefined, ReadonlyArray<DiffFile>>>();

/** How many diffs' files are kept: those of the asks a front end shows, and a few more. */
const KEPT_DIFFS = 32;

/**
 * Each file of a unified diff, as `git diff` writes several or an agent writes one by hand, with its
 * hunks and each line's kind, and its lines by the number the old file and the new file give each,
 * as its hunks count them: each file numbers its own. A hunk numbers a line only while its range has
 * some left on that line's side, both sides for an unchanged one: a line past that, as an agent's
 * under-counted hunk gives, is listed unnumbered, as is every line of changes given with no range
 * before them. A blank line inside the count is an unchanged empty line, and one past it is the end
 * of the diff unless more of the hunk follows.
 *
 * A file starts at `diff --git`, even inside a hunk that says it has more lines to come, as one an
 * agent trimmed does, or at a `---` and `+++` pair outside a hunk's count, once the file before has a
 * hunk; inside one, that pair is a removed line and an added one. A file is named where it is now,
 * or where it was for one deleted, and `filename` for one the diff doesn't name. One with nothing to
 * show is left out, so text that holds no changes reads as none, to be shown as it came.
 *
 * A diff's text is read once however often its files are asked for: by a front end's view of it, by
 * each note on its lines, and on each key a person types beside it.
 */
export const diffFiles = (diff: string, filename?: string): ReadonlyArray<DiffFile> => {
	let named = readDiffs.get(diff);

	if (named === undefined) {
		named = new Map();
		readDiffs.set(diff, named);

		if (readDiffs.size > KEPT_DIFFS) {
			readDiffs.delete(readDiffs.keys().next().value ?? diff);
		}
	}

	const kept = named.get(filename);

	if (kept !== undefined) {
		return kept;
	}

	const files = readDiff(diff, filename);
	named.set(filename, files);

	return files;
};

/** A diff's lines by number: the old file's, and the new file's. */
interface DiffLines {
	readonly old: ReadonlyMap<number, string>;
	readonly new: ReadonlyMap<number, string>;
}

/**
 * A diff's lines, by the number the old file and the new file give each, as its hunks count them,
 * every file's together: in a diff of several, a later file's line takes the number of an earlier
 * one's.
 */
export const diffLines = (diff: string): DiffLines => {
	const old = new Map<number, string>();
	const fresh = new Map<number, string>();

	for (const file of diffFiles(diff)) {
		for (const [number, text] of file.old) {
			old.set(number, text);
		}

		for (const [number, text] of file.new) {
			fresh.set(number, text);
		}
	}

	return { old, new: fresh };
};

/**
 * The lines a note's range on a diff is numbered against: its side, the new when it names none, in
 * the file it names, or in the whole diff when it names none. Nothing for a file the diff doesn't
 * have.
 */
export const diffSide = (
	block: DiffBlock,
	lines: LineRange,
): ReadonlyMap<number, string> | undefined => {
	const side = lines.side ?? "new";

	if (lines.file === undefined) {
		return diffLines(block.diff)[side];
	}

	return diffFiles(block.diff, block.filename).find((file) => file.path === lines.file)?.[side];
};

/**
 * The first line a note's lines are on, as the block shows it, if the block has it: a diagram's from
 * the source its lines are counted in (`linedSource`), the edited one where a person left one.
 */
export const firstLine = (
	block: CodeBlock | DiffBlock | DiagramBlock,
	lines: LineRange,
	edited?: string,
): string | undefined => {
	switch (block.type) {
		case "code":
			return codeLines(block.code)[lines.start - codeLineRange(block)[0]];
		case "diff":
			return diffSide(block, lines)?.get(lines.start);
		case "diagram":
			return codeLines(linedSource(block, edited))[lines.start - 1];
	}
};

/**
 * The region a spot on an image falls in: the smallest that holds it, when the image gives the
 * width and height its regions are measured in.
 */
export const regionAt = (block: ImageBlock, spot: Spot): Region | undefined => {
	if (block.width === undefined || block.height === undefined) {
		return undefined;
	}

	const x = spot.x * block.width;
	const y = spot.y * block.height;
	let found: Region | undefined;

	for (const region of block.regions ?? []) {
		const holds =
			x >= region.x &&
			x <= region.x + region.width &&
			y >= region.y &&
			y <= region.y + region.height;

		if (
			holds &&
			(found === undefined || region.width * region.height < found.width * found.height)
		) {
			found = region;
		}
	}

	return found;
};

/** Whether a diagram's source names a node: the id as a whole word in it. */
export const namesNode = (source: string, id: string): boolean =>
	new RegExp(
		`(?<![\\p{L}\\p{N}_])${id.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}(?![\\p{L}\\p{N}_])`,
		"u",
	).test(source);

/**
 * The edited source a diagram's anchors may also name: only a Mermaid diagram's, since a dot
 * diagram can't be edited. Undefined for dot, or where no one has edited.
 */
const editedFor = (block: DiagramBlock, edited: string | undefined): string | undefined =>
	block.syntax === "mermaid" ? edited : undefined;

/**
 * The source a note's lines on a diagram are counted in: the one the person had in front of them,
 * the edited source of a Mermaid diagram where they left one, and otherwise the version's.
 */
const linedSource = (block: DiagramBlock, edited: string | undefined): string =>
	editedFor(block, edited) ?? block.source;

/** A block's kind as a sentence names it: "markdown", "code", "a diff", "an image". */
export const kindOf = (type: string): string =>
	type === "markdown" || type === "code"
		? type
		: /^[aeiou]/.test(type)
			? `an ${type}`
			: `a ${type}`;

/** A fraction of a width or a height: from 0 to 1. */
const fraction = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= 1;

/**
 * Why a note's anchor doesn't fit the block it names, or null when it does. A note is on the whole
 * block, or on one part of it: a quote of its text, lines of code or of a diff, a region of an image
 * or a node of a diagram, or a spot on an image or a frame of video, a moment of a video, or both.
 * Each is checked against the block: the quote appears in what it shows, the lines are lines it
 * numbers, or the file of a diff they name numbers, the region or node is one it names, and the spot
 * lies on it. A diagram's lines are lines of its source. `edited` is the source people working on a
 * Mermaid diagram have left: its lines are the ones counted (`linedSource`), and nodes it adds are
 * taken too. A dot diagram never uses it.
 */
export const anchorProblem = (block: Block, anchor: Anchor, edited?: string): string | null => {
	const { block: number, quote, lines, region, point, time } = anchor;
	const pointsElsewhere = lines !== undefined || region !== undefined || point !== undefined;

	if (
		(quote !== undefined && (pointsElsewhere || time !== undefined)) ||
		(lines !== undefined && (region !== undefined || point !== undefined || time !== undefined))
	) {
		return "A note is on a quote, lines, a region or a spot: one of them.";
	}

	// A block from a newer revision is the server's to judge.
	if (block.type === "unknown") {
		return null;
	}

	const kind = kindOf(block.type);

	if (lines !== undefined) {
		if (block.type !== "code" && block.type !== "diff" && block.type !== "diagram") {
			return `Lines are for code and diffs, and block ${number} is ${kind}.`;
		}

		if (lines.start > lines.end) {
			return `Lines run from the first to the last: ${lines.start} is after ${lines.end}.`;
		}

		if (block.type === "code" || block.type === "diagram") {
			if (lines.side !== undefined) {
				return `A side is for a diff's lines, and block ${number} is ${kind}.`;
			}

			if (lines.file !== undefined) {
				return `A file is for a diff's lines, and block ${number} is ${kind}.`;
			}

			const [first, last] =
				block.type === "code"
					? codeLineRange(block)
					: ([1, codeLines(linedSource(block, edited)).length] as const);

			if (lines.start < first || lines.end > last) {
				return `Block ${number} has lines ${first} to ${last}.`;
			}
		} else {
			const side = lines.side ?? "new";
			const numbered = diffSide(block, lines);

			if (numbered === undefined) {
				return `Block ${number} has no file "${lines.file}".`;
			}

			const where =
				lines.file === undefined ? `Block ${number}` : `${lines.file} in block ${number}`;

			for (let line = lines.start; line <= lines.end; line++) {
				if (!numbered.has(line)) {
					return `${where} has no ${side} line ${line}.`;
				}
			}
		}
	}

	if (region !== undefined) {
		if (block.type === "image") {
			if (!(block.regions ?? []).some((named) => named.id === region)) {
				return `Block ${number} has no region "${region}".`;
			}
		} else if (block.type === "diagram") {
			const left = editedFor(block, edited);

			if (!namesNode(block.source, region) && !(left !== undefined && namesNode(left, region))) {
				return `Block ${number} has no node "${region}".`;
			}
		} else {
			return `A region is for an image or a diagram, and block ${number} is ${kind}.`;
		}
	}

	if (point !== undefined) {
		if (block.type !== "image" && block.type !== "video") {
			return `A spot is on an image or a video, and block ${number} is ${kind}.`;
		}

		if (!fraction(point.x) || !fraction(point.y)) {
			return "A spot is a fraction of the width and of the height, each from 0 to 1.";
		}

		// A spot that names its region names the smallest that holds it, as the agent acts on that
		// region's id. Only an image that gives the width and height its regions are measured in can
		// place a spot in one.
		if (
			block.type === "image" &&
			region !== undefined &&
			block.width !== undefined &&
			block.height !== undefined
		) {
			const holding = regionAt(block, point);

			if (holding === undefined) {
				return `The spot isn't in region "${region}" of block ${number}.`;
			}

			if (holding.id !== region) {
				return `The spot is in region "${holding.id}" of block ${number}, the smallest that holds it, not "${region}".`;
			}
		}
	}

	if (time !== undefined) {
		if (block.type !== "video") {
			return `A time is for a video, and block ${number} is ${kind}.`;
		}

		if (!Number.isFinite(time) || time < 0) {
			return "A time is seconds into the video, from 0.";
		}
	}

	if (quote !== undefined && !quotes(block, quote)) {
		return `The quote isn't in block ${number}.`;
	}

	return null;
};

/**
 * Words shown outside a block, as the blocks a quote of them is matched against: as markdown, and as they
 * are written, as a title is. Made once for what holds them (a prompt, an entry), so many notes on the
 * same words read them once (`shownForms`).
 */
const heldBlocks = new WeakMap<Notable["prompt"] | Entry, Map<string, ReadonlyArray<Block>>>();

/**
 * Whether a quote appears in `words`, which `holder` holds: a field of what an ask shows, or a
 * message.
 */
const quotesWords = (holder: Notable["prompt"] | Entry, words: string, quote: string): boolean => {
	const held = heldBlocks.get(holder) ?? new Map<string, ReadonlyArray<Block>>();
	heldBlocks.set(holder, held);

	const blocks = held.get(words) ?? [
		{ type: "markdown", text: words },
		{ type: "code", code: words },
	];

	held.set(words, blocks);

	return blocks.some((block) => quotes(block, quote));
};

/**
 * Why a note on what the agent said in a thread doesn't fit it, or null when it does: the turn is one
 * of the agent's with a message, and the quote appears in it.
 */
export const turnProblem = (thread: ReadonlyArray<Entry>, anchor: TurnAnchor): string | null => {
	const said = saidAt(thread, anchor.turn);
	const entry = thread[anchor.turn - 1];

	if (said === undefined || entry === undefined) {
		return `Turn ${anchor.turn} of this thread is no message of the agent's.`;
	}

	return anchor.quote === undefined || quotesWords(entry, said, anchor.quote)
		? null
		: "The quote isn't in that message.";
};

/** What the agent said at a turn of a thread, counting from 1, if it said anything there. */
export const saidAt = (thread: ReadonlyArray<Entry>, turn: number): string | undefined => {
	const entry = thread[turn - 1];

	return entry?.author === "agent" && hasWords(entry.message) ? entry.message : undefined;
};

/**
 * A field of what an ask shows beside its blocks, which a note is on whole or by a quote of it, named
 * for the field of the prompt it is: a review's title and summary, an update's title and body, and a
 * question's context.
 */
export type HeadField = Exclude<Anchor["block"], number>;

/** Every field a note's anchor may name in place of a block's number (`HeadField`). */
const HEAD_FIELDS: Readonly<Record<HeadField, true>> = {
	title: true,
	summary: true,
	body: true,
	context: true,
};

/** Whether what a note's anchor names is a field of the ask (`HeadField`), not a block's number. */
export const isHeadField = (block: Anchor["block"]): block is HeadField =>
	Object.hasOwn(HEAD_FIELDS, block);

/**
 * What an ask shows that a note may be on, by its kind, at the version the note is on: a review's
 * title, summary and blocks, an update's title, body and blocks, and a question's context. An action
 * takes no notes. Its prompt is read as the caller reads it: the core's as it holds it, and an
 * inbox's as it decodes it.
 */
export type Notable =
	| {
			readonly kind: "review";
			readonly prompt: {
				readonly title: string;
				readonly summary?: string | undefined;
				readonly content: ReadonlyArray<Block>;
			};
	  }
	| {
			readonly kind: "update";
			readonly prompt: {
				readonly title: string;
				readonly body?: string | undefined;
				readonly content?: ReadonlyArray<Block> | undefined;
			};
	  }
	| { readonly kind: "question"; readonly prompt: { readonly context?: string | undefined } };

/** The words of each field an ask shows beside its blocks: none for a field it hasn't, or leaves out. */
type Head = { readonly [Field in HeadField]?: string | undefined };

/** The fields an ask shows beside its blocks, by its kind (`Notable`), with their words. */
const headOf = (shown: Notable): Head => {
	switch (shown.kind) {
		case "review":
			return { title: shown.prompt.title, summary: shown.prompt.summary };
		case "update":
			return { title: shown.prompt.title, body: shown.prompt.body };
		case "question":
			return { context: shown.prompt.context };
	}
};

/**
 * Why a note on a field of what an ask shows beside its blocks (`field`) doesn't fit it, or null when
 * it does: it is on the whole of it or on a quote of it, and the field is one the ask has, as its kind
 * shows it (`Notable`) and with words.
 */
export const headProblem = (shown: Notable, field: HeadField, anchor: Anchor): string | null => {
	const { quote, lines, region, point, time } = anchor;
	const words = headOf(shown)[field];

	if (words === undefined) {
		return `This ${shown.kind} has no ${field}.`;
	}

	if (lines !== undefined || region !== undefined || point !== undefined || time !== undefined) {
		return `The ${field} takes a quote or nothing.`;
	}

	return quote === undefined || quotesWords(shown.prompt, words, quote)
		? null
		: `The quote isn't in the ${field}.`;
};
