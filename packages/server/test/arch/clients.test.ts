import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Node } from "typescript/ast";
import {
	isIdentifier,
	isNoSubstitutionTemplateLiteral,
	isPrivateIdentifier,
	isRegularExpressionLiteral,
	isStringLiteral,
	isTemplateHead,
	isTemplateMiddle,
	isTemplateTail,
} from "typescript/ast/is";
import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImportReader, within } from "../../../../tools/architecture/imports.ts";

/**
 * The server's paradigms are its own, and no agent's: a plugin is idiomatic to its harness, and the
 * server's concepts fit each harness's conceptually, without mapping one for one. So a client is
 * named in one place, its folder (`src/edge/clients`): the profile that recognises it, and the
 * adapter that reads its calls and renders its replies, where a harness reads a reply directly and
 * needs it different. Anywhere else, no code names a client or writes a harness's reply shape, and
 * the core names no client even in its comments. The code generated from the contract is the
 * contract's, which says what its `client` field takes.
 */
const CLIENTS = "src/edge/clients";

const GENERATED = "src/edge/generated";

/** The core, and the RPC it answers: the folders whose words, comments too, name no client. */
const CORE = ["src/core", "src/rpc.ts"] as const;

/** A client's name, or a key of a harness's reply. */
const CLIENT_WORD = /codex|claude[\s_-]?code|hookSpecificOutput|hookEventName|permissionDecision/i;

// The package's own files, read with TypeScript's own parser, which runs in a process of its own.
const reader = new ImportReader(join(import.meta.dirname, "../.."));
let parser: API;

beforeAll(() => {
	parser = new API({ cwd: process.cwd() });
});

afterAll(() => {
	reader.close();
	parser.close();
});

/** The text of a node that is a name or a literal, which is where code says a word. */
const wordsOf = (node: Node): string | undefined =>
	isIdentifier(node) ||
	isPrivateIdentifier(node) ||
	isStringLiteral(node) ||
	isNoSubstitutionTemplateLiteral(node) ||
	isTemplateHead(node) ||
	isTemplateMiddle(node) ||
	isTemplateTail(node) ||
	isRegularExpressionLiteral(node)
		? node.text
		: undefined;

/**
 * Each line of one file's code that names a client or a harness's reply key, as `"<file>:<line>"`,
 * read from the syntax tree TypeScript's own parser builds (`api`), so a comment is none.
 */
const namedInCode = (api: API, file: string, source: string): Array<string> => {
	const leased = api.createSourceFile(file, source);

	try {
		const tree = leased.sourceFile;
		const lines = new Set<number>();

		const visit = (node: Node) => {
			const words = wordsOf(node);

			if (words !== undefined && CLIENT_WORD.test(words)) {
				lines.add(tree.getLineAndCharacterOfPosition(node.getStart()).line + 1);
			}

			node.forEachChild(visit);
		};

		visit(tree);

		return [...lines].toSorted((a, b) => a - b).map((line) => `${file}:${line}`);
	} finally {
		leased.dispose();
	}
};

/** Each line of one file, comments too, that names a client or a harness's reply key. */
const namedAnywhere = (file: string, source: string): Array<string> =>
	source.split("\n").flatMap((line, at) => (CLIENT_WORD.test(line) ? [`${file}:${at + 1}`] : []));

/** Every finding in the server's source, by both rules, each line once. */
const findings = async (): Promise<Array<string>> => {
	const found = new Set<string>();

	for (const file of await reader.modulesIn("src")) {
		if (within(file, CLIENTS) || within(file, GENERATED)) {
			continue;
		}

		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		const source = await readFile(file, "utf8");
		const core = CORE.some((part) => within(file, part));

		for (const each of core ? namedAnywhere(file, source) : namedInCode(parser, file, source)) {
			found.add(each);
		}
	}

	return [...found];
};

/** How many lines of each file a finding names. */
const countsOf = (found: ReadonlyArray<string>) => {
	const counts: Array<readonly [string, number]> = [];

	for (const each of found) {
		const file = each.slice(0, each.lastIndexOf(":"));
		const last = counts.at(-1);

		if (last?.[0] === file) {
			counts[counts.length - 1] = [file, last[1] + 1];
		} else {
			counts.push([file, 1]);
		}
	}

	return Object.fromEntries(counts);
};

/**
 * The lines that still name a client, by file, as the hook replies move into the clients' adapters:
 * each step of the move lowers its files' counts here, so the rule holds every step to what's left,
 * and the list goes once it is empty.
 */
const LEFT = {
	"src/core/agent.ts": 10,
	"src/core/domain/ask.ts": 6,
	"src/core/domain/errors.ts": 1,
	"src/core/domain/hooks.ts": 9,
	"src/core/hooks.ts": 37,
	"src/core/replies.ts": 2,
	"src/core/space/hooks.ts": 22,
	"src/core/space/moves.ts": 2,
	"src/core/space/operations.ts": 1,
	"src/core/space/settings.ts": 3,
	"src/core/space/store.ts": 6,
	"src/core/space/tables.ts": 1,
	"src/edge/agent.ts": 19,
	"src/edge/llms.ts": 3,
	"src/edge/mcp/server.ts": 20,
	"src/rpc.ts": 5,
};

describe("a client", () => {
	it("is named only in its own folder, and the core names none even in a comment", async () => {
		expect(countsOf(await findings())).toEqual(LEFT);
	});

	it("is found in a name, a string, a template and a pattern, and the core's comments, but not the edge's", () => {
		const edge = [
			'const codexDeciding = () => "";',
			'if (input.client === "claude-code") {}',
			'const said = `{"hookSpecificOutput":${decision}}`;',
			String.raw`const ua = /codex-mcp-client\/(\d+)/;`,
			"// Codex's hook reads this as no decision: a comment.",
			'const neutral = "{}";',
		].join("\n");

		expect(namedInCode(parser, "src/edge/fixture.ts", edge)).toEqual([
			"src/edge/fixture.ts:1",
			"src/edge/fixture.ts:2",
			"src/edge/fixture.ts:3",
			"src/edge/fixture.ts:4",
		]);
		expect(namedAnywhere("src/core/fixture.ts", edge)).toEqual([
			"src/core/fixture.ts:1",
			"src/core/fixture.ts:2",
			"src/core/fixture.ts:3",
			"src/core/fixture.ts:4",
			"src/core/fixture.ts:5",
		]);
	});
});
