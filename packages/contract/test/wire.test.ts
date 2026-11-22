import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Node } from "typescript/ast";
import {
	isBindingElement,
	isEnumMember,
	isNoSubstitutionTemplateLiteral,
	isNumericLiteral,
	isParameterDeclaration,
	isPropertyDeclaration,
	isStringLiteral,
	isTemplateHead,
	isTemplateMiddle,
	isTemplateTail,
	isVariableDeclaration,
} from "typescript/ast/is";
import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The contract owns the wire: the event socket's subprotocols, the refusal of a path nothing serves,
 * the page a list is served in and the edge's own paths are declared once, in the contract, and every
 * other package imports them. This reads every package's source, `packages/<name>/src`, with
 * TypeScript's own parser, and finds each place one of them is written: a string that is a
 * subprotocol, or a list of them, or that starts with the ticket's prefix, as a template building one
 * does; a string that is the refusal's text; a string that is one of the edge's paths, or a path under
 * it, as a template building a URL on one does; and a declaration set to the page's size, `= 50`.
 * Comments are not read, nor a string that only mentions one, as a description of the socket does.
 */

const PACKAGES = join(import.meta.dirname, "../..");

/** Where the contract's own source is, relative to the packages. */
const CONTRACT = "contract/src/";

/** The subprotocol an inbox speaks, and the prefix its ticket is offered under. */
const EVENTS_PROTOCOL = "loopback.v1";

const TICKET_PREFIX = "loopback.ticket.";

/** What the edge and the core answer a path neither serves with. */
const NO_ROUTE = "No such route.";

/** How many asks a page of a list holds. */
const PAGE_SIZE = "50";

/**
 * The edge's own paths, in the order the contract declares them: the contract's API, the MCP server,
 * where a protected resource's metadata is, and `/llms.txt`.
 */
const EDGE_PATHS = ["/api/v1", "/mcp", "/.well-known/oauth-protected-resource", "/llms.txt"];

/** Whether a string's text is a path, or a path under it, or the path with its query. */
const writesPath = (text: string, path: string) =>
	text === path || text.startsWith(`${path}/`) || text.startsWith(`${path}?`);

/**
 * Each place outside the contract that writes what the scan looks for and is no copy of it, as the
 * file and what is found there, with why it stays.
 */
interface Sanctioned {
	readonly [hit: string]: string;
}

const SANCTIONED: Sanctioned = {
	"server/src/core/space/relay.ts = 50":
		"the most asks one relay batch to the workspace's store holds, which is no page of a list",
	'server/src/edge/generated/app.gen.ts "/api/v1"':
		"the generated server mounts the spec's operations under its server, `@server`, which the contract's own path for the API is held to (rules.test.ts)",
};

/** Every TypeScript file in a package's source, relative to the packages. */
const sources = async (): Promise<Array<string>> => {
	const found: Array<string> = [];

	for (const name of (await readdir(PACKAGES)).toSorted()) {
		const folder = join(PACKAGES, name, "src");
		// oxlint-disable-next-line no-await-in-loop -- the packages are listed one after another, so the files are in the packages' order: listed together, they would be in the order the reads finished
		const files = await readdir(folder, { recursive: true }).catch(() => []);

		found.push(
			...files
				.filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts"))
				.toSorted()
				.map((file) => relative(PACKAGES, join(folder, file))),
		);
	}

	return found;
};

/**
 * What a string's text writes of the wire, if anything: a subprotocol, the ticket's prefix, the
 * refusal, an edge's path.
 */
const writtenIn = (text: string): Array<string> => {
	const protocols = text.split(/,\s*/);

	return [
		...(protocols.includes(EVENTS_PROTOCOL) ? [`"${EVENTS_PROTOCOL}"`] : []),
		...(protocols.some((protocol) => protocol.startsWith(TICKET_PREFIX))
			? [`"${TICKET_PREFIX}"`]
			: []),
		...(text === NO_ROUTE ? [`"${NO_ROUTE}"`] : []),
		...EDGE_PATHS.flatMap((path) => (writesPath(text, path) ? [`"${path}"`] : [])),
	];
};

/** Whether a node declares something set to the page's size: a variable, a field, a default, a member. */
const setToPageSize = (node: Node) =>
	(isVariableDeclaration(node) ||
		isPropertyDeclaration(node) ||
		isParameterDeclaration(node) ||
		isBindingElement(node) ||
		isEnumMember(node)) &&
	node.initializer !== undefined &&
	isNumericLiteral(node.initializer) &&
	node.initializer.text === PAGE_SIZE;

/** Each place one file writes what the scan looks for, as `"<file> <what>"`, read from its syntax tree. */
const hitsIn = (api: API, file: string, source: string): Array<string> => {
	const leased = api.createSourceFile(file, source);

	try {
		const hits: Array<string> = [];

		const visit = (node: Node) => {
			if (
				isStringLiteral(node) ||
				isNoSubstitutionTemplateLiteral(node) ||
				isTemplateHead(node) ||
				isTemplateMiddle(node) ||
				isTemplateTail(node)
			) {
				hits.push(...writtenIn(node.text).map((what) => `${file} ${what}`));
			}

			if (setToPageSize(node)) {
				hits.push(`${file} = ${PAGE_SIZE}`);
			}

			node.forEachChild(visit);
		};

		visit(leased.sourceFile);

		return hits;
	} finally {
		leased.dispose();
	}
};

describe("the wire", () => {
	// TypeScript's parser, which runs in a process of its own.
	let api: API;
	let hits: Array<string>;

	beforeAll(async () => {
		api = new API({ cwd: PACKAGES });
		hits = [];

		for (const file of await sources()) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the scan finds is in the files' order: read together, it would be in the order the reads finished
			hits.push(...hitsIn(api, file, await readFile(join(PACKAGES, file), "utf8")));
		}
	});

	afterAll(() => {
		api.close();
	});

	it("is declared once, in the contract", () => {
		expect(hits.filter((hit) => hit.startsWith(CONTRACT))).toEqual([
			`contract/src/pages.ts = ${PAGE_SIZE}`,
			...EDGE_PATHS.map((path) => `contract/src/paths.ts "${path}"`),
			`contract/src/problems.ts "${NO_ROUTE}"`,
			`contract/src/versions.ts "${EVENTS_PROTOCOL}"`,
			`contract/src/versions.ts "${TICKET_PREFIX}"`,
		]);
	});

	it("is written nowhere else", () => {
		expect(hits.filter((hit) => !hit.startsWith(CONTRACT) && !(hit in SANCTIONED))).toEqual([]);
	});

	it("is written outside the contract only where each exception says, and each is still there", () => {
		expect(hits.filter((hit) => hit in SANCTIONED)).toEqual(Object.keys(SANCTIONED));
	});
});
