import { describe, expect, it } from "vitest";
import { measuredHunks, MOST_TRACED } from "../src/hunks.ts";
import { bytesOf, MAX_ASK_BYTES } from "../src/sizes.ts";
import { applied, changed, distance } from "./lines.ts";

/**
 * The line diff under `lineDiff` and `diagramEdits`: the fewest changed lines, up to a bound, and
 * past it one hunk, so what it holds never grows with the sources.
 */

const HEAD = "flowchart LR";
const TAIL = "  classDef done fill:#e8f5e9";

/** A box's line, 60 bytes as JSON with its newline. */
const box = (side: string, n: number) =>
	`  ${side}${String(n).padStart(5, "0")}["${"x".repeat(44)}"]`;

/** A source of `bytes` or just under, as JSON: its head, boxes named by `side`, and its tail. */
const source = (side: string, bytes: number): ReadonlyArray<string> => {
	const each = bytesOf(`${box(side, 0)}\n`) - bytesOf("");
	const room = bytes - bytesOf(`${HEAD}\n${TAIL}\n`);

	return [HEAD, ...Array.from({ length: Math.floor(room / each) }, (_, n) => box(side, n)), TAIL];
};

const text = (lines: ReadonlyArray<string>) => `${lines.join("\n")}\n`;

describe("measuredHunks", () => {
	it("works out the fewest changed lines up to the most it traces, and one hunk past them", () => {
		const before = ["h", "p", "k", "q", "t"];
		const after = ["h", "r", "k", "s", "t"];

		expect(measuredHunks(before, after, 4).hunks).toEqual([
			{ before: 2, after: 2, removed: ["p"], added: ["r"] },
			{ before: 4, after: 4, removed: ["q"], added: ["s"] },
		]);
		expect(measuredHunks(before, after, 3).hunks).toEqual([
			{ before: 2, after: 2, removed: ["p", "k", "q"], added: ["r", "k", "s"] },
		]);
	});

	it("turns any list into the other, at the fewest changed lines or past the most as one hunk", () => {
		let seed = 11;

		const next = (limit: number) => {
			seed = (seed * 48_271) % 2_147_483_647;

			return seed % limit;
		};

		for (let round = 0; round < 400; round += 1) {
			const make = () => Array.from({ length: next(9) }, () => String.fromCharCode(97 + next(4)));
			const before = make();
			const after = make();
			const most = next(6);
			const { hunks } = measuredHunks(before, after, most);
			const fewest = distance(before, after);
			const named = `${before.join("")} -> ${after.join("")}, most ${most}`;

			const outcome =
				fewest <= most ? `the fewest, ${changed(hunks)} lines` : `${hunks.length} hunk`;

			expect(applied(before, after, hunks), named).toEqual(after);
			expect(outcome, named).toBe(fewest <= most ? `the fewest, ${fewest} lines` : "1 hunk");
		}
	});

	describe("at the reply's 256 KiB", () => {
		it("holds the same bounded search for a rewrite of every line, whatever its size", () => {
			const before = source("a", MAX_ASK_BYTES);
			const after = source("b", MAX_ASK_BYTES);

			expect(bytesOf(text(after))).toBeLessThanOrEqual(MAX_ASK_BYTES);
			expect(bytesOf(text(after))).toBeGreaterThan(MAX_ASK_BYTES - 60);

			const whole = measuredHunks(before, after);

			// Past the most it traces, the lines between the shared head and tail are one hunk.
			expect(whole.hunks).toEqual([
				{ before: 2, after: 2, removed: before.slice(1, -1), added: after.slice(1, -1) },
			]);
			// 1,001 rounds, each keeping one number a diagonal it worked out: (1,001 x 1,002) / 2.
			expect(MOST_TRACED).toBe(1000);
			expect(whole.held).toBeLessThanOrEqual(501_501);
			expect(whole.visited).toBeLessThanOrEqual(501_501);

			const quarter = measuredHunks(source("a", MAX_ASK_BYTES / 4), source("b", MAX_ASK_BYTES / 4));

			expect(quarter.held).toBe(whole.held);
		});

		it("searches only what lies between the lines both share first and last", () => {
			const before = source("a", MAX_ASK_BYTES);
			const after = before.with(2000, box("b", 2000));
			const { hunks, visited, held } = measuredHunks(before, after);

			expect(hunks).toEqual([
				{ before: 2001, after: 2001, removed: [before[2000]], added: [after[2000]] },
			]);
			expect(visited).toBeLessThanOrEqual(5);
			expect(held).toBeLessThanOrEqual(6);
		});
	});
});
