import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { Tool } from "@modelcontextprotocol/server";
import { compile, NodeHost } from "@typespec/compiler";
import type { Diagnostic } from "@typespec/compiler";
import { Predicate } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { narrowListing } from "../src/listing.ts";

/**
 * Agents' tools are generated from the contract's `Agent` operations by `typespec-http-mcp`, which
 * every edge compiles. An agent's client keeps the tool list it fetched when its session started, in
 * the cached prefix of its prompt, so the list changes only on purpose: `tools.r4.json` is the
 * listing as reviewed, and the edge serves exactly it to every caller
 * (`packages/server/test/edge/caching.test.ts`). Changing a tool means changing that file, in the
 * same commit, where review sees it.
 */

const root = join(import.meta.dirname, "..");

/** The options an edge compiles the contract's tools with, as `packages/server/tspconfig.yaml` has them. */
const OPTIONS = {
	"typespec-http-mcp": { "seal-object-schemas": true, "tool-tags": ["Agent"] },
	"@typespec/openapi3": { "openapi-versions": ["3.1.0"] },
};

interface Snapshot {
	readonly tools: ReadonlyArray<Tool>;
}

const { tools: snapshot }: Snapshot = JSON.parse(
	readFileSync(join(root, "test/tools.r4.json"), "utf8"),
);

/** Generated inside the package, so the generated module resolves the package's dependencies. */
let output: string;
let diagnostics: ReadonlyArray<Diagnostic>;
let listed: ReadonlyArray<Tool>;

/** What the generated `registerTools` is handed beside the server and its handlers. */
interface ToolDeps {
	readonly permits: () => boolean;
	readonly context: () => object;
	readonly noContext: () => { readonly content: Array<never>; readonly isError: boolean };
}

/** The generated `registerTools`, as it registers the tools on a server. */
type RegisterTools = (server: McpServer, handlersFor: () => object, deps: ToolDeps) => void;

/** A tool as the edge lists it: its input schema narrowed. */
const listedAsTheEdgeDoes = (tool: Tool): Tool => {
	// SAFETY: narrowing a tool's input schema changes values in it, never its shape.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowListing hands back what it was given, as unknown
	const inputSchema = narrowListing(tool.inputSchema) as Tool["inputSchema"];

	return { ...tool, inputSchema };
};

/** The tools a server lists once the generated `registerTools` has registered them. */
const listTools = async (registerTools: RegisterTools): Promise<Array<Tool>> => {
	const handler = createMcpHandler(() => {
		const server = new McpServer({ name: "loopback", version: "0.0.0" });
		registerTools(server, () => ({}), {
			permits: () => true,
			context: () => ({}),
			noContext: () => ({ content: [], isError: true }),
		});

		return server;
	});

	const client = new Client({ name: "tools-test", version: "1.0.0" });
	await client.connect(
		new StreamableHTTPClientTransport(new URL("http://tools.test/mcp"), {
			fetch: (url, init) => handler.fetch(new Request(url, init)),
		}),
	);
	const { tools } = await client.listTools();
	await client.close();

	// As the edge lists them (`standInFor`): each diagram block's syntax narrowed to Mermaid.
	return tools.map(listedAsTheEdgeDoes);
};

/** What the spec says a diagram block is (§5.2). */
const DIAGRAM_DOC =
	"A Mermaid diagram, as its source, which the inbox draws. A note on a node names its id. In a review\nthe person can edit it, and their edits come back as its new source.";

interface ListedBlock {
	readonly description?: string;
	readonly properties: { readonly syntax?: unknown };
}

/** Every diagram block in a listed input schema, wherever it sits. */
// oxlint-disable-next-line anti-slop/no-object-parameters, quality/no-object-parameters -- conflict: the walk takes any node of a JSON Schema, an object or an array, as Object.values hands it on, and no declared type takes every one
const diagramBlocksOf = (node: object | undefined): Array<ListedBlock> => {
	if (node === undefined) {
		return [];
	}

	const here: Array<ListedBlock> = [];

	if (
		"properties" in node &&
		Predicate.isObject(node.properties) &&
		JSON.stringify(node.properties["type"]) === '{"type":"string","const":"diagram"}'
	) {
		// SAFETY: a schema whose `type` property is the diagram's const is a diagram block.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the check above, which `in` can't carry into the type
		const block = node as ListedBlock;
		here.push(block);
	}

	return [
		...here,
		...Object.values(node).flatMap((child) =>
			Predicate.isObjectOrArray(child) ? diagramBlocksOf(child) : [],
		),
	];
};

beforeAll(async () => {
	output = mkdtempSync(join(root, "test", ".tools-"));

	const program = await compile(NodeHost, join(root, "spec/main.tsp"), {
		outputDir: output,
		emit: ["typespec-http-mcp"],
		options: {
			...OPTIONS,
			"typespec-http-mcp": { ...OPTIONS["typespec-http-mcp"], "emitter-output-dir": output },
		},
	});

	diagnostics = program.diagnostics;
	// A contract that selects no tool gets no tools file at all.
	const file = join(output, "mcp.gen.ts");

	if (!existsSync(file)) {
		listed = [];

		return;
	}

	const generated: { readonly registerTools: RegisterTools } = await import(file);

	listed = await listTools(generated.registerTools);
}, 120_000);

afterAll(() => {
	rmSync(output, { recursive: true, force: true });
});

/** The hints one tool states: `destructiveHint` only where it isn't read-only. */
interface StatedHints {
	readonly destructiveHint?: boolean;
	readonly openWorldHint: boolean;
}

/**
 * What each tool states in `x-mcp-annotations` of what its method can't tell
 * (`docs/agent-tools.md`, "Annotations"): whether it may destroy anything, which only a tool that
 * isn't read-only says, and whether it reaches beyond the person's own Loopback. Every tool states
 * both explicitly, so none falls back to MCP's defaults, destructive and open-world alike.
 */
const STATED_HINTS = new Map<string, StatedHints>([
	["ask_question", { destructiveHint: false, openWorldHint: false }],
	["request_review", { destructiveHint: false, openWorldHint: false }],
	["request_action", { destructiveHint: false, openWorldHint: false }],
	["send_update", { destructiveHint: false, openWorldHint: false }],
	["update_ask", { destructiveHint: false, openWorldHint: false }],
	["close_ask", { destructiveHint: true, openWorldHint: false }],
	["search_asks", { openWorldHint: false }],
	["read_ask", { openWorldHint: false }],
	["open_inbox", { openWorldHint: false }],
	["create_upload", { destructiveHint: false, openWorldHint: false }],
	["submit_feedback", { destructiveHint: false, openWorldHint: true }],
	["review_plan", { destructiveHint: false, openWorldHint: false }],
	["ask_permission", { destructiveHint: false, openWorldHint: false }],
	["permission_denied", { destructiveHint: false, openWorldHint: false }],
	["terminal_answered", { destructiveHint: true, openWorldHint: false }],
	["session_project", { destructiveHint: false, openWorldHint: false }],
]);

describe("the agent's tools, generated from the contract", () => {
	it("compile without a word from the compiler or the emitter", () => {
		expect(diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`)).toEqual(
			[],
		);
	});

	it("are the reviewed listing, tools.r4.json, word for word, but for the hiding the edge adds", () => {
		const unhidden = snapshot.map(({ _meta: _hidden, ...tool }) => tool);
		expect(listed).toEqual(unhidden);
	});

	it("state, for every tool, the hints its method can't tell, as reviewed", () => {
		expect(listed.map((tool) => tool.name).toSorted()).toEqual([...STATED_HINTS.keys()].toSorted());

		for (const tool of listed) {
			const stated = STATED_HINTS.get(tool.name);

			const { readOnlyHint, destructiveHint, openWorldHint } = tool.annotations ?? {};
			expect({ tool: tool.name, openWorldHint }).toEqual({
				tool: tool.name,
				openWorldHint: stated?.openWorldHint,
			});
			// A read-only tool says nothing of destroying: MCP reads that hint only for one that writes.
			expect({ tool: tool.name, destructiveHint }).toEqual({
				tool: tool.name,
				destructiveHint: readOnlyHint === true ? undefined : stated?.destructiveHint,
			});
		}
	});

	it("describe each diagram block as the spec says, and list its syntax as Mermaid alone", () => {
		const blocks = ["request_review", "send_update", "update_ask"].flatMap((name) =>
			diagramBlocksOf(listed.find((tool) => tool.name === name)?.inputSchema),
		);

		expect(blocks).toHaveLength(3);

		for (const block of blocks) {
			expect(block.description).toBe(DIAGRAM_DOC);
			expect(block.properties.syntax).toEqual({ type: "string", const: "mermaid" });
		}
	});

	it("give `project` no description in the four tools that take it", () => {
		for (const name of ["ask_question", "request_review", "request_action", "send_update"]) {
			const tool = listed.find((each) => each.name === name);
			expect(tool?.inputSchema.properties?.project, name).toEqual({ type: "string", minLength: 1 });
		}
	});

	it("answer every call in text, and publish no output schema, but submit_feedback, whose receipt is JSON", () => {
		expect(listed.length).toBeGreaterThan(0);
		const published = listed.filter((tool) => tool.outputSchema !== undefined);
		expect(published.map((tool) => tool.name)).toEqual(["submit_feedback"]);
	});
});
