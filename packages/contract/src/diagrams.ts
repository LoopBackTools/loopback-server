import { Predicate } from "effect";
import { hunksOf } from "./hunks.ts";
import type { LineHunk } from "./hunks.ts";

/**
 * What the server and the inbox both know of a diagram's text, with no Mermaid in it: where its
 * boxes are (the front matter's `positions`), and how two sources differ.
 */

/** Where a box's top left is, in canvas pixels. */
export interface DiagramPosition {
	readonly x: number;
	readonly y: number;
}

/** A source's lines, each with its own line end, so that joined they are the source as it was. */
const piecesOf = (text: string): ReadonlyArray<string> => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** A line less its line end. */
const withoutEnd = (piece: string): string => piece.replace(/\r?\n$/, "");

/** A source's lines: its text less one trailing newline, split at each newline. */
const linesOf = (text: string): ReadonlyArray<string> => piecesOf(text).map(withoutEnd);

/** A front matter's lines, and where it ends: the line index of its closing fence. */
const frontMatterEnd = (lines: ReadonlyArray<string>): number | undefined => {
	if (lines[0]?.trimEnd() !== "---") {
		return undefined;
	}

	const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");

	return end === -1 ? undefined : end;
};

/**
 * One position line, as §4.6 writes it: `  id: [x, y]`, or `  id: [x, y, w, h]` for a box the
 * person resized, the id quoted when it isn't `[A-Za-z0-9_-]+`, and a space after its colon,
 * without which YAML reads no key. Its position is `x` and `y` either way: a size is no move.
 */
const POSITION =
	/^ {2}(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"): [ \t]*\[[ \t]*(-?\d+)[ \t]*,[ \t]*(-?\d+)(?:[ \t]*,[ \t]*\d+[ \t]*,[ \t]*\d+)?[ \t]*\][ \t]*$/;

/**
 * One line's sides, as the inbox writes them: `  "push->plan#0": [right, left]`, the line's two ends'
 * ids and its index among their lines, then the side of each box it leaves and reaches.
 */
const SIDES =
	/^ {2}"[^\s"\\]+->[^\s"\\]+#\d+": \[(?:top|right|bottom|left), (?:top|right|bottom|left)\][ \t]*$/;

/**
 * Whether a line is a box's position, in a form the inbox writes (`  stripe: [0, 170]`, or
 * `  stripe: [0, 170, 220, 80]` for a box the person resized): what `diagramPositions` reads.
 */
export const isDiagramPositionLine = (line: string): boolean => POSITION.test(line);

/** Whether a line is a line's sides, in the form the inbox writes (`  "push->plan#0": [right, left]`). */
export const isDiagramSidesLine = (line: string): boolean => SIDES.test(line);

/** Whether a line sits under a key: indented. */
const indented = (line: string): boolean => /^[ \t]+\S/.test(line) || line.trim() === "";

/**
 * The front matter's `positions` block: the index of its `positions:` line, and of the line after
 * its last, or undefined.
 */
const positionsBlock = (
	lines: ReadonlyArray<string>,
): { readonly start: number; readonly stop: number } | undefined => {
	const end = frontMatterEnd(lines);

	if (end === undefined) {
		return undefined;
	}

	const start = lines.findIndex(
		(line, index) => index > 0 && index < end && /^positions:[ \t]*$/.test(line),
	);

	if (start === -1) {
		return undefined;
	}

	let stop = start + 1;

	while (stop < end && indented(lines[stop] ?? "")) {
		stop += 1;
	}

	return { start, stop };
};

/** An id as a position line quotes it: its JSON string, or the id as written. */
const idOf = (bare: string | undefined, quoted: string | undefined): string | undefined => {
	if (bare !== undefined) {
		return bare;
	}

	try {
		const parsed: unknown = JSON.parse(`"${quoted ?? ""}"`);

		return Predicate.isString(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

/** Where a source's `positions` block is, its lines numbered from 1, as an editor numbers them. */
export interface DiagramPositionsLines {
	/** The block's `positions:` line. */
	readonly head: number;
	/** The line after its last: the front matter's closing fence, or its next key. */
	readonly stop: number;
}

/**
 * Where the front matter's `positions` block is: the lines `withoutPositions` takes out of what an
 * agent reads, from `head` up to `stop`, and only those. The block is the front matter's own
 * `positions:` line, with nothing after its colon but blanks, and every line under it that is
 * indented or blank. Whatever a block holds, positions, sides or words, goes with it, so an inbox
 * that hides any of it from the person reads where it is here, and from nowhere else.
 */
export const diagramPositionsLines = (source: string): DiagramPositionsLines | undefined => {
	const block = positionsBlock(linesOf(source));

	return block === undefined ? undefined : { head: block.start + 1, stop: block.stop + 1 };
};

/**
 * Where each box is, as the front matter's `positions` say, read in exactly the forms the inbox
 * writes (`  stripe: [0, 170]`, or `  stripe: [0, 170, 220, 80]` for a resized box). Anything else
 * under `positions`, a line's sides (`  "push->plan#0": [right, left]`) among them, is not a position.
 */
export const diagramPositions = (source: string): ReadonlyMap<string, DiagramPosition> => {
	const lines = linesOf(source);
	const block = positionsBlock(lines);
	const found = new Map<string, DiagramPosition>();

	if (block === undefined) {
		return found;
	}

	for (const line of lines.slice(block.start + 1, block.stop)) {
		const match = POSITION.exec(line);
		const id = idOf(match?.[1], match?.[2]);

		if (match !== null && id !== undefined) {
			found.set(id, { x: Number(match[3]), y: Number(match[4]) });
		}
	}

	return found;
};

/** A source's lines without its positions, and the line each had as given. */
interface Stripped {
	/** The lines kept, each with its own line end. */
	readonly pieces: ReadonlyArray<string>;
	/** The 1-based line each kept line has in the source as given. */
	readonly shown: ReadonlyArray<number>;
	/** How many lines the source as given has. */
	readonly total: number;
}

/**
 * A source's lines less its positions, each with the 1-based line it has in the source as given. A
 * front matter the positions leave empty goes with them.
 */
const strip = (source: string): Stripped => {
	const pieces = piecesOf(source);
	const all = pieces.map(withoutEnd);
	const block = positionsBlock(all);
	const end = frontMatterEnd(all);
	const dropped = new Set<number>();

	if (block !== undefined && end !== undefined) {
		for (let index = block.start; index < block.stop; index += 1) {
			dropped.add(index);
		}

		const left = all.slice(1, end).filter((_, at) => !dropped.has(at + 1));

		if (left.every((line) => line.trim() === "")) {
			for (let index = 0; index <= end; index += 1) {
				dropped.add(index);
			}
		}
	}

	const kept = pieces.flatMap((piece, index) =>
		dropped.has(index) ? [] : [{ piece, shown: index + 1 }],
	);

	return {
		pieces: kept.map((one) => one.piece),
		shown: kept.map((one) => one.shown),
		total: pieces.length,
	};
};

/**
 * The source less its `positions` lines, and less a front matter they leave empty. Each line kept
 * keeps its own line end, so a source with no positions comes back as it was.
 * Line ends are kept in the source and ignored in the count (`diagramEdits`), so sources that differ
 * only in them give different output here, and no edit there.
 */
export const withoutPositions = (source: string): string => strip(source).pieces.join("");

export type { LineHunk } from "./hunks.ts";

/**
 * The lines two sources differ in, as hunks (Myers' diff), each with its first line on either side,
 * 1-based; where a side has none removed or added, the line that follows the gap. Past 1,000
 * changed lines, what lies between the lines both share first and last is one hunk, so the diff
 * holds the same few megabytes at most whatever the sources' size (`MOST_TRACED`, `hunks.ts`).
 */
export const lineDiff = (before: string, after: string): ReadonlyArray<LineHunk> =>
	hunksOf(linesOf(before), linesOf(after));

/** A run of lines changed in an edited diagram: its first line in the edited source as shown. */
export interface DiagramHunk {
	readonly line: number;
	readonly removed: ReadonlyArray<string>;
	readonly added: ReadonlyArray<string>;
}

/** How an edited diagram differs from the one it was: the changed statements, and the boxes moved. */
export interface DiagramEdits {
	readonly hunks: ReadonlyArray<DiagramHunk>;
	/**
	 * One for each changed statement. A line removed in one place and added unchanged in another is
	 * moved, and counts one; past those, a hunk counts the larger of its removed and added lines.
	 */
	readonly count: number;
	/** The ids whose position changed where the version gave one, in the edited source's order. */
	readonly moved: ReadonlyArray<string>;
}

/** How many times each line is among `lines`. */
const tally = (lines: ReadonlyArray<string>): Map<string, number> => {
	const counts = new Map<string, number>();

	for (const line of lines) {
		counts.set(line, (counts.get(line) ?? 0) + 1);
	}

	return counts;
};

/**
 * How many edits the hunks make (`DiagramEdits.count`). Each line removed in one hunk is paired with
 * a line of the same text added in any hunk, first with first, and each pair is one edit, a move.
 * The lines left count as before, a hunk the larger of its removed and added. A pair inside one hunk
 * changes nothing: that hunk's larger side is one less, and the pair one more.
 */
const countOf = (hunks: ReadonlyArray<DiagramHunk>): number => {
	const added = tally(hunks.flatMap((hunk) => hunk.added));

	const pairs = new Map(
		[...tally(hunks.flatMap((hunk) => hunk.removed))].map(([line, removed]) => [
			line,
			Math.min(removed, added.get(line) ?? 0),
		]),
	);

	// Each hunk's lines of one side less the paired ones, taken first in hunk order.
	const left = (side: "removed" | "added"): ReadonlyArray<number> => {
		const free = new Map(pairs);

		return hunks.map(
			(hunk) =>
				hunk[side].filter((line) => {
					const paired = free.get(line) ?? 0;

					if (paired === 0) {
						return true;
					}

					free.set(line, paired - 1);

					return false;
				}).length,
		);
	};

	const removedLeft = left("removed");
	const addedLeft = left("added");
	const moves = [...pairs.values()].reduce((sum, paired) => sum + paired, 0);

	return hunks.reduce(
		(sum, _, index) => sum + Math.max(removedLeft[index] ?? 0, addedLeft[index] ?? 0),
		moves,
	);
};

/**
 * The edits that make `before` into `after`, each source taken without its positions, line by line
 * as `lineDiff` takes them. A hunk's `line` is its first line in `after` as shown, positions
 * included; for a hunk that only removes, the line that now follows the removal.
 * Line ends are kept in the source and ignored in the count: sources that differ only in them, or
 * in whether the last line ends, have no hunks. Past 1,000 changed lines `count` is an upper bound,
 * the changed region's larger side (`lineDiff`).
 */
export const diagramEdits = (before: string, after: string): DiagramEdits => {
	const was = strip(before);
	const now = strip(after);

	const hunks = hunksOf(was.pieces.map(withoutEnd), now.pieces.map(withoutEnd)).map(
		(hunk): DiagramHunk => ({
			line: now.shown[hunk.after - 1] ?? now.total + 1,
			removed: hunk.removed,
			added: hunk.added,
		}),
	);

	const placed = diagramPositions(before);

	return {
		hunks,
		count: countOf(hunks),
		moved: [...diagramPositions(after)].flatMap(([id, position]) => {
			const earlier = placed.get(id);

			return earlier !== undefined && (earlier.x !== position.x || earlier.y !== position.y)
				? [id]
				: [];
		}),
	};
};

/** The most changed lines (removed plus added) a diff fence shows. */
const MOST_SHOWN = 40;

/**
 * What the agent reads of the changes: a `diff` fence of the hunks, each headed `@@ line L @@`, or
 * past 40 changed lines a count in its place, then `Moved: a, b.` where boxes moved. The caller
 * writes its heading and the source.
 */
export const diagramText = (edits: DiagramEdits): string => {
	const changed = edits.hunks.reduce(
		(sum, hunk) => sum + hunk.removed.length + hunk.added.length,
		0,
	);

	const parts: Array<string> = [];

	if (changed > MOST_SHOWN) {
		parts.push(`${changed} lines changed; the whole source is below.`);
	} else if (edits.hunks.length > 0) {
		const body = edits.hunks.flatMap((hunk) => [
			`@@ line ${hunk.line} @@`,
			...hunk.removed.map((line) => `-${line}`),
			...hunk.added.map((line) => `+${line}`),
		]);

		// A fence longer than any run of backticks in the lines, so none of them ends it.
		const longest = Math.max(
			0,
			...body.map((line) => Math.max(0, ...[...line.matchAll(/`+/gu)].map((run) => run[0].length))),
		);

		const fence = "`".repeat(Math.max(3, longest + 1));

		parts.push([`${fence}diff`, ...body, fence].join("\n"));
	}

	if (edits.moved.length > 0) {
		parts.push(`Moved: ${edits.moved.join(", ")}.`);
	}

	return parts.join("\n");
};
