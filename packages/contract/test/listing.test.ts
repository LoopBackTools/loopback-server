import { describe, expect, it } from "vitest";
import { narrowListing } from "../src/listing.ts";

/**
 * The tools list a diagram's `syntax` as Mermaid alone, so a new session offers one, while the
 * model, and every validator built from it, still takes dot.
 */

const both = { type: "string", enum: ["mermaid", "dot"] };
const mermaid = { type: "string", const: "mermaid" };

/** A `syntax` as a schema lists it. */
interface Syntax {
	readonly type: string;
	readonly enum?: ReadonlyArray<string>;
	readonly const?: string;
}

const diagram = (syntax: Syntax) => ({
	type: "object",
	properties: {
		type: { type: "string", const: "diagram" },
		syntax,
		source: { type: "string", minLength: 1 },
	},
	required: ["type", "syntax", "source"],
	additionalProperties: false,
});

const wrapped = (block: ReturnType<typeof diagram>) => ({
	type: "object",
	properties: { content: { type: "array", items: { anyOf: [{ type: "null" }, block] } } },
});

describe("narrowListing", () => {
	it("turns a diagram block's syntax into Mermaid alone", () => {
		expect(narrowListing(diagram(both))).toEqual(diagram(mermaid));
		expect(JSON.stringify(narrowListing(diagram(both)))).toBe(JSON.stringify(diagram(mermaid)));
	});

	it("narrows whatever order or spelling the converter wrote the pair and the type in", () => {
		const reordered = { enum: ["dot", "mermaid"], type: "string" };

		const block = {
			type: "object",
			properties: {
				type: { const: "diagram", type: "string" },
				syntax: reordered,
			},
		};

		const narrowed = narrowListing(block);

		expect(JSON.stringify(narrowed)).not.toContain('"dot"');
		expect(narrowed).toEqual({
			type: "object",
			properties: { type: { const: "diagram", type: "string" }, syntax: mermaid },
		});

		const spelled = {
			...block,
			properties: { type: { enum: ["diagram"], type: "string" }, syntax: reordered },
		};

		expect(JSON.stringify(narrowListing(spelled))).not.toContain('"dot"');
	});

	it("does so wherever the block is: in arrays, unions and nested properties", () => {
		expect(narrowListing(wrapped(diagram(both)))).toEqual(wrapped(diagram(mermaid)));
	});

	it("leaves a syntax that is not a diagram block's alone", () => {
		const other = {
			type: "object",
			properties: { type: { type: "string", const: "code" }, syntax: both },
		};

		expect(JSON.stringify(narrowListing(other))).toBe(JSON.stringify(other));
		expect(JSON.stringify(narrowListing({ enum: ["mermaid", "dot"] }))).toBe(
			JSON.stringify({ enum: ["mermaid", "dot"] }),
		);
	});

	it("leaves a diagram block whose syntax is not the pair alone", () => {
		const only = diagram({ type: "string", enum: ["mermaid"] });
		expect(JSON.stringify(narrowListing(only))).toBe(JSON.stringify(only));
	});

	it("leaves every other schema byte for byte", () => {
		const schema = {
			type: "object",
			properties: {
				text: { type: "string", description: "Words.", minLength: 1 },
				list: { type: "array", items: { type: "integer", minimum: 1 } },
				flag: { type: "boolean" },
				nothing: null,
			},
			required: ["text"],
			additionalProperties: false,
		};

		expect(JSON.stringify(narrowListing(schema))).toBe(JSON.stringify(schema));
		expect(narrowListing("text")).toBe("text");
		expect(narrowListing(3)).toBe(3);
		expect(narrowListing(null)).toBe(null);
	});

	it("does not change what it is given", () => {
		const given = diagram(both);
		narrowListing(given);
		expect(given).toEqual(diagram(both));
	});
});
