import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { Tool } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { SPEC_VOCABULARIES } from "../../src/contract/generated/vocabularies.gen.ts";
import { REVISION } from "../../src/contract/schema.ts";
import { readRevision, writeRevision } from "../../src/contract/versions.ts";
import { FOR_HEADER, LABEL_HEADER } from "../../src/contract/wire.ts";
import { MAX_ADDRESSEES, MAX_READ_PAGE, NAME_PATTERN, READ_PAGE } from "../../src/domain/limits.ts";
import { NEXT } from "../../src/edge/next.ts";

/**
 * Messages' contract states the spec's limits where a schema can say them, and the domain holds
 * every one. The domain imports the contract, never the reverse, so the two are held to each other
 * here, through the document the contract compiles to, as are the live socket's headers, which the
 * edge and the client read from the contract's wire (wire.ts). And the agent's five operations are its
 * tools, which answer in text, so none publishes an output schema. Its revisions are held in
 * revisions.test.ts.
 */

const root = join(import.meta.dirname, "../..");

/** A schema in the contract's document, as far as these tests read one. */
interface JsonSchema {
	readonly $ref?: string;
	readonly pattern?: string;
	readonly maxLength?: number;
	readonly maxItems?: number;
	readonly items?: JsonSchema;
	readonly properties?: { readonly [property: string]: JsonSchema };
}

/** An operation's parameter in the contract's document, as far as these tests read one. */
interface Parameter {
	readonly name: string;
	readonly in: string;
}

/** The contract's document, as far as these tests read it. */
interface Document {
	readonly components: { readonly schemas: { readonly [name: string]: JsonSchema } };
	readonly paths: {
		readonly [path: string]: {
			readonly get?: { readonly parameters?: ReadonlyArray<Parameter> };
		};
	};
}

/**
 * An agent's client keeps the tool list it fetched when its session started, in the cached prefix of
 * its prompt, so the list changes only on purpose, as Loopback's does
 * (packages/contract/test/tools.test.ts): `tools.r1.json` is the five tools' listing as reviewed, and
 * the edge serves exactly it (test/edge/mcp.test.ts). Changing a tool means changing that file, in the
 * same commit, where review sees it.
 */
const snapshot: { readonly tools: ReadonlyArray<Tool> } = JSON.parse(
	readFileSync(join(root, "test/tools.r1.json"), "utf8"),
);

/** The contract's latest revision, the last it declares. */
const LATEST = SPEC_VOCABULARIES.Revisions.at(-1);

/** The contract's latest document, as `pnpm generate` writes it. */
const contract = (): Document => {
	if (LATEST === undefined) {
		throw new Error("The contract declares no revision.");
	}

	const document: Document = JSON.parse(
		readFileSync(join(root, `openapi/openapi.${LATEST}.json`), "utf8"),
	);

	return document;
};

/** The schema the contract's latest document declares as `name`. */
const schema = (name: string): JsonSchema => {
	const found = contract().components.schemas[name];

	if (found === undefined) {
		throw new Error(`The contract declares no ${name}.`);
	}

	return found;
};

/** A schema, or the component it refers to, as a list's items name the scalar they are. */
const resolved = (found: JsonSchema | undefined): JsonSchema | undefined => {
	const name = found?.$ref?.replace("#/components/schemas/", "");

	return name === undefined ? found : schema(name);
};

/** What the generated `registerTools` is handed beside the server and its handlers. */
interface ToolDeps {
	readonly permits: () => boolean;
	readonly context: () => object;
	readonly noContext: () => { readonly content: Array<never>; readonly isError: boolean };
}

/** The generated `registerTools`, as it registers the tools on a server. */
type RegisterTools = (server: McpServer, handlersFor: () => object, deps: ToolDeps) => void;

/**
 * The tools an MCP server lists once the edge's generated `registerTools` has registered them, read
 * through the SDK's own client, as an agent's client reads them.
 */
const generatedTools = async (): Promise<ReadonlyArray<Tool>> => {
	// Named at run time, so the module is read as it was generated, without its handlers' types.
	const module = join(root, "src/edge/generated/mcp.gen.ts");
	const { registerTools }: { readonly registerTools: RegisterTools } = await import(module);

	const handler = createMcpHandler(() => {
		const server = new McpServer({ name: "loopback-messages", version: "0.0.0" });
		registerTools(server, () => ({}), {
			permits: () => true,
			context: () => ({}),
			noContext: () => ({ content: [], isError: true }),
		});

		return server;
	});

	const client = new Client({ name: "contract-test", version: "1.0.0" });
	await client.connect(
		new StreamableHTTPClientTransport(new URL("http://messages.test/mcp"), {
			fetch: (url, init) => handler.fetch(new Request(url, init)),
		}),
	);
	const { tools } = await client.listTools();
	await client.close();

	return tools;
};

describe("Messages' contract", () => {
	it("states the spec's limits as limits.ts does", () => {
		expect(schema("PostInput").properties).toHaveProperty("text");
		// Bytes are checked by the domain, not a count of characters.
		expect(schema("PostInput").properties?.text?.maxLength).toBeUndefined();
		expect(schema("PostInput").properties?.to?.maxItems).toBe(MAX_ADDRESSEES);
		expect(resolved(schema("PostInput").properties?.to?.items)?.pattern).toBe(NAME_PATTERN.source);
		expect(schema("ClaimInput").properties?.board?.pattern).toBe(NAME_PATTERN.source);
		expect(schema("ClaimInput").properties?.name?.pattern).toBe(NAME_PATTERN.source);
		expect(schema("ReadInput").properties?.limit).toMatchObject({
			minimum: 1,
			maximum: MAX_READ_PAGE,
			default: READ_PAGE,
		});
	});

	it("names a board's live socket's headers as wire.ts does", () => {
		const live = contract().paths["/boards/{board}/live"]?.get?.parameters ?? [];

		expect(live.filter((parameter) => parameter.in === "header").map(({ name }) => name)).toEqual([
			LABEL_HEADER,
			FOR_HEADER,
		]);
	});

	it("gives each code it declares the move an agent makes on it, and no code it doesn't", () => {
		const declared = SPEC_VOCABULARIES.ProblemCode;

		expect(Object.keys(NEXT).toSorted()).toEqual([...declared].toSorted());

		for (const code of declared) {
			expect(NEXT[code].trim(), code).not.toBe("");
		}
	});

	it("lists its tools as reviewed, tools.r1.json, word for word", async () => {
		expect(await generatedTools()).toEqual(snapshot.tools);
	}, 60_000);

	it("declares no output schema for any tool", async () => {
		const tools = await generatedTools();

		// A listing that held no tool would pass any rule over its tools.
		expect(tools.map(({ name }) => name).toSorted()).toEqual([
			"claim",
			"post_message",
			"read_messages",
			"release",
			"wait_for_messages",
		]);

		for (const tool of tools) {
			expect(tool.outputSchema, tool.name).toBeUndefined();
		}
	}, 60_000);
});

/**
 * A revision of Messages' contract in its header, `Loopback-Messages-Revision`, held to the one rule
 * every part of a deployment holds Loopback's to (packages/contract/test/versions.test.ts), case for
 * case: written as its decimal, and read as one only when it is exactly that, so no form of it that
 * no code writes is taken for a revision, this one or a newer.
 */
describe("a revision of Messages' contract in its header", () => {
	it("is written as its decimal, and read back as itself", () => {
		for (const revision of [0, 1, REVISION, REVISION + 1, 10, 123]) {
			expect(writeRevision(revision)).toBe(`${revision}`);
			expect(readRevision(writeRevision(revision))).toBe(revision);
		}
	});

	it("is no revision written any way but that, nor missing", () => {
		const newer = REVISION + 1;

		for (const written of [
			`0${REVISION}`,
			`${REVISION}.0`,
			`0x${REVISION.toString(16)}`,
			`${REVISION}e0`,
			`+${REVISION}`,
			`0${newer}`,
			`${newer}.0`,
			`0x${newer.toString(16)}`,
			`${newer}e0`,
			`+${newer}`,
			` ${REVISION}`,
			`${REVISION} `,
			`${REVISION}\n`,
			"-0",
			// A revision is a whole number from 0 up: no sign names one.
			"-4",
			`-${REVISION}`,
			`-${newer}`,
			"",
			"four",
			"Infinity",
			"NaN",
			// Past the integers a number holds exactly, so it reads back as another.
			"9007199254740993",
		]) {
			expect(readRevision(written), JSON.stringify(written)).toBeUndefined();
		}

		expect(readRevision(null)).toBeUndefined();
		expect(readRevision(undefined)).toBeUndefined();
	});
});
