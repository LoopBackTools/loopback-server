import { Predicate } from "effect";

/**
 * What the server and the inbox both know of a diagram's text, with no Mermaid in it: where its
 * boxes are (the front matter's `positions`), and how two sources differ.
 */

/** Where a box's top left is, in canvas pixels. */
export interface DiagramPosition {
	readonly x: number;
	readonly y: number;
}

/** A source's lines: its text less one trailing newline, split at each newline. */
const linesOf = (text: string): ReadonlyArray<string> =>
	text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);

/** A front matter's lines, and where it ends: the line index of its closing fence. */
const frontMatterEnd = (lines: ReadonlyArray<string>): number | undefined => {
	if (lines[0]?.trimEnd() !== "---") {
		return undefined;
	}

	const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");

	return end === -1 ? undefined : end;
};

/** One position line, as §4.6 writes it: `  id: [x, y]`, the id quoted when it isn't `[A-Za-z0-9_-]+`. */
const POSITION =
	/^ {2}(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"):[ \t]*\[[ \t]*(-?\d+)[ \t]*,[ \t]*(-?\d+)[ \t]*\][ \t]*$/;

/** Whether a line sits under a key: indented. */
const indented = (line: string): boolean => /^[ \t]+\S/.test(line) || line.trim() === "";

/** The front matter's `positions` block: where it starts and stops in the lines, or undefined. */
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

/**
 * Where each box is, as the front matter's `positions` say, read in exactly the form the inbox
 * writes (`  stripe: [0, 170]`). Anything else under `positions` is not a position.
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
	readonly lines: ReadonlyArray<string>;
	readonly shown: ReadonlyArray<number>;
}

/**
 * A source's lines less its positions, each with the 1-based line it has in the source as given. A
 * front matter the positions leave empty goes with them.
 */
const strip = (source: string): Stripped => {
	const all = linesOf(source);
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

	const kept = all.flatMap((line, index) =>
		dropped.has(index) ? [] : [{ line, shown: index + 1 }],
	);

	return { lines: kept.map((one) => one.line), shown: kept.map((one) => one.shown) };
};

/** The source less its `positions` lines, and less a front matter they leave empty. */
export const withoutPositions = (source: string): string => {
	const { lines } = strip(source);

	return lines.length === 0 ? "" : `${lines.join("\n")}${/\r?\n$/.test(source) ? "\n" : ""}`;
};

/** A run of lines changed: what went, and what came, with where each starts on its side (1-based). */
export interface LineHunk {
	readonly before: number;
	readonly after: number;
	readonly removed: ReadonlyArray<string>;
	readonly added: ReadonlyArray<string>;
}

/** One step of a line diff. */
type Step = "keep" | "remove" | "add";

/** Whether the furthest path on diagonal `k` at round `d` came down (an add) from diagonal `k + 1`. */
const cameDown = (v: ReadonlyArray<number>, offset: number, d: number, k: number): boolean =>
	k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));

/** Myers' shortest edit script between two lists of lines, as a step for each. */
const script = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): ReadonlyArray<Step> => {
	const n = a.length;
	const m = b.length;
	const offset = n + m;
	const v: Array<number> = Array.from({ length: 2 * offset + 2 }, () => 0);
	const trace: Array<ReadonlyArray<number>> = [];

	search: for (let d = 0; d <= offset; d += 1) {
		for (let k = -d; k <= d; k += 2) {
			let x = cameDown(v, offset, d, k) ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1;
			let y = x - k;

			while (x < n && y < m && a[x] === b[y]) {
				x += 1;
				y += 1;
			}

			v[offset + k] = x;

			if (x >= n && y >= m) {
				trace.push([...v]);
				break search;
			}
		}

		trace.push([...v]);
	}

	const steps: Array<Step> = [];
	let x = n;
	let y = m;

	for (let d = trace.length - 1; d > 0; d -= 1) {
		const earlier = trace[d - 1] ?? [];
		const k = x - y;
		const down = cameDown(earlier, offset, d, k);
		const previousK = down ? k + 1 : k - 1;
		const previousX = earlier[offset + previousK] ?? 0;
		const previousY = previousX - previousK;

		while (x > previousX && y > previousY) {
			steps.push("keep");
			x -= 1;
			y -= 1;
		}

		steps.push(down ? "add" : "remove");
		x = previousX;
		y = previousY;
	}

	while (x > 0 && y > 0) {
		steps.push("keep");
		x -= 1;
		y -= 1;
	}

	return steps.toReversed();
};

/**
 * The lines two sources differ in, as hunks (Myers' diff), each with its first line on either side,
 * 1-based; where a side has none removed or added, the line that follows the gap.
 */
export const lineDiff = (before: string, after: string): ReadonlyArray<LineHunk> => {
	const a = linesOf(before);
	const b = linesOf(after);
	const hunks: Array<LineHunk> = [];
	let x = 0;
	let y = 0;
	let open: { from: number; to: number; removed: Array<string>; added: Array<string> } | undefined;

	const close = () => {
		if (open !== undefined) {
			hunks.push({
				before: open.from + 1,
				after: open.to + 1,
				removed: open.removed,
				added: open.added,
			});
			open = undefined;
		}
	};

	for (const step of script(a, b)) {
		if (step === "keep") {
			close();
			x += 1;
			y += 1;
			continue;
		}

		open ??= { from: x, to: y, removed: [], added: [] };

		if (step === "remove") {
			open.removed.push(a[x] ?? "");
			x += 1;
		} else {
			open.added.push(b[y] ?? "");
			y += 1;
		}
	}

	close();

	return hunks;
};

/** A run of lines changed in an edited diagram: its first line in the edited source as shown. */
export interface DiagramHunk {
	readonly line: number;
	readonly removed: ReadonlyArray<string>;
	readonly added: ReadonlyArray<string>;
}

/** How an edited diagram differs from the one it was: the changed statements, and the boxes moved. */
export interface DiagramEdits {
	readonly hunks: ReadonlyArray<DiagramHunk>;
	/** One for each changed statement: a hunk counts the larger of its removed and added lines. */
	readonly count: number;
	/** The ids whose position changed where the version gave one, in the edited source's order. */
	readonly moved: ReadonlyArray<string>;
}

/**
 * The edits that make `before` into `after`, each source taken without its positions. A hunk's
 * `line` is its first line in `after` as shown, positions included; for a hunk that only removes,
 * the line that now follows the removal.
 */
export const diagramEdits = (before: string, after: string): DiagramEdits => {
	const was = strip(before);
	const now = strip(after);
	const shownLines = linesOf(after).length;

	const hunks = lineDiff(was.lines.join("\n"), now.lines.join("\n")).map((hunk): DiagramHunk => ({
		line: now.shown[hunk.after - 1] ?? shownLines + 1,
		removed: hunk.removed,
		added: hunk.added,
	}));

	const placed = diagramPositions(before);

	return {
		hunks,
		count: hunks.reduce((sum, hunk) => sum + Math.max(hunk.removed.length, hunk.added.length), 0),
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

		parts.push(["```diff", ...body, "```"].join("\n"));
	}

	if (edits.moved.length > 0) {
		parts.push(`Moved: ${edits.moved.join(", ")}.`);
	}

	return parts.join("\n");
};
