import { expect } from "vitest";
import type { LineHunk } from "../src/hunks.ts";

/** What the line diff's tests check hunks by: both sides of each, and how few lines they change. */

/** `before` with each hunk applied, from `removed`'s side, checking both sides as it goes. */
export const applied = (
	before: ReadonlyArray<string>,
	after: ReadonlyArray<string>,
	hunks: ReadonlyArray<LineHunk>,
): ReadonlyArray<string> => {
	const out: Array<string> = [];
	let at = 0;
	let shift = 0;

	for (const [index, hunk] of hunks.entries()) {
		// Each hunk starts past the last, with a kept line between, and at the same place on both sides.
		expect(hunk.before - 1).toBeGreaterThanOrEqual(index === 0 ? 0 : at + 1);
		expect(hunk.after - hunk.before).toBe(shift);
		expect(hunk.removed.length + hunk.added.length).toBeGreaterThan(0);
		expect(before.slice(hunk.before - 1, hunk.before - 1 + hunk.removed.length)).toEqual(
			hunk.removed,
		);
		expect(after.slice(hunk.after - 1, hunk.after - 1 + hunk.added.length)).toEqual(hunk.added);
		out.push(...before.slice(at, hunk.before - 1), ...hunk.added);
		at = hunk.before - 1 + hunk.removed.length;
		shift += hunk.added.length - hunk.removed.length;
	}

	out.push(...before.slice(at));

	return out;
};

/** The fewest lines removed plus added that make `a` into `b`, by their longest common subsequence. */
export const distance = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
	const lengths = Array.from({ length: a.length + 1 }, () =>
		Array.from({ length: b.length + 1 }, () => 0),
	);

	for (const [i, line] of a.entries()) {
		for (const [j, other] of b.entries()) {
			const row = lengths[i + 1] ?? [];

			row[j + 1] =
				line === other
					? (lengths[i]?.[j] ?? 0) + 1
					: Math.max(lengths[i]?.[j + 1] ?? 0, row[j] ?? 0);
		}
	}

	return a.length + b.length - 2 * (lengths[a.length]?.[b.length] ?? 0);
};

/** The lines hunks remove and add. */
export const changed = (hunks: ReadonlyArray<LineHunk>): number =>
	hunks.reduce((sum, hunk) => sum + hunk.removed.length + hunk.added.length, 0);
