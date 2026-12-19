import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { Schema } from "effect";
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
import {
	AgentRead,
	Approved,
	Ask,
	ChangesRequested,
	FollowUp,
	ReviewInput,
} from "../src/schema.ts";

/**
 * The contract owns the wire: the event socket's subprotocols, the refusal of a path nothing serves,
 * the page a list is served in and the edge's own paths are declared once, in the contract, and every
 * other package imports them; and so are Messages' paths and its live socket's headers, in its own.
 * This reads every package's source, `packages/<name>/src`, with TypeScript's own parser, and finds each place one of them is written: a string that is a
 * subprotocol, or a list of them, or that starts with the ticket's prefix, as a template building one
 * does; a string that is the refusal's text; a string that is one of the edge's paths, or a path under
 * it, as a template building a URL on one does; and a declaration set to the page's size, `= 50`.
 * Comments are not read, nor a string that only mentions one, as a description of the socket does.
 */

const PACKAGES = join(import.meta.dirname, "../..");

/**
 * Where each contract's own source is, relative to the packages: the inbox's, and Messages', which
 * has a contract of its own for its own edge. Each declares its own wire, so RFC 9728's well-known
 * prefix appears in both until the shared plumbing is extracted.
 */
const CONTRACT = "contract/src/";

const MESSAGES_CONTRACT = "messages/src/contract/";

/** Messages' own paths: its prefix, its API and its MCP server are under it. */
const MESSAGES_PATH = "/messages";

/** The headers a Messages board's live socket is opened with: its label filter, and the name it follows. */
const MESSAGES_HEADERS = ["Loopback-Messages-Label", "Loopback-Messages-For"];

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
	"connect/src/domain/limits.ts = 50":
		"three of Connect's own limits, on removed devices, removals and requests that wait, none of them a page of a list",
	'messages/src/edge/generated/app.gen.ts "/messages/v1"':
		"the generated server mounts Messages' operations under its server, `@server`, which Messages' contract declares as API_PATH",
	'messages/src/edge/generated/schemas.gen.ts "Loopback-Messages-Label"':
		"the generated validator reads the live socket's headers by the names Messages' spec gives them, which its contract declares as LABEL_HEADER (contract.test.ts holds the two to each other)",
	'messages/src/edge/generated/schemas.gen.ts "Loopback-Messages-For"':
		"the generated validator reads the live socket's headers by the names Messages' spec gives them, which its contract declares as FOR_HEADER (contract.test.ts holds the two to each other)",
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
 * refusal, an edge's path, a header of Messages' live socket.
 */
const writtenIn = (text: string): Array<string> => {
	const protocols = text.split(/,\s*/);

	return [
		...(protocols.includes(EVENTS_PROTOCOL) ? [`"${EVENTS_PROTOCOL}"`] : []),
		...(protocols.some((protocol) => protocol.startsWith(TICKET_PREFIX))
			? [`"${TICKET_PREFIX}"`]
			: []),
		...(text === NO_ROUTE ? [`"${NO_ROUTE}"`] : []),
		...(writesPath(text, MESSAGES_PATH) ? [`"${text}"`] : []),
		...(MESSAGES_HEADERS.includes(text) ? [`"${text}"`] : []),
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

	it("is declared once in Messages' contract, for Messages' edge", () => {
		expect(hits.filter((hit) => hit.startsWith(MESSAGES_CONTRACT))).toEqual([
			// The live operation's input, generated from the spec, names its headers as the spec does.
			...MESSAGES_HEADERS.map(
				(header) => `messages/src/contract/generated/requests.gen.ts "${header}"`,
			),
			'messages/src/contract/wire.ts "/messages/"',
			'messages/src/contract/wire.ts "/messages/v1"',
			`messages/src/contract/wire.ts "${NO_ROUTE}"`,
			...MESSAGES_HEADERS.map((header) => `messages/src/contract/wire.ts "${header}"`),
		]);
	});

	it("is written nowhere else", () => {
		expect(
			hits.filter(
				(hit) =>
					!hit.startsWith(CONTRACT) && !hit.startsWith(MESSAGES_CONTRACT) && !(hit in SANCTIONED),
			),
		).toEqual([]);
	});

	it("is written outside the contract only where each exception says, and each is still there", () => {
		// One file may write the same thing more than once, for the one reason.
		const written = new Set(hits.filter((hit) => hit in SANCTIONED));

		expect([...written]).toEqual(Object.keys(SANCTIONED));
	});
});

const edited = [{ block: 1, source: "flowchart LR\n  a --> b" }];

/** A verdict as a reader built before `diagrams` holds it: the fields it had, and no more. */
const before = Schema.Struct({ outcome: Schema.String, version: Schema.Number });

describe("the diagrams a verdict carries", () => {
	const verdicts = [
		["approved", Approved, { outcome: "approved", version: 1, diagrams: edited }],
		[
			"changes_requested",
			ChangesRequested,
			{ outcome: "changes_requested", version: 1, diagrams: edited },
		],
		["follow_up", FollowUp, { outcome: "follow_up", version: 1, diagrams: edited }],
	] as const;

	it.each(verdicts)("on %s round-trip", (_, schema, message) => {
		const decoded = Schema.decodeUnknownSync(schema)(message, { onExcessProperty: "error" });
		expect(decoded).toEqual(message);
		expect(Schema.encodeSync(schema)(decoded)).toEqual(message);
	});

	it.each(verdicts)(
		"on %s are dropped by a reader built without the field",
		(_, _schema, message) => {
			const decoded = Schema.decodeUnknownSync(before)(message);
			expect(decoded).not.toHaveProperty("diagrams");
			expect(decoded).toMatchObject({ version: 1 });
		},
	);

	it("must each name a block and a source", () => {
		for (const bad of [
			{ source: "a" },
			{ block: 1 },
			{ block: 1, source: "" },
			{ block: 0, source: "a" },
		]) {
			expect(() =>
				Schema.decodeUnknownSync(ChangesRequested)({
					outcome: "changes_requested",
					version: 1,
					diagrams: [bad],
				}),
			).toThrow();
		}
	});
});

describe("what read_ask answers while people edit", () => {
	const ask = {
		kind: "review",
		id: "ask_1",
		status: "awaiting_human",
		version: 1,
		waiting: true,
		project: "loopback",
		raisedBy: { id: "ada" },
		owner: "ada",
		audience: { workspace: false, groups: [], canDecide: false },
		permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
		plan: false,
		prompt: {
			title: "Flow",
			content: [{ type: "diagram", syntax: "mermaid", source: "flowchart LR" }],
		},
		thread: [],
		createdAt: "2026-10-30T09:00:00.000Z",
		updatedAt: "2026-10-30T09:01:00.000Z",
	};

	it("carries the working diagrams, each at its revision, and round-trips", () => {
		const read = {
			ask,
			working: [{ block: 1, rev: 4, source: "flowchart LR\n  a --> b" }],
			message: "Review.",
		};

		expect(Schema.decodeUnknownSync(AgentRead)(read, { onExcessProperty: "error" })).toEqual(read);
	});

	it("is dropped of the field by a reader built without it", () => {
		const { working: _, ...older } = AgentRead.fields;
		const read = { ask, working: [{ block: 1, rev: 4, source: "a" }], message: "Review." };
		expect(Schema.decodeUnknownSync(Schema.Struct(older))(read)).not.toHaveProperty("working");
	});
});

describe("a dot diagram, which r4 took and still takes", () => {
	const dot = { type: "diagram", syntax: "dot", source: "digraph { a -> b }" };

	it("decodes and round-trips in a review's input", () => {
		const input = { title: "Graph", content: [dot], project: "loopback" };
		const decoded = Schema.decodeUnknownSync(ReviewInput)(input, { onExcessProperty: "error" });
		expect(decoded).toEqual(input);
		expect(Schema.encodeSync(ReviewInput)(decoded)).toEqual(input);
	});

	it("decodes and round-trips in an ask that holds it", () => {
		const ask = {
			kind: "review",
			id: "ask_1",
			status: "awaiting_human",
			version: 1,
			waiting: true,
			project: "loopback",
			raisedBy: { id: "ada" },
			owner: "ada",
			audience: { workspace: false, groups: [], canDecide: false },
			permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
			plan: false,
			prompt: { title: "Graph", content: [dot] },
			thread: [],
			createdAt: "2026-10-30T09:00:00.000Z",
			updatedAt: "2026-10-30T09:01:00.000Z",
		};

		const decoded = Schema.decodeUnknownSync(Ask)(ask, { onExcessProperty: "error" });
		expect(decoded).toEqual(ask);
		expect(Schema.encodeSync(Ask)(decoded)).toEqual(ask);
	});
});
