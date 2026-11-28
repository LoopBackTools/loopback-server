import { describe, expect, it } from "vitest";
import { narrowListing } from "../src/listing.ts";

/**
 * The tools list a diagram's `syntax` as Mermaid alone, so a new session offers one, while the
 * model, and every validator built from it, still takes dot.
 */

const both = { type: "string", enum: ["mermaid", "dot"] };
const mermaid = { type: "string", const: "mermaid" };

/** A `syntax` as a schema lists it, in any spelling a converter might write. */
interface Syntax {
	readonly type?: string;
	readonly enum?: ReadonlyArray<string>;
	readonly const?: string;
	readonly anyOf?: ReadonlyArray<Syntax>;
	readonly oneOf?: ReadonlyArray<Syntax>;
	readonly not?: Syntax;
	readonly $ref?: string;
	readonly default?: string;
	readonly description?: string;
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

	it("reads an anyOf or a oneOf of consts as the set of their consts", () => {
		const anyOf = {
			anyOf: [
				{ type: "string", const: "mermaid" },
				{ type: "string", const: "dot" },
			],
		};

		const oneOf = { type: "string", oneOf: [{ const: "dot" }, { enum: ["mermaid"] }] };

		expect(narrowListing(diagram(anyOf))).toEqual(diagram(mermaid));
		expect(narrowListing(diagram(oneOf))).toEqual(diagram(mermaid));

		const block = diagram(both);

		const typed = {
			...block,
			properties: { ...block.properties, type: { anyOf: [{ type: "string", const: "diagram" }] } },
		};

		expect(narrowListing(typed)).toEqual({
			...typed,
			properties: { ...typed.properties, syntax: mermaid },
		});

		const alone = diagram({ anyOf: [{ type: "string", const: "mermaid" }] });

		expect(JSON.stringify(narrowListing(alone))).toBe(JSON.stringify(alone));
	});

	it("narrows a diagram block's syntax in any shape it doesn't read, so no listing offers dot", () => {
		const unread: ReadonlyArray<Syntax> = [
			{ type: "string" },
			{ $ref: "#/$defs/Syntax" },
			{ type: "string", enum: ["dot"] },
			{ type: "string", enum: ["mermaid", "dot"], not: { const: "x" } },
			{ type: "string", const: "mermaid", default: "dot" },
			{ anyOf: [{ const: "mermaid" }, { type: "string" }] },
			{ type: "integer", const: "mermaid" },
		];

		for (const syntax of unread) {
			expect(narrowListing(diagram(syntax)), JSON.stringify(syntax)).toEqual(diagram(mermaid));
		}

		// A block whose type it can't read is taken as a diagram's, if it has a syntax.
		const untyped = {
			type: "object",
			properties: { type: { type: "string", pattern: "^diagram$" }, syntax: both },
		};

		expect(narrowListing(untyped)).toEqual({
			...untyped,
			properties: { ...untyped.properties, syntax: mermaid },
		});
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

	it("narrows a syntax with no type beside it, as only a diagram block has a syntax", () => {
		const typeless = { type: "object", properties: { syntax: both } };

		expect(narrowListing(typeless)).toEqual({ type: "object", properties: { syntax: mermaid } });

		const split = {
			allOf: [
				{ type: "object", properties: { type: { const: "diagram" } } },
				{ type: "object", properties: { syntax: both } },
			],
		};

		expect(narrowListing(split)).toEqual({
			allOf: [split.allOf[0], { type: "object", properties: { syntax: mermaid } }],
		});

		const patterned = {
			type: "object",
			patternProperties: { "^type$": { const: "diagram" } },
			properties: { syntax: both },
		};

		expect(narrowListing(patterned)).toEqual({
			...patterned,
			properties: { syntax: mermaid },
		});

		const conditional = {
			type: "object",
			if: { properties: { type: { const: "diagram" } } },
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's own keyword, in a schema that is never awaited
			then: { properties: { syntax: both } },
		};

		expect(narrowListing(conditional)).toEqual({
			...conditional,
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's own keyword, in a schema that is never awaited
			then: { properties: { syntax: mermaid } },
		});
	});

	it("leaves a diagram block whose syntax is Mermaid alone as it is", () => {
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
