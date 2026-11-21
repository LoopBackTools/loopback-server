import { describe, expect, it } from "vitest";
import { anchorProblem, diffFiles, firstLine, plainText } from "../src/index.ts";
import type { Block, DiffBlock } from "../src/index.ts";

/**
 * What a note is on: a passage, lines, a region or a spot of one block of a review, as the person
 * points at it. A quote is selected from the block as the inbox renders it, so it holds no markup,
 * and is matched against the block's text with its markup stripped. See docs/agent-tools.md, "Notes".
 */

const markdown = (text: string): Block => ({ type: "markdown", text });

describe("plainText", () => {
	it("drops the markup a reader never sees, and collapses whitespace", () => {
		expect(plainText("a **flat** price of $20")).toBe("a flat price of $20");
		expect(
			plainText(
				"## Billing\n\nSee [the pricing page](https://example.com/p) for `PLANS`.\n\n- one\n- two",
			),
		).toBe("Billing See the pricing page for PLANS. one two");
		expect(plainText("snake_case stays, *emphasis* goes, ~~struck~~ too")).toBe(
			"snake_case stays, emphasis goes, struck too",
		);
		expect(plainText("> quoted\n\n![a chart](https://example.com/c.png)")).toBe("quoted a chart");
	});

	it("keeps what only looks like markup: a lone star, an escaped one, an entity", () => {
		expect(plainText(String.raw`2 * 3 = 6, a \*literal\* star & 4 &lt; 5`)).toBe(
			"2 * 3 = 6, a *literal* star & 4 < 5",
		);
	});
});

describe("plainText, pairing marks as CommonMark does", () => {
	it("never pairs emphasis across a blank line", () => {
		expect(plainText("a *b\n\nc* d and **e** f")).toBe("a *b c* d and e f");
	});

	it("pairs code spans by their runs of backticks, and shows an unpaired run as it is", () => {
		expect(plainText("`` a ` b `` and `**not bold**`, then ` lone")).toBe(
			"a ` b and **not bold**, then ` lone",
		);
	});

	it("drops nested emphasis, and keeps bold and linked words as they read", () => {
		expect(plainText("***both*** and **_nested_** and *a **b** c*")).toBe(
			"both and nested and a b c",
		);
		expect(plainText("Read [the **pricing** page](https://example.com/p).")).toBe(
			"Read the pricing page.",
		);
	});

	it("reads each line's block marks: quotes, headings, lists, tables, breaks and fences", () => {
		const markdown = [
			"> # Title",
			"",
			"- [x] done",
			"",
			"| a | b |",
			"| --- | :-: |",
			"| 1 | 2 |",
			"",
			"***",
			"",
			"Setext",
			"---",
			"",
			"[ref]: https://example.com",
			"",
			"```ts",
			"**kept** as `written`",
			"```",
			"after",
		].join("\n");

		expect(plainText(markdown)).toBe("Title done a b 1 2 Setext **kept** as `written` after");
	});

	it("reads a line of backticks with a backtick after it as code, not a fence", () => {
		expect(plainText("```a``` then **b**")).toBe("a then b");
	});

	it("drops a closed comment, and shows one left open", () => {
		expect(plainText("<!-- hidden --> shown <!-- open")).toBe("shown <!-- open");
	});
});

describe("a backslash escape in markdown", () => {
	it.each([
		[String.raw`Return Promise\<void> from the handler`, "Return Promise<void> from the handler"],
		[String.raw`See \[the docs](https://x.y)`, "See [the docs](https://x.y)"],
		[String.raw`!\[img](x.png) shows it`, "![img](x.png) shows it"],
		[String.raw`Escape \&amp; entities, \& keep \&`, "Escape &amp; entities, & keep &"],
		[String.raw`Match \\\<T>, not \<T>`, String.raw`Match \<T>, not <T>`],
		[String.raw`Not \<!-- a comment --> here`, "Not <!-- a comment --> here"],
		[String.raw`Not \<https://x.y> a link`, "Not <https://x.y> a link"],
	])("in %j reads as the character it escapes", (written, shown) => {
		expect(plainText(written)).toBe(shown);
	});

	it("is read as it is in a code span, and escapes around one", () => {
		expect(plainText("`Array<T>` beside Array\\<T>")).toBe("Array<T> beside Array<T>");
	});
});

describe("anchorProblem", () => {
	it("takes a quote of bold or linked words, as they read", () => {
		expect(
			anchorProblem(markdown("a **flat** price of $20"), { block: 1, quote: "a flat price" }),
		).toBeNull();
		expect(
			anchorProblem(markdown("Read [the *pricing* page](https://example.com/p)\nfirst."), {
				block: 1,
				quote: "the pricing page first",
			}),
		).toBeNull();
	});

	it("refuses a quote the block doesn't hold", () => {
		expect(
			anchorProblem(markdown("a **flat** price of $20"), { block: 1, quote: "no such words" }),
		).toBe("The quote isn't in block 1.");
	});

	// Stripped of the marks the loose match drops, each of these is nothing, which every text holds.
	it.each(["*", "**", "`", "_~|", " * _ "])(
		"refuses a quote of markup alone, %j, that the block doesn't show",
		(quote) => {
			expect(
				anchorProblem(markdown("a **flat** price of `$20`, _monthly_"), { block: 1, quote }),
			).toBe("The quote isn't in block 1.");
		},
	);

	it("takes a quote of markup that the block shows as it is", () => {
		expect(
			anchorProblem({ type: "code", code: "const total = a * b;\n" }, { block: 1, quote: "*" }),
		).toBeNull();
	});

	it("takes lines a code block numbers from its startLine, and refuses lines outside it", () => {
		const code: Block = { type: "code", code: "one\ntwo\nthree", startLine: 41 };
		expect(anchorProblem(code, { block: 2, lines: { start: 41, end: 43 } })).toBeNull();
		expect(anchorProblem(code, { block: 2, lines: { start: 41, end: 44 } })).toBe(
			"Block 2 has lines 41 to 43.",
		);
		expect(anchorProblem(code, { block: 2, lines: { start: 40, end: 42 } })).toBe(
			"Block 2 has lines 41 to 43.",
		);
		expect(anchorProblem(code, { block: 2, lines: { start: 43, end: 42 } })).toBe(
			"Lines run from the first to the last: 43 is after 42.",
		);
		// Without a startLine, the first line is line 1, and a closing newline starts no line.
		const plain: Block = { type: "code", code: "one\ntwo\n" };
		expect(anchorProblem(plain, { block: 1, lines: { start: 1, end: 2 } })).toBeNull();
		expect(anchorProblem(plain, { block: 1, lines: { start: 3, end: 3 } })).toBe(
			"Block 1 has lines 1 to 2.",
		);
	});

	it("takes a diff's lines on the side the diff numbers them, the new side when none is named", () => {
		const diff: Block = {
			type: "diff",
			diff: [
				"--- a/src/plan.ts",
				"+++ b/src/plan.ts",
				"@@ -40,3 +40,3 @@",
				" export const PLANS = {",
				"-\tfree: 50,",
				"+\tfree: 100,",
				" };",
			].join("\n"),
		};

		expect(anchorProblem(diff, { block: 1, lines: { start: 41, end: 41 } })).toBeNull();
		expect(
			anchorProblem(diff, { block: 1, lines: { start: 41, end: 41, side: "old" } }),
		).toBeNull();
		expect(anchorProblem(diff, { block: 1, lines: { start: 43, end: 43 } })).toBe(
			"Block 1 has no new line 43.",
		);
		expect(anchorProblem(markdown("Prose."), { block: 1, lines: { start: 1, end: 1 } })).toBe(
			"Lines are for code and diffs, and block 1 is markdown.",
		);
	});

	/** Two files, as `git diff` prints them: each numbers its lines from its own start. */
	const twoFiles: DiffBlock = {
		type: "diff",
		diff: [
			"diff --git a/src/a.ts b/src/a.ts",
			"index 1a2b3c4..5d6e7f8 100644",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -1,2 +1,2 @@",
			" const a = 1;",
			"-const b = 2;",
			"+const b = 3;",
			"diff --git a/src/b.ts b/src/b.ts",
			"index 9a8b7c6..5d4e3f2 100644",
			"--- a/src/b.ts",
			"+++ b/src/b.ts",
			"@@ -1,2 +1,3 @@",
			" export const retry = 3;",
			"+export const backoff = 2;",
			" export const limit = 5;",
		].join("\n"),
	};

	it("takes a diff's lines in the file they name, numbered as that file numbers them", () => {
		const on = (lines: { start: number; end: number; side?: "old" | "new"; file?: string }) =>
			anchorProblem(twoFiles, { block: 1, lines });

		expect(on({ start: 2, end: 3, file: "src/b.ts" })).toBeNull();
		expect(on({ start: 2, end: 2, side: "old", file: "src/a.ts" })).toBeNull();
		expect(on({ start: 3, end: 3, file: "src/a.ts" })).toBe(
			"src/a.ts in block 1 has no new line 3.",
		);
		expect(on({ start: 1, end: 1, file: "src/c.ts" })).toBe('Block 1 has no file "src/c.ts".');
		// Named as the diff names it, without git's a/ and b/.
		expect(on({ start: 1, end: 1, file: "b/src/b.ts" })).toBe('Block 1 has no file "b/src/b.ts".');
		// Left out, the lines are the whole diff's, as they were.
		expect(on({ start: 3, end: 3 })).toBeNull();
		expect(firstLine(twoFiles, { start: 2, end: 2, file: "src/a.ts" })).toBe("const b = 3;");
		expect(firstLine(twoFiles, { start: 2, end: 2, file: "src/b.ts" })).toBe(
			"export const backoff = 2;",
		);
	});

	it("starts a file at diff --git though the hunk before says it has more lines, as an agent's trimmed diff does", () => {
		// The first hunk says three lines a side and gives two: its counts are stale, as they are once
		// an agent cuts a diff down to the lines that matter.
		const trimmed: DiffBlock = {
			type: "diff",
			diff: [
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -1,3 +1,3 @@",
				" const a = 1;",
				"-const b = 2;",
				"+const b = 3;",
				"diff --git a/src/b.ts b/src/b.ts",
				"--- a/src/b.ts",
				"+++ b/src/b.ts",
				"@@ -1,2 +1,3 @@",
				" export const retry = 3;",
				"+export const backoff = 2;",
				" export const limit = 5;",
			].join("\n"),
		};

		expect(diffFiles(trimmed.diff).map((file) => file.path)).toEqual(["src/a.ts", "src/b.ts"]);
		expect(
			anchorProblem(trimmed, { block: 1, lines: { start: 2, end: 2, file: "src/b.ts" } }),
		).toBeNull();
		expect(firstLine(trimmed, { start: 2, end: 2, file: "src/b.ts" })).toBe(
			"export const backoff = 2;",
		);
		// The first file keeps only the lines it has.
		expect(diffFiles(trimmed.diff)[0]?.old).toEqual(
			new Map([
				[1, "const a = 1;"],
				[2, "const b = 2;"],
			]),
		);
	});

	it("refuses a file on a code block's lines", () => {
		const code: Block = { type: "code", code: "const a = 1;\nconst b = 2;", filename: "src/a.ts" };
		expect(anchorProblem(code, { block: 1, lines: { start: 1, end: 1, file: "src/a.ts" } })).toBe(
			"A file is for a diff's lines, and block 1 is code.",
		);
	});

	it("names each file of a diff as git does: where it is now, or where it was once deleted", () => {
		const diff = [
			"diff --git a/old/name.ts b/new/name.ts",
			"similarity index 90%",
			"rename from old/name.ts",
			"rename to new/name.ts",
			"--- a/old/name.ts",
			"+++ b/new/name.ts",
			"@@ -1 +1 @@",
			"-export const name = 1;",
			"+export const name = 2;",
			"diff --git a/gone.ts b/gone.ts",
			"deleted file mode 100644",
			"--- a/gone.ts",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-export const gone = true;",
			"--- /dev/null",
			"+++ b/added.ts\t2026-11-18 10:00:00",
			"@@ -0,0 +1 @@",
			"+export const added = true;",
		].join("\n");

		expect(diffFiles(diff).map((file) => file.path)).toEqual([
			"new/name.ts",
			"gone.ts",
			"added.ts",
		]);
		expect(diffFiles(diff).map((file) => [...file.old.keys(), ...file.new.keys()])).toEqual([
			[1, 1],
			[1],
			[1],
		]);
		// A removed line that starts "--", and an added one that starts "++", inside a hunk are lines,
		// never a file's header.
		const dashes = ["--- a/x.md", "+++ b/x.md", "@@ -1 +1 @@", "--- a rule", "+++ kept"].join("\n");
		expect(diffFiles(dashes)).toEqual([
			{ path: "x.md", old: new Map([[1, "-- a rule"]]), new: new Map([[1, "++ kept"]]) },
		]);
		// A diff that names no file is the block's.
		expect(diffFiles("@@ -1 +1 @@\n-a\n+b", "src/one.ts").map((file) => file.path)).toEqual([
			"src/one.ts",
		]);
	});

	it("refuses a region the image doesn't name", () => {
		const image: Block = {
			type: "image",
			uploadId: "u4hx7c2m",
			width: 1200,
			height: 800,
			regions: [
				{ id: "3F:12", label: "Pricing card › CTA", x: 700, y: 550, width: 300, height: 100 },
			],
		};

		expect(anchorProblem(image, { block: 3, region: "3F:12" })).toBeNull();
		expect(anchorProblem(image, { block: 3, region: "3F:99" })).toBe(
			'Block 3 has no region "3F:99".',
		);
	});

	it("refuses a spot naming a region other than the smallest holding it, or one that doesn't hold it", () => {
		const card: Block = {
			type: "image",
			uploadId: "u4hx7c2m",
			width: 1000,
			height: 1000,
			regions: [
				{ id: "card", label: "Pricing card", x: 0, y: 0, width: 600, height: 600 },
				{ id: "cta", label: "Pricing card › CTA", x: 100, y: 100, width: 200, height: 200 },
			],
		};

		const inCta = { x: 0.15, y: 0.15 };
		expect(anchorProblem(card, { block: 1, point: inCta, region: "cta" })).toBeNull();
		expect(anchorProblem(card, { block: 1, point: inCta, region: "card" })).toBe(
			'The spot is in region "cta" of block 1, the smallest that holds it, not "card".',
		);
		expect(anchorProblem(card, { block: 1, point: { x: 0.5, y: 0.5 }, region: "cta" })).toBe(
			'The spot is in region "card" of block 1, the smallest that holds it, not "cta".',
		);
		expect(anchorProblem(card, { block: 1, point: { x: 0.9, y: 0.9 }, region: "cta" })).toBe(
			'The spot isn\'t in region "cta" of block 1.',
		);
		// Without the width and height its regions are measured in, a spot can't be placed in one.
		const { width: _, height: __, ...unmeasured } = card;
		expect(
			anchorProblem(unmeasured, { block: 1, point: { x: 0.9, y: 0.9 }, region: "cta" }),
		).toBeNull();
	});

	it("refuses a spot outside the image", () => {
		const image: Block = { type: "image", uploadId: "u4hx7c2m" };
		expect(anchorProblem(image, { block: 1, point: { x: 0.32, y: 0.6 } })).toBeNull();

		for (const point of [
			{ x: 1.2, y: 0.5 },
			{ x: 0.5, y: -0.1 },
		]) {
			expect(anchorProblem(image, { block: 1, point })).toBe(
				"A spot is a fraction of the width and of the height, each from 0 to 1.",
			);
		}
	});

	it("takes a node a diagram's source names, and a moment and spot of a video", () => {
		const diagram: Block = {
			type: "diagram",
			syntax: "mermaid",
			source: "flowchart LR\n  App --> Stripe[Stripe checkout]",
		};

		expect(anchorProblem(diagram, { block: 3, region: "Stripe" })).toBeNull();
		expect(anchorProblem(diagram, { block: 3, region: "Strip" })).toBe(
			'Block 3 has no node "Strip".',
		);
		const video: Block = { type: "video", uploadId: "v5nq2ezt" };
		expect(anchorProblem(video, { block: 4, time: 42, point: { x: 0.5, y: 0.5 } })).toBeNull();
		expect(anchorProblem(video, { block: 4, time: -1 })).toBe(
			"A time is seconds into the video, from 0.",
		);
		expect(anchorProblem(diagram, { block: 3, time: 4 })).toBe(
			"A time is for a video, and block 3 is a diagram.",
		);
	});

	it("refuses an anchor that points two ways at once", () => {
		expect(
			anchorProblem(
				{ type: "code", code: "const LIMIT = 1_000_000" },
				{ block: 1, quote: "LIMIT", lines: { start: 1, end: 1 } },
			),
		).toBe("A note is on a quote, lines, a region or a spot: one of them.");
	});
});

/**
 * A block may be as large as an ask: 256 KiB. Reading one is linear in its length, whatever an agent
 * puts in it, so a note on a pathological block costs what one on prose does. Prose of 64 KiB takes
 * about a millisecond, and each block here 15 to 85 ms, or up to 400 ms on a machine loaded past its
 * cores. A second (`LINEAR_MS`) leaves room for that machine and still fails a pass that is
 * quadratic, which took 3.3 s over 125 KiB of unclosed emphasis, so about 14 s over 256 KiB.
 */
describe("reading a block as large as an ask", () => {
	const LARGEST = 256 * 1024;
	const LINEAR_MS = 1000;
	const filled = (pattern: string) => pattern.repeat(Math.floor(LARGEST / pattern.length));

	const timed = (work: () => unknown) => {
		const start = performance.now();
		work();

		return performance.now() - start;
	};

	it.each([
		"**a ",
		"*a ",
		"__a ",
		"_a ",
		"~~a ",
		"`a ``",
		"[a](",
		"![a](",
		"[a\n",
		"<!--a",
		"<br a",
		"<http:a",
		"&aaaa",
		"| ",
		"```a\n",
		"~~~\n",
		"- ",
		"* ",
		"1. ",
		"> ",
		" >",
		"|-",
		"|---",
		" \n",
		"#",
		"&#1",
	])(
		"takes under a second for %j over and over",
		(pattern) => {
			const text = filled(pattern);
			expect(timed(() => plainText(text))).toBeLessThan(LINEAR_MS);
		},
		120_000,
	);

	// One line of a run of one character, as the passes that read a line at a time see it, and that
	// same run before the one character that would make it markup.
	it.each([
		["a line of spaces", filled(" ")],
		["a line of tabs", filled("\t")],
		["spaces, then a dash", `${" ".repeat(LARGEST - 1)}-`],
		["spaces, then a pipe", `${" ".repeat(LARGEST - 1)}|`],
		["spaces, then a quote mark", `${" ".repeat(LARGEST - 1)}>`],
		["a run of tildes", filled("~")],
		["a run of backticks", filled("`")],
		["a run of tildes, then a letter", `${"~".repeat(LARGEST - 1)}a`],
		["a run of backticks, then a letter", `${"`".repeat(LARGEST - 1)}a`],
		["a run of dashes, then a letter", `${"-".repeat(LARGEST - 1)}a`],
		["a run of equals signs, then a letter", `${"=".repeat(LARGEST - 1)}a`],
		["dashes and spaces, then a letter", `${"- ".repeat(LARGEST / 2 - 1)}a`],
		["a tag left open, then slashes", `<a ${"/".repeat(LARGEST - 3)}`],
		["a reference's start, then spaces", `[a]:${" ".repeat(LARGEST - 4)}`],
	])(
		"takes under a second for %s",
		(_, text) => {
			expect(timed(() => plainText(text))).toBeLessThan(LINEAR_MS);
		},
		120_000,
	);

	it("finds a diagram's node in its source under a second", () => {
		const diagram: Block = { type: "diagram", syntax: "mermaid", source: filled("a") };

		const elapsed = timed(() =>
			expect(anchorProblem(diagram, { block: 1, region: `${"a".repeat(99)}b` })).toBe(
				`Block 1 has no node "${"a".repeat(99)}b".`,
			),
		);

		expect(elapsed).toBeLessThan(LINEAR_MS);
	}, 120_000);

	it("checks a quote against it under a second", () => {
		const block = markdown(`${filled("**a ")}the end`);

		const elapsed = timed(() =>
			expect(anchorProblem(block, { block: 1, quote: "a the end" })).toBeNull(),
		);

		expect(elapsed).toBeLessThan(LINEAR_MS);
	}, 60_000);
});
