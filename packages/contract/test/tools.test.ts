import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { Tool } from "@modelcontextprotocol/server";
import { compile, NodeHost } from "@typespec/compiler";
import type { Diagnostic } from "@typespec/compiler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

	return tools;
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

	it("answer every call in text, and publish no output schema", () => {
		expect(listed.length).toBeGreaterThan(0);
		const published = listed.filter((tool) => tool.outputSchema !== undefined);
		expect(published.map((tool) => tool.name)).toEqual([]);
	});
});
