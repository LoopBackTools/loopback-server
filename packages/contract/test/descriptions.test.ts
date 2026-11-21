import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `docs/agent-tools.md` is the reference for the agent's tools, and its "Descriptions" section gives
 * each tool's description word for word. This holds that list to the listing as reviewed,
 * `tools.r4.json`, so the reference can't say one thing while the tools say another.
 *
 * Each bullet is `- **\`name\`**: ` and the description, wrapped to the page. Unwrapping it: a line
 * that carries on the one before joins it with a space; a line starting `- ` starts an item of a list
 * in the description, on a line of its own; and a blank line is a paragraph break.
 */

const root = join(import.meta.dirname, "..");

const listing = (
	JSON.parse(readFileSync(join(root, "test/tools.r4.json"), "utf8")) as {
		readonly tools: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
	}
).tools;

const reference = readFileSync(join(root, "../../docs/agent-tools.md"), "utf8");

/** The "Descriptions" section's lines, up to the next heading. */
const section = (markdown: string): ReadonlyArray<string> => {
	const lines = markdown.split("\n");
	const start = lines.indexOf("### Descriptions");

	if (start < 0) {
		throw new Error('docs/agent-tools.md has no "### Descriptions" section.');
	}

	const end = lines.findIndex((line, index) => index > start && line.startsWith("#"));

	return lines.slice(start + 1, end < 0 ? undefined : end);
};

const BULLET = /^- \*\*`([a-z_]+)`\*\*: (.*)$/;

/** One paragraph of a description, unwrapped: each list item on a line of its own. */
const unwrapParagraph = (paragraph: string): string => {
	const joined: Array<string> = [];

	for (const line of paragraph.split("\n").map((each) => each.trim())) {
		const last = joined.length - 1;

		if (line.startsWith("- ") || last < 0) {
			joined.push(line);
		} else {
			joined[last] = `${joined[last]} ${line}`;
		}
	}

	return joined.join("\n");
};

/** A bullet's description, unwrapped: its first line's text, then its lines indented beneath it. */
const unwrap = (lines: ReadonlyArray<string>): string =>
	lines
		.join("\n")
		.split(/\n\s*\n/)
		.map(unwrapParagraph)
		.join("\n\n");

/** Each tool the section describes, by name, with its description unwrapped. */
const described = (markdown: string): ReadonlyMap<string, string> => {
	const bullets = new Map<string, Array<string>>();
	let current: Array<string> | undefined;

	for (const line of section(markdown)) {
		const bullet = BULLET.exec(line);

		if (bullet !== null) {
			current = [bullet[2] ?? ""];
			bullets.set(bullet[1] ?? "", current);
		} else if (current !== undefined && (line === "" || line.startsWith("  "))) {
			current.push(line);
		} else {
			current = undefined;
		}
	}

	return new Map([...bullets].map(([name, lines]) => [name, unwrap(lines).trim()]));
};

describe("the reference's descriptions", () => {
	it("describe every tool in the listing, and no other", () => {
		expect([...described(reference).keys()].toSorted()).toEqual(
			listing.map((tool) => tool.name).toSorted(),
		);
	});

	it.each(listing.map((tool) => [tool.name, tool.description ?? ""] as const))(
		"give %s's description word for word",
		(name, description) => {
			expect(described(reference).get(name)).toBe(description);
		},
	);
});
