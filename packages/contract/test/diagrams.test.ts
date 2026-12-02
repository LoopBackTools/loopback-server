import { describe, expect, it } from "vitest";
import {
	diagramEdits,
	diagramPositions,
	diagramPositionsLines,
	diagramText,
	isDiagramPositionLine,
	isDiagramSidesLine,
	lineDiff,
	withoutPositions,
} from "../src/diagrams.ts";
import { applied, changed, distance } from "./lines.ts";

/** Board 1's source, as the agent sends it (spec 5.3). */
const BOARD = `flowchart LR
  stripe["Stripe<br>Outside"]
  webhooks["webhooks<br>Worker"]
  ledger[("LEDGER<br>D1 database")]
  retries["RETRIES<br>Queue · 2s → 64s"]
  retrier["retrier<br>Worker"]
  dead_letters["DEAD_LETTERS<br>R2 bucket"]
  stripe -->|POST| webhooks
  webhooks -->|apply| ledger
  webhooks -->|on failure| retries
  retries --> retrier
  retrier -.->|retry apply| ledger
  retrier -->|after 6 attempts| dead_letters
`;

/** Board 1 as the person left it: spec 5.4's 692-byte source. */
const EDITED =
	[
		"---",
		"positions:",
		"  stripe: [0, 170]",
		"  webhooks: [250, 170]",
		"  ledger: [500, 0]",
		"  retries: [500, 170]",
		"  retrier: [750, 170]",
		"  dead_letters: [750, 350]",
		"  alert_on_call: [500, 350]",
		"---",
		"flowchart LR",
		'  stripe["Stripe<br>Outside"]',
		'  webhooks["webhooks<br>Worker"]',
		'  ledger[("LEDGER<br>D1 database")]',
		'  retries["RETRIES<br>Queue · 2s → 64s"]',
		'  retrier["retrier<br>Worker"]',
		'  dead_letters["DEAD_LETTERS<br>R2 bucket"]',
		'  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
		"  stripe -->|POST| webhooks",
		"  webhooks -->|apply| ledger",
		"  webhooks -->|on failure| retries",
		"  retries --> retrier",
		"  retrier -.->|retry apply| ledger",
		"  retrier -->|after 6 attempts| dead_letters",
		"  dead_letters --> alert_on_call",
	].join("\n") + "\n";

/** Spec 5.4's golden diff fence. */
const GOLDEN = [
	"```diff",
	"@@ line 18 @@",
	'+  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
	"@@ line 25 @@",
	"+  dead_letters --> alert_on_call",
	"```",
].join("\n");

const positioned = (positions: string, rest: string) =>
	`---\npositions:\n${positions}\n---\n${rest}`;

const flow = (...lines: ReadonlyArray<string>) =>
	`flowchart LR\n${lines.map((line) => `  ${line}\n`).join("")}`;

describe("diagramPositionsLines", () => {
	it("finds the block from its `positions:` line to the line after its last, numbered from 1", () => {
		expect(diagramPositionsLines(EDITED)).toEqual({ head: 2, stop: 10 });
	});

	it("names exactly the lines withoutPositions strips, where the front matter keeps a key", () => {
		const titled = EDITED.replace("---\npositions:", "---\ntitle: Billing\npositions:\n\n");
		const lines = titled.split("\n");
		const block = diagramPositionsLines(titled);
		expect(block).toEqual({ head: 3, stop: 13 });

		const kept = lines.filter(
			(_, index) => block === undefined || index + 1 < block.head || index + 1 >= block.stop,
		);

		expect(withoutPositions(titled)).toBe(kept.join("\n"));
	});

	it("stops the block at the first line under no key", () => {
		const keyed = EDITED.replace(
			"  dead_letters: [750, 350]\n",
			"title: x\n  dead_letters: [750, 350]\n",
		);

		expect(diagramPositionsLines(keyed)).toEqual({ head: 2, stop: 8 });
	});

	it.each([
		["a head with anything after its colon", EDITED.replace("positions:", "positions: # layout")],
		["no front matter", BOARD],
		["a front matter never closed", EDITED.replace(/\n---\nflowchart/, "\nflowchart")],
		["a `positions:` line past the front matter", `${BOARD}positions:\n  stripe: [0, 170]\n`],
	])("finds none in %s", (_, source) => {
		expect(diagramPositionsLines(source)).toBeUndefined();
	});
});

describe("isDiagramPositionLine and isDiagramSidesLine", () => {
	it.each([
		"  stripe: [0, 170]",
		"  stripe: [0, 170, 220, 80]",
		"  stripe: [-40, 170]",
		'  "billing.retrier": [750, 170]',
	])("read %j as a box's position", (line) => {
		expect(isDiagramPositionLine(line)).toBe(true);
		expect(isDiagramSidesLine(line)).toBe(false);
	});

	it("reads a line's sides as no position", () => {
		const line = '  "push->plan#0": [right, left]';
		expect(isDiagramSidesLine(line)).toBe(true);
		expect(isDiagramPositionLine(line)).toBe(false);
	});

	it.each([
		"stripe: [0, 170]",
		"  stripe:[0, 170]",
		"  stripe: [0, 170",
		"  stripe: [0, 170, 220]",
		"  stripe: 0, 170",
		'  "push->plan#0": [right, middle]',
		'  "push->plan": [right, left]',
		"  # a comment",
	])("read %j as neither", (line) => {
		expect(isDiagramPositionLine(line)).toBe(false);
		expect(isDiagramSidesLine(line)).toBe(false);
	});
});

describe("diagramPositions", () => {
	it("reads the written form, a quoted id, and positions beside the agent's own keys", () => {
		expect(diagramPositions(positioned("  stripe: [0, 170]", "flowchart LR\n"))).toEqual(
			new Map([["stripe", { x: 0, y: 170 }]]),
		);
		expect(
			diagramPositions(positioned('  "billing.retrier": [750, 170]', "flowchart LR\n")),
		).toEqual(new Map([["billing.retrier", { x: 750, y: 170 }]]));
		expect(
			diagramPositions(
				"---\ntitle: Retries\npositions:\n  a: [1, 2]\n  b: [3, 4]\ndisplayMode: compact\n---\nflowchart LR\n",
			),
		).toEqual(
			new Map([
				["a", { x: 1, y: 2 }],
				["b", { x: 3, y: 4 }],
			]),
		);
	});

	it("is empty with no front matter, and takes nothing but the written form", () => {
		expect(diagramPositions(BOARD).size).toBe(0);
		expect(diagramPositions("---\ntitle: x\n---\nflowchart LR\n").size).toBe(0);
		expect(
			diagramPositions(
				positioned(
					"  a: [1, 2, 3]\n  b: [1.5, 2]\n  c: [x, 2]\n  d: 4\n  e:\n    f: [1, 2]\n  g:[1, 2]\n  ok: [5, 6]",
					"flowchart LR\n",
				),
			),
		).toEqual(new Map([["ok", { x: 5, y: 6 }]]));
		expect(diagramPositions("flowchart LR\npositions:\n  a: [1, 2]\n").size).toBe(0);
	});
});

describe("a resized box's and a line's sides, under positions", () => {
	it("reads a resized box's position from its four numbers, x and y first", () => {
		expect(diagramPositions(positioned("  stripe: [0, 170, 220, 80]", "flowchart LR\n"))).toEqual(
			new Map([["stripe", { x: 0, y: 170 }]]),
		);
		expect(
			diagramPositions(positioned('  "billing.retrier": [750, 170, 160, 60]', "flowchart LR\n")),
		).toEqual(new Map([["billing.retrier", { x: 750, y: 170 }]]));
	});

	it("tells a resized box that moved as moved, and one only resized as neither moved nor edited", () => {
		const before = positioned("  stripe: [0, 170]", flow("stripe"));
		const moved = diagramEdits(before, positioned("  stripe: [40, 170, 220, 80]", flow("stripe")));
		expect(moved.moved).toEqual(["stripe"]);
		expect(moved.hunks).toEqual([]);

		const resized = diagramEdits(
			positioned("  stripe: [0, 170, 220, 80]", flow("stripe")),
			positioned("  stripe: [0, 170, 300, 90]", flow("stripe")),
		);

		expect(resized.moved).toEqual([]);
		expect(resized.hunks).toEqual([]);
		expect(resized.count).toBe(0);
	});

	it("takes a line's sides as no position and no edit", () => {
		const sides = positioned('  stripe: [0, 170]\n  "push->plan#0": [right, left]', flow("stripe"));
		expect(diagramPositions(sides)).toEqual(new Map([["stripe", { x: 0, y: 170 }]]));

		const turned = diagramEdits(
			sides,
			positioned('  stripe: [0, 170]\n  "push->plan#0": [left, right]', flow("stripe")),
		);

		expect(turned.hunks).toEqual([]);
		expect(turned.moved).toEqual([]);
	});
});

describe("withoutPositions", () => {
	it("drops the positions lines, and a front matter they leave empty", () => {
		expect(withoutPositions(EDITED)).toBe(EDITED.split("\n").slice(10).join("\n"));
		expect(withoutPositions(positioned("  a: [1, 2]", "flowchart LR\n"))).toBe("flowchart LR\n");
		expect(withoutPositions(BOARD)).toBe(BOARD);
	});

	it("keeps the source's own line ends", () => {
		const crlf = "flowchart LR\r\n  a\r\n";

		expect(withoutPositions(crlf)).toBe(crlf);
		expect(withoutPositions(`---\r\npositions:\r\n  a: [1, 2]\r\n---\r\n${crlf}`)).toBe(crlf);
		expect(withoutPositions("---\ntitle: x\npositions:\n  a: [1, 2]\n---\r\nflowchart LR")).toBe(
			"---\ntitle: x\n---\r\nflowchart LR",
		);
	});

	it("keeps the agent's own keys", () => {
		expect(
			withoutPositions("---\ntitle: Retries\npositions:\n  a: [1, 2]\n---\nflowchart LR\n"),
		).toBe("---\ntitle: Retries\n---\nflowchart LR\n");
	});
});

describe("lineDiff", () => {
	it("gives hunks with their 1-based start lines on each side", () => {
		expect(lineDiff("a\nb\nc\nd\ne\n", "a\nB\nc\nd\nx\ny\ne\n")).toEqual([
			{ before: 2, after: 2, removed: ["b"], added: ["B"] },
			{ before: 5, after: 5, removed: [], added: ["x", "y"] },
		]);
		expect(lineDiff("a\nb\n", "a\nb\n")).toEqual([]);
		expect(lineDiff("a\nb\nc\n", "a\nc\n")).toEqual([
			{ before: 2, after: 2, removed: ["b"], added: [] },
		]);
	});
});

describe("lineDiff, applied", () => {
	it("turns any source into the other, both sides of each hunk where they are, at the fewest lines", () => {
		let seed = 7;

		const next = (limit: number) => {
			seed = (seed * 48_271) % 2_147_483_647;

			return seed % limit;
		};

		for (let round = 0; round < 200; round += 1) {
			const make = () =>
				Array.from({ length: next(9) }, () => String.fromCharCode(97 + next(4))).join("\n");

			const before = make();
			const after = make();
			const was = before === "" ? [] : before.split("\n");
			const now = after === "" ? [] : after.split("\n");
			const hunks = lineDiff(before, after);

			expect(applied(was, now, hunks), `${before} -> ${after}`).toEqual(now);
			expect(changed(hunks), `${before} -> ${after}`).toBe(distance(was, now));
		}
	});
});

/** A sequence diagram of `lines`, one row each. */
const rows = (...lines: ReadonlyArray<string>) =>
	`sequenceDiagram\n${lines.map((line) => `  ${line}\n`).join("")}`;

describe("diagramEdits", () => {
	it("counts an added box 1 and a rename 1", () => {
		expect(diagramEdits(flow("a", "b"), flow("a", "b", "c")).count).toBe(1);
		expect(diagramEdits(flow("a", "b"), flow("a", 'b["B"]')).count).toBe(1);
	});

	it("counts a box deleted with its two arrows 3", () => {
		const result = diagramEdits(flow("a", "b", "c", "a --> b", "b --> c"), flow("a", "c"));

		expect(result.count).toBe(3);
		expect(result.hunks.map((hunk) => hunk.removed.length + hunk.added.length)).toEqual([1, 2]);
	});

	it("keeps two hunks apart, each at its line in the edited source", () => {
		const result = diagramEdits(
			flow("a", "b", "c", "d", "e", "f"),
			flow("a", "B", "c", "d", "e", "F"),
		);

		expect(result.hunks.map((hunk) => hunk.line)).toEqual([3, 7]);
		expect(result.count).toBe(2);
	});

	it("names the line that now follows a removal", () => {
		expect(diagramEdits(flow("a", "b", "c"), flow("a", "c")).hunks).toEqual([
			{ line: 3, removed: ["  b"], added: [] },
		]);
	});

	it("counts a blank line added at the end as it does one in the middle", () => {
		expect(diagramEdits(flow("a", "b"), `${flow("a", "b")}\n`)).toEqual({
			hunks: [{ line: 4, removed: [], added: [""] }],
			count: 1,
			moved: [],
		});
		expect(diagramEdits(flow("a", "b"), `flowchart LR\n  a\n\n  b\n`).count).toBe(1);
		expect(diagramText(diagramEdits(flow("a", "b"), `${flow("a", "b")}\n`))).toBe(
			"```diff\n@@ line 4 @@\n+\n```",
		);
	});

	it("names the boxes that moved where the version gave a position, not where it gave none", () => {
		const rest = "flowchart LR\n  a\n  b\n";
		const before = positioned("  a: [0, 0]\n  b: [10, 10]", rest);
		const moved = positioned("  a: [0, 0]\n  b: [20, 10]\n  c: [5, 5]", rest);
		const result = diagramEdits(before, moved);

		expect(result.moved).toEqual(["b"]);
		expect(result.hunks).toEqual([]);
		expect(result.count).toBe(0);
		expect(diagramEdits(rest, moved).moved).toEqual([]);
	});

	it("pins the minimal diff it picks where lines repeat, and so the count", () => {
		// The shared head and tail come off first: `p, x` to `x, x` is one hunk
		// replacing `p`, not two.
		expect(diagramEdits("p\nx\n", "x\nx\n")).toEqual({
			hunks: [{ line: 1, removed: ["p"], added: ["x"] }],
			count: 1,
			moved: [],
		});
		// `b, c, a, a` to `a, c, a` keeps both `a`s: `b` and `c` go from the top, and `c` comes back
		// after the first `a`. That `c` moved, one edit, and `b` went, another: 2.
		expect(diagramEdits("b\nc\na\na\n", "a\nc\na\n")).toEqual({
			hunks: [
				{ line: 1, removed: ["b", "c"], added: [] },
				{ line: 2, removed: [], added: ["c"] },
			],
			count: 2,
			moved: [],
		});
	});

	it("counts a line moved, removed in one place and added unchanged in another, 1", () => {
		// One row above the one before it: two one-line hunks, one edit.
		const one = diagramEdits(
			rows("a->>b: 1", "b->>c: 2", "c->>a: 3"),
			rows("b->>c: 2", "a->>b: 1", "c->>a: 3"),
		);

		expect(one.hunks).toHaveLength(2);
		expect(one.count).toBe(1);

		// Three rows each moved below the next: four hunks, three edits.
		const three = diagramEdits(
			rows("r1", "r2", "r3", "r4", "r5", "r6"),
			rows("r2", "r1", "r4", "r3", "r6", "r5"),
		);

		expect(three.hunks).toHaveLength(4);
		expect(three.count).toBe(3);

		// A row moved and changed on the way is a removal and an addition: two.
		expect(diagramEdits(rows("r1", "r2", "r3"), rows("r2", "r1 changed", "r3")).count).toBe(2);
		// A moved row beside a removal in the same hunk: the move one, the removal one.
		expect(diagramEdits(rows("r1", "x", "r2", "r3"), rows("r2", "r1", "r3")).count).toBe(2);
		// A moved row beside two added in its old place: the move one, each added one.
		expect(diagramEdits(rows("r1", "r2", "r3"), rows("y", "z", "r2", "r1", "r3")).count).toBe(3);
	});

	it("tells board 1 to board 1 edited as two hunks, at lines 18 and 25", () => {
		const result = diagramEdits(BOARD, EDITED);

		expect(result.hunks.map((hunk) => hunk.line)).toEqual([18, 25]);
		expect(result.count).toBe(2);
		expect(result.moved).toEqual([]);
	});
});

const many = (count: number) =>
	`flowchart LR\n${Array.from({ length: count }, (_, i) => `  n${i}\n`).join("")}`;

describe("diagramText", () => {
	it("is spec 5.4's diff fence for board 1 edited, byte for byte", () => {
		expect(diagramText(diagramEdits(BOARD, EDITED))).toBe(GOLDEN);
	});

	it("follows the fence with the boxes that moved", () => {
		const before = positioned("  a: [0, 0]\n  b: [1, 1]", "flowchart LR\n  a\n  b\n");
		const after = positioned("  a: [9, 0]\n  b: [2, 1]", "flowchart LR\n  a\n  b\n  c\n");
		const still = positioned("  a: [9, 0]\n  b: [1, 1]", "flowchart LR\n  a\n  b\n");

		expect(diagramText(diagramEdits(before, after))).toBe(
			"```diff\n@@ line 9 @@\n+  c\n```\nMoved: a, b.",
		);
		expect(diagramText(diagramEdits(before, still))).toBe("Moved: a.");
	});

	it("gives way past 40 changed lines to a count, and keeps the fence at 40", () => {
		expect(diagramText(diagramEdits("flowchart LR\n", many(41)))).toBe(
			"41 lines changed; the whole source is below.",
		);
		expect(diagramText(diagramEdits("flowchart LR\n", many(40))).startsWith("```diff\n")).toBe(
			true,
		);
	});

	it("counts removed and added lines both against the 40, and a statement once in the count", () => {
		const renamed = `flowchart LR\n${Array.from({ length: 21 }, (_, i) => `  m${i}\n`).join("")}`;
		const edits = diagramEdits(many(21), renamed);

		expect(edits.count).toBe(21);
		expect(diagramText(edits)).toBe("42 lines changed; the whole source is below.");
	});
});
