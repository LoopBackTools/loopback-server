import type {
	Anchor,
	Block,
	CodeBlock,
	DiffBlock,
	ImageBlock,
	LineRange,
	Region,
	Spot,
} from "./generated/schemas.gen.ts";

// What a note is on, checked against the block it names, in the version the note is on. The server
// refuses a note that doesn't fit with this, and an inbox can check before it sends one. Blocks are
// taken as a reader decodes them, so a block from a newer revision (an `unknown` one) is let through
// rather than refused: only the server, which holds the exact shapes, has the last word.

/**
 * Text held aside while markup is stripped around it, and put back after: code, and escapes. Each is
 * held as its number between two private-use characters, which no markup matches.
 */
const HELD = /\uE000(\d+)\uE001/g;

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** HTML's character references, as a page shows them. */
const decodeEntities = (text: string): string =>
	text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
		if (name.startsWith("#")) {
			const code =
				name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
			return Number.isInteger(code) && code > 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});

/** Runs of whitespace as one space, the ends trimmed, in one normal form. */
const collapse = (text: string): string => text.normalize("NFC").replace(/\s+/g, " ").trim();

/** Emphasis, strong and strikethrough, with their delimiters dropped, nested ones included. */
const unemphasise = (text: string): string => {
	let before: string;
	let after = text;
	do {
		before = after;
		after = after
			.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
			.replace(/(?<![\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu, "$1")
			.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
			.replace(/\*(?=\S)([\s\S]*?\S)\*/g, "$1")
			.replace(/(?<![\p{L}\p{N}_])_(?=\S)([\s\S]*?\S)_(?![\p{L}\p{N}_])/gu, "$1");
	} while (after !== before);
	return after;
};

/**
 * Markdown as a reader sees it once it is rendered, for matching what they select against it: links
 * and images as their text, code without its backticks, no emphasis, heading, quote or list marks,
 * escapes and entities as what they show, and whitespace collapsed.
 */
export const plainText = (markdown: string): string => {
	const held: string[] = [];
	const hold = (text: string) => `\uE000${held.push(text) - 1}\uE001`;
	let text = markdown
		.replace(/\r\n?/g, "\n")
		// Fenced code shows as it is written, and inline code too: nothing in either is markup.
		.replace(
			/^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:\n {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm,
			(_, _fence, code: string) => hold(code),
		)
		.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code: string) =>
			hold(/^ [\s\S]* $/.test(code) && code.trim() !== "" ? code.slice(1, -1) : code),
		)
		// A backslash before punctuation shows the punctuation alone.
		.replace(/\\([!-/:-@[-`{-~])/g, (_, escaped: string) => hold(escaped))
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<((?:https?|mailto):[^>\s]+)>/gi, (_, url: string) => hold(url))
		// Tags that break a line show as a space between what they part; any other shows nothing.
		.replace(/<\/?(?:br|p|div|li|ul|ol|tr|td|th|table|h[1-6]|hr|blockquote|pre)\b[^>]*>/gi, " ")
		.replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/gi, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
		.replace(/^ {0,3}\[[^\]]+\]:\s*\S.*$/gm, "")
		.replace(/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "")
		.replace(/^ {0,3}(?:=+|-+)[ \t]*$/gm, "")
		.replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/gm, "")
		.replace(/^(?:[ \t]*>[ \t]?)+/gm, "")
		.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
		.replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/gm, "")
		.replace(/^[ \t]*\|(.*?)\|?[ \t]*$/gm, (_, cells: string) => cells.replaceAll("|", " "));
	text = decodeEntities(unemphasise(text));
	// Held text can hold what looked like a held mark, so it is put back last, in one pass.
	return collapse(text.replace(HELD, (_, index: string) => held[Number(index)] ?? ""));
};

/** Text without the marks that differ most between one renderer and another, for a looser match. */
const loose = (text: string): string => collapse(text.replace(/[*_~`|\\]/g, ""));

/** Whether a quote appears in any of these texts, as shown. */
const quotes = (texts: readonly string[], quote: string): boolean => {
	const exact = collapse(quote);
	if (exact === "") return false;
	const near = loose(quote);
	return texts.some((text) => collapse(text).includes(exact) || loose(text).includes(near));
};

/** The text a block shows, in each form a quote of it may be matched against. */
const shownText = (block: Block): string[] => {
	switch (block.type) {
		case "markdown":
			return [plainText(block.text)];
		case "code":
			return [block.code];
		case "diff":
			return [block.diff, block.diff.replace(/^[ +-]/gm, "")];
		case "image":
		case "video":
			return block.caption === undefined ? [] : [plainText(block.caption)];
		case "diagram":
			return [...(block.caption === undefined ? [] : [plainText(block.caption)]), block.source];
		default:
			return [];
	}
};

/** The lines of code, the closing newline starting none. */
const codeLines = (code: string): string[] => code.replace(/\r?\n$/, "").split(/\r?\n/);

/** The lines a code block numbers: from its startLine, or from 1. */
export const codeLineRange = (block: CodeBlock): readonly [first: number, last: number] => {
	const first = block.startLine ?? 1;
	return [first, first + codeLines(block.code).length - 1];
};

/** A diff's lines, by the number the old file and the new file give each, as its hunks count them. */
export const diffLines = (
	diff: string,
): { readonly old: ReadonlyMap<number, string>; readonly new: ReadonlyMap<number, string> } => {
	const old = new Map<number, string>();
	const fresh = new Map<number, string>();
	let oldAt = 0;
	let newAt = 0;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of diff.split(/\r?\n/)) {
		const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunk !== null) {
			oldAt = Number(hunk[1]);
			oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
			newAt = Number(hunk[3]);
			newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
			continue;
		}
		if (oldLeft <= 0 && newLeft <= 0) continue;
		const mark = line[0];
		const text = line.slice(1);
		if (mark === "-" && oldLeft > 0) {
			old.set(oldAt++, text);
			oldLeft--;
		} else if (mark === "+" && newLeft > 0) {
			fresh.set(newAt++, text);
			newLeft--;
		} else if ((mark === " " || line === "") && oldLeft > 0 && newLeft > 0) {
			old.set(oldAt++, text);
			fresh.set(newAt++, text);
			oldLeft--;
			newLeft--;
		}
	}
	return { old, new: fresh };
};

/** The first line a note's lines are on, as the block shows it, if the block has it. */
export const firstLine = (block: CodeBlock | DiffBlock, lines: LineRange): string | undefined =>
	block.type === "code"
		? codeLines(block.code)[lines.start - codeLineRange(block)[0]]
		: diffLines(block.diff)[lines.side ?? "new"].get(lines.start);

/**
 * The region a spot on an image falls in: the smallest that holds it, when the image gives the
 * width and height its regions are measured in.
 */
export const regionAt = (block: ImageBlock, spot: Spot): Region | undefined => {
	if (block.width === undefined || block.height === undefined) return undefined;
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
const namesNode = (source: string, id: string): boolean =>
	new RegExp(
		`(?<![\\p{L}\\p{N}_])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`,
		"u",
	).test(source);

/** A block's kind as a sentence names it: "markdown", "code", "a diff", "an image". */
const kindOf = (type: string): string =>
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
 * numbers, the region or node is one it names, and the spot lies on it.
 */
export const anchorProblem = (block: Block, anchor: Anchor): string | null => {
	const { block: number, quote, lines, region, point, time } = anchor;
	const pointsElsewhere = lines !== undefined || region !== undefined || point !== undefined;
	if (
		(quote !== undefined && (pointsElsewhere || time !== undefined)) ||
		(lines !== undefined && (region !== undefined || point !== undefined || time !== undefined))
	) {
		return "A note is on a quote, lines, a region or a spot: one of them.";
	}
	// A block from a newer revision is the server's to judge.
	if (block.type === "unknown") return null;
	const kind = kindOf(block.type);
	if (lines !== undefined) {
		if (block.type !== "code" && block.type !== "diff") {
			return `Lines are for code and diffs, and block ${number} is ${kind}.`;
		}
		if (lines.start > lines.end) {
			return `Lines run from the first to the last: ${lines.start} is after ${lines.end}.`;
		}
		if (block.type === "code") {
			if (lines.side !== undefined)
				return `A side is for a diff's lines, and block ${number} is code.`;
			const [first, last] = codeLineRange(block);
			if (lines.start < first || lines.end > last) {
				return `Block ${number} has lines ${first} to ${last}.`;
			}
		} else {
			const side = lines.side ?? "new";
			const numbered = diffLines(block.diff)[side];
			for (let line = lines.start; line <= lines.end; line++) {
				if (!numbered.has(line)) return `Block ${number} has no ${side} line ${line}.`;
			}
		}
	}
	if (region !== undefined) {
		if (block.type === "image") {
			if (!(block.regions ?? []).some((named) => named.id === region)) {
				return `Block ${number} has no region "${region}".`;
			}
		} else if (block.type === "diagram") {
			if (!namesNode(block.source, region)) return `Block ${number} has no node "${region}".`;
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
	}
	if (time !== undefined) {
		if (block.type !== "video") return `A time is for a video, and block ${number} is ${kind}.`;
		if (!Number.isFinite(time) || time < 0) return "A time is seconds into the video, from 0.";
	}
	if (quote !== undefined && !quotes(shownText(block), quote)) {
		return `The quote isn't in block ${number}.`;
	}
	return null;
};
