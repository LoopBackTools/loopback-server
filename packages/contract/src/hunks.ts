/**
 * How two lists of lines differ, as runs of lines changed (Myers' diff), held to a bound however
 * long the lists are. Internal to the contract: what it exports is `lineDiff` and `diagramEdits`.
 */

/** A run of lines changed: what went, and what came, with where each starts on its side (1-based). */
export interface LineHunk {
	readonly before: number;
	readonly after: number;
	readonly removed: ReadonlyArray<string>;
	readonly added: ReadonlyArray<string>;
}

/**
 * The most changed lines (removed plus added) the diff works out line by line. Past it, the lines
 * between the shared first and last lines are one hunk: a diff that large reads as a count anyway
 * (`diagramText`), and the search holds at most about half this squared in numbers, 501,501 (2 MB),
 * however long the lists are.
 */
export const MOST_TRACED = 1000;

/** A diff's hunks, and what working them out cost. */
export interface Measured {
	readonly hunks: ReadonlyArray<LineHunk>;
	/** Each furthest point the search worked out (one a diagonal a round), and each line it matched. */
	readonly visited: number;
	/** The most numbers the search kept at once: every round's furthest points. */
	readonly held: number;
}

/** One step of a line diff. */
type Step = "keep" | "remove" | "add";

/**
 * The furthest x a round reached on diagonal `k`. A round `d` keeps only the diagonals it works
 * out, those of its own parity (-d, -d + 2, ..., d), so `k`'s is at `(k + d) / 2`. Before the first
 * round, every diagonal is at 0.
 */
const reached = (row: Int32Array | undefined, d: number, k: number): number =>
	row?.[(k + d) / 2] ?? 0;

/** Whether the furthest path on diagonal `k` at round `d` came down (an add) from diagonal `k + 1`. */
const cameDown = (previous: Int32Array | undefined, d: number, k: number): boolean =>
	k === -d || (k !== d && reached(previous, d - 1, k - 1) < reached(previous, d - 1, k + 1));

/** The steps back from (n, m) to (0, 0) through each round's furthest points, in order. */
const backtrack = (rows: ReadonlyArray<Int32Array>, n: number, m: number): ReadonlyArray<Step> => {
	const steps: Array<Step> = [];
	let x = n;
	let y = m;

	for (let d = rows.length - 1; d > 0; d -= 1) {
		const previous = rows[d - 1];
		const k = x - y;
		const down = cameDown(previous, d, k);
		const previousK = down ? k + 1 : k - 1;
		const previousX = reached(previous, d - 1, previousK);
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

/** The hunks a script of steps makes, from line `from` (0-based) on both sides. */
const hunksAlong = (
	a: ReadonlyArray<string>,
	b: ReadonlyArray<string>,
	from: number,
	steps: ReadonlyArray<Step>,
): ReadonlyArray<LineHunk> => {
	const hunks: Array<LineHunk> = [];
	let x = from;
	let y = from;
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

	for (const step of steps) {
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

/**
 * The hunks that make `a` into `b`, and what the search cost. The lines both share first and last
 * are taken off; Myers' search then works out the fewest changed lines between, keeping each
 * round's furthest points (about half the rounds squared in all), up to `most` changed lines. Past
 * them, or where one side has no lines left, what is between is one hunk.
 */
export const measuredHunks = (
	a: ReadonlyArray<string>,
	b: ReadonlyArray<string>,
	most: number = MOST_TRACED,
): Measured => {
	let start = 0;

	while (start < a.length && start < b.length && a[start] === b[start]) {
		start += 1;
	}

	let shared = 0;

	while (
		shared < a.length - start &&
		shared < b.length - start &&
		a[a.length - 1 - shared] === b[b.length - 1 - shared]
	) {
		shared += 1;
	}

	const n = a.length - start - shared;
	const m = b.length - start - shared;

	const whole = (): ReadonlyArray<LineHunk> =>
		n + m === 0
			? []
			: [
					{
						before: start + 1,
						after: start + 1,
						removed: a.slice(start, start + n),
						added: b.slice(start, start + m),
					},
				];

	if (n === 0 || m === 0) {
		return { hunks: whole(), visited: 0, held: 0 };
	}

	const rows: Array<Int32Array> = [];
	let visited = 0;
	let held = 0;

	for (let d = 0; d <= Math.min(most, n + m); d += 1) {
		const previous = rows.at(-1);
		const row = new Int32Array(d + 1);
		held += row.length;
		rows.push(row);

		for (let k = -d; k <= d; k += 2) {
			let x = cameDown(previous, d, k)
				? reached(previous, d - 1, k + 1)
				: reached(previous, d - 1, k - 1) + 1;

			let y = x - k;
			visited += 1;

			while (x < n && y < m && a[start + x] === b[start + y]) {
				x += 1;
				y += 1;
				visited += 1;
			}

			row[(k + d) / 2] = x;

			if (x >= n && y >= m) {
				return { hunks: hunksAlong(a, b, start, backtrack(rows, n, m)), visited, held };
			}
		}
	}

	return { hunks: whole(), visited, held };
};

/** The hunks that make `a` into `b` (`measuredHunks`). */
export const hunksOf = (
	a: ReadonlyArray<string>,
	b: ReadonlyArray<string>,
): ReadonlyArray<LineHunk> => measuredHunks(a, b).hunks;
