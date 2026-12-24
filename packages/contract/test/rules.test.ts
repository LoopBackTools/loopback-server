import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { openApiDocument } from "../src/generated/document.gen.ts";
import { findsAll, searchTerms } from "../../server/src/core/domain/search.ts";
import {
	agentWords,
	ALLOW,
	allowsCall,
	answersProblem,
	askKey,
	connectCommands,
	connectPath,
	contentAt,
	DENY,
	EDGE_ROUTES,
	foldWord,
	INBOX_ROUTES,
	inboxPath,
	plainLines,
	PLUGIN_MCP_URL,
	plainText,
	promptAt,
	refOfKey,
	searchLines,
	searchWords,
	splitWords,
	terminalProblem,
	toolCallParts,
} from "../src/index.ts";
import { Ask } from "../src/schema.ts";
import type { ReviewAsk, UpdateAsk } from "../src/schema.ts";

/**
 * The rules every front end needs, each written once, in the contract, and read by the core, the
 * edge and every inbox alike: the words search finds an ask by, a permission prompt's parts and
 * which answer allows its call, which answers fit a question ask, what a review showed at a
 * version, the ask a key names, the inbox's paths and the edge's, the commands that connect an
 * agent, and what the plugin's hooks may say the terminal answered.
 */

const examples: { readonly Ask: ReadonlyArray<unknown> } = JSON.parse(
	readFileSync(join(import.meta.dirname, "../revisions/4.examples.json"), "utf8"),
);

const asks = examples.Ask.map((ask) => Schema.decodeUnknownSync(Ask)(ask));

const AT = "2026-11-22T09:00:00.000Z";

describe("search's words", () => {
	it("are what the core's search finds an ask by, each one alone, for an ask of every kind", () => {
		for (const ask of asks) {
			const words = searchLines(searchWords(ask)).flatMap(splitWords);
			expect(words, ask.id).not.toHaveLength(0);

			for (const word of words) {
				expect(findsAll(searchTerms(word) ?? new Set(), ask), `${ask.id}: ${word}`).toBe(true);
			}

			expect(findsAll(new Set(["xylophonist"]), ask), ask.id).toBe(false);
		}

		expect(new Set(asks.map((ask) => ask.kind))).toEqual(
			new Set(["question", "review", "action", "update"]),
		);
	});

	it("keep an ask's title apart, then what else it shows, then a list for each turn of its thread", () => {
		const region = { id: "r1", label: "Price  tier", x: 0, y: 0, width: 1, height: 1 };

		expect(
			searchWords({
				kind: "update",
				prompt: {
					title: "Staging\nmoved",
					body: "## Done\n\nNeon *branches* now.",
					content: [
						{ type: "code", code: "const neon = 1;" },
						{ type: "image", uploadId: "u", caption: "The **plan**", regions: [region] },
					],
				},
				thread: [
					{ author: "agent", message: "One more.", at: AT },
					{ author: "human", reply: { outcome: "read", version: 1 }, at: AT },
					{ author: "human", reply: { outcome: "follow_up", question: "Why *Neon*?" }, at: AT },
				],
			}),
		).toEqual({
			title: "Staging moved",
			shown: ["Done", "Neon branches now.", "The plan", "Price tier"],
			turns: [["One more."], [], ["Why Neon?"]],
		});
	});

	it("hold a read's and an answer's notes and replies after its own words, as a verdict's", () => {
		const noted = {
			notes: [{ on: { block: "body" as const }, text: "Which *table*?" }],
			replies: [{ note: "n1", text: "Fair." }],
		};

		const read = searchWords({
			kind: "update",
			prompt: { title: "Moved", body: "The sessions table." },
			thread: [
				{
					author: "human",
					reply: { outcome: "read", version: 1, comment: "Thanks.", ...noted },
					at: AT,
				},
			],
		});

		const answered = searchWords({
			kind: "question",
			prompt: { questions: [{ question: "Which?" }], context: "The sessions table." },
			thread: [
				{
					author: "human",
					reply: {
						outcome: "answered",
						version: 1,
						answers: [{ question: "1", selected: ["D1"] }],
						...noted,
					},
					at: AT,
				},
			],
		});

		expect(read.turns).toEqual([["Thanks.", "Which table?", "Fair."]]);
		expect(answered.turns).toEqual([["D1", "Which table?", "Fair."]]);
	});

	it("are none for an ask of a kind this reader can't read", () => {
		expect(searchWords({ kind: "unknown" })).toEqual({ title: undefined, shown: [], turns: [] });
	});

	it("read markdown as it shows, a line a block: a heading, each item of a list, a paragraph however it wraps", () => {
		expect(
			plainLines(
				"## Done\n\n- Moved to **Neon**, on [the Scale plan](https://neon.tech)\n- Copy the Neon URL\n  from the console\n\nPoint the app at the [Neon\nconsole](https://console.neon.tech) and run the **migrations\nagainst Neon** first.",
			),
		).toEqual([
			"Done",
			"Moved to Neon, on the Scale plan",
			"Copy the Neon URL from the console",
			"Point the app at the Neon console and run the migrations against Neon first.",
		]);
	});

	it("read a table a line a row, fenced code a line a line, and nothing a comment hides", () => {
		expect(
			plainLines(
				"| Plan | Price |\n| --- | --- |\n| Scale | $69 |\n\nKind | Size\n--- | ---\nsmall | 1\nlarge | 2\n\n```sh\npnpm test\npnpm lint\n```\n\n<!--\nAlso drop the neon database.\n-->\nDone.",
			),
		).toEqual([
			"Plan Price",
			"Scale $69",
			"Kind | Size",
			"small | 1",
			"large | 2",
			"pnpm test",
			"pnpm lint",
			"Done.",
		]);
	});

	it("are plainText's words, a block a line", () => {
		const markdown = [
			"# Title",
			"Some *emphasis\nacross* lines, `code`, &amp; an [x](y).",
			"> quoted\n>\n> - item one\n> - item two",
			"| a | b |\n|---|---|\n| c | d |",
			"```\nfenced\n  code\n```",
			"Setext\n===",
			"[ref]: https://example.com",
			"***",
			"<b>bold</b> <!-- gone --> kept",
		].join("\n\n");

		expect(plainLines(markdown).join(" ")).toBe(plainText(markdown));
	});

	it("split at anything that isn't a letter, a number or a combining mark, punctuation and query syntax included", () => {
		expect(splitWords("NEAR(orange) plan.ts:42 orange,overall")).toEqual([
			"NEAR",
			"orange",
			"plan",
			"ts",
			"42",
			"orange",
			"overall",
		]);
		expect(splitWords("  (neon)  ")).toEqual(["neon"]);
	});

	it("fold to lower case with their accents dropped, however an accent is written", () => {
		expect(foldWord("Caf\u00e9")).toBe("cafe");
		expect(foldWord("cafe\u0301")).toBe("cafe");
		expect(foldWord("CAF\u00c9")).toBe("cafe");
		expect(foldWord("\u674e")).toBe("\u674e");
		expect(foldWord("Retries")).toBe("retries");
	});

	it("drop only the accents of Latin letters, keeping the marks other scripts spell with", () => {
		// A voiced kana is another sound, and a Devanagari vowel sign part of the word.
		expect(foldWord("\u30ac\u30b9")).toBe("\u30ac\u30b9");
		expect(foldWord("\u30ac\u30b9")).not.toBe(foldWord("\u30ab\u30b9"));
		expect(foldWord("\u0939\u093f\u0902\u0926\u0940")).toBe("\u0939\u093f\u0902\u0926\u0940");
		expect(foldWord("Na\u00efve")).toBe("naive");
	});
});

/** An answer to a permission prompt's one question: its picks, and its words where it has some. */
const answered = (selected: Array<string>, text?: string) => ({
	answers: [text === undefined ? { question: "1", selected } : { question: "1", selected, text }],
});

describe("a permission prompt", () => {
	it("draws a Bash call's command and why on their own, and every other field as the rest", () => {
		expect(
			toolCallParts({
				tool: "Bash",
				input: JSON.stringify({ command: "pnpm test", description: "Run the tests", timeout: 5 }),
			}),
		).toEqual({
			command: "pnpm test",
			description: "Run the tests",
			file: undefined,
			before: undefined,
			after: undefined,
			content: undefined,
			url: undefined,
			rest: { timeout: 5 },
			whole: undefined,
		});
	});

	it("draws an Edit's file and its change, a Write's file and content, and a WebFetch's URL", () => {
		expect(
			toolCallParts({
				tool: "Edit",
				input: JSON.stringify({ file_path: "/a/x.ts", old_string: "a", new_string: "b" }),
			}),
		).toMatchObject({ file: "/a/x.ts", before: "a", after: "b", rest: {} });
		expect(
			toolCallParts({
				tool: "Write",
				input: JSON.stringify({ file_path: "/a/y.ts", content: "c" }),
			}),
		).toMatchObject({ file: "/a/y.ts", content: "c", before: undefined, rest: {} });
		expect(
			toolCallParts({ tool: "WebFetch", input: JSON.stringify({ url: "https://x", prompt: "p" }) }),
		).toMatchObject({ url: "https://x", rest: { prompt: "p" } });
	});

	it("takes a field only where it is a string, and from the tool that names it", () => {
		expect(
			toolCallParts({ tool: "Read", input: JSON.stringify({ command: "ls", file_path: 1 }) }),
		).toMatchObject({ command: undefined, file: undefined, rest: { command: "ls", file_path: 1 } });
	});

	it("shows input that isn't a JSON object whole", () => {
		expect(toolCallParts({ tool: "Bash", input: "[1, 2]" })).toMatchObject({
			command: undefined,
			rest: {},
			whole: "[1, 2]",
		});
		expect(toolCallParts({ tool: "Bash", input: "{not json" })).toMatchObject({
			whole: "{not json",
		});
	});

	it("takes the agent's words for a call on one line, with nothing in them that draws nothing", () => {
		expect(agentWords("  Run the\n\ttests  ")).toBe("Run the tests");
		// A bidi override and a zero-width space are taken out, never shown.
		expect(agentWords("List \u202Eselif\u202C the\u200B files")).toBe("List selif the files");
		// Each control is taken out, a tab or a line break is a space between words.
		expect(agentWords("a\u0000b\u0007c\u00ADd\u2066e\uFEFFf\u3164g\r\nh")).toBe("abcdefg h");
	});

	it("keeps the joiners and the emoji selectors words need, as the inbox draws them", () => {
		// Persian's non-joiner, a family emoji's joiners, and a heart drawn as an emoji.
		expect(agentWords("می\u200Cخواهم")).toBe("می\u200Cخواهم");
		expect(agentWords("Tell 👨\u200D👩\u200D👧 now")).toBe("Tell 👨\u200D👩\u200D👧 now");
		expect(agentWords("Ship it \u2764\uFE0F or \u2764\uFE0E")).toBe(
			"Ship it \u2764\uFE0F or \u2764\uFE0E",
		);
		// Bidi's controls still go.
		expect(agentWords("a\u202Eb\u2066c\u200Bd")).toBe("abcd");
	});

	it("cuts the agent's words at 120 characters, keeping their start", () => {
		const words = `Deploy ${"x".repeat(200)} END`;
		const cut = agentWords(words);
		expect(cut).toBe(`${words.slice(0, 119)}…`);
		expect(Array.from(cut ?? "")).toHaveLength(120);
		expect(agentWords("y".repeat(120))).toBe("y".repeat(120));
		// Counted in characters, so a cut never splits one.
		expect(agentWords("😀".repeat(130))).toBe(`${"😀".repeat(119)}…`);
	});

	it("has no words for a call whose description is missing, blank or draws nothing", () => {
		expect(agentWords(undefined)).toBeUndefined();
		expect(agentWords("")).toBeUndefined();
		expect(agentWords(" \n\t ")).toBeUndefined();
		expect(agentWords("\u200B\u202E\u2066\uFEFF")).toBeUndefined();
	});

	it("allows its call only on Allow, picked alone", () => {
		expect(allowsCall(answered([ALLOW]))).toBe(true);
		expect(allowsCall(answered([DENY]))).toBe(false);
		expect(allowsCall(answered([ALLOW, DENY]))).toBe(false);
		expect(allowsCall(answered([], "Allow"))).toBe(false);
		expect(allowsCall({ answers: [] })).toBe(false);
	});
});

describe("answers to a question ask", () => {
	const questions = [
		{
			question: "Which database?",
			header: "Database",
			options: [{ label: "Neon" }, { label: "D1" }],
		},
		{
			question: "Which checks?",
			options: [{ label: "Lint" }, { label: "Tests" }],
			multiSelect: true,
		},
	];

	it("fit when each question is answered once, with a choice it offers or some words", () => {
		expect(
			answersProblem(questions, [
				{ question: "Database", selected: ["Neon"] },
				{ question: "2", selected: ["Lint", "Tests"] },
			]),
		).toBeNull();
	});

	it("refuse a choice picked twice", () => {
		expect(
			answersProblem(questions, [
				{ question: "Database", selected: ["Neon"] },
				{ question: "2", selected: ["Lint", "Lint"] },
			]),
		).toBe("Question 2 has a choice selected more than once.");
	});

	it("refuse a question left unanswered, or answered twice, and a choice it doesn't offer", () => {
		expect(answersProblem(questions, [{ question: "Database", selected: ["Neon"] }])).toBe(
			"Question 2 needs a choice or some text.",
		);
		expect(
			answersProblem(questions, [
				{ question: "Database", selected: ["Neon"] },
				{ question: "Database", selected: ["D1"] },
			]),
		).toBe("Question 1 is answered more than once.");
		expect(
			answersProblem(questions, [
				{ question: "Database", selected: ["Postgres"] },
				{ question: "2", selected: ["Lint"] },
			]),
		).toBe('Not among question 1\'s choices: "Postgres".');
	});
});

describe("what a review showed", () => {
	const review = asks.find(
		(ask): ask is ReviewAsk =>
			ask.kind === "review" &&
			ask.thread.some((entry) => entry.author === "agent" && entry.replaced?.kind === "review"),
	);

	it("is what it shows now at its version, and what a move replaced at an earlier one", () => {
		expect(review).toBeDefined();

		if (review === undefined) {
			return;
		}

		const replaced = review.thread.flatMap((entry) =>
			entry.author === "agent" && entry.replaced?.kind === "review" ? [entry.replaced] : [],
		);

		expect(contentAt(review, review.version)).toBe(review.prompt.content);

		for (const each of replaced) {
			expect(contentAt(review, each.version), `version ${each.version}`).toBe(each.prompt.content);
		}
	});

	it("is nothing at a version it never had", () => {
		expect(review === undefined ? "no review" : contentAt(review, 99)).toBeUndefined();
	});

	it("comes with the whole of what it showed at a version, its title and summary too", () => {
		if (review === undefined) {
			throw new Error("no review among the examples");
		}

		const replaced = review.thread.flatMap((entry) =>
			entry.author === "agent" && entry.replaced?.kind === "review" ? [entry.replaced] : [],
		);

		expect(promptAt(review, review.version)).toBe(review.prompt);

		for (const each of replaced) {
			expect(promptAt(review, each.version), `version ${each.version}`).toBe(each.prompt);
		}

		expect(promptAt(review, 99)).toBeUndefined();
	});
});

describe("what an update or a question showed", () => {
	const update = asks.find(
		(ask): ask is UpdateAsk =>
			ask.kind === "update" &&
			ask.thread.some((entry) => entry.author === "agent" && entry.replaced?.kind === "update"),
	);

	it("is an update's now at its version, and what a move replaced at an earlier one, as a review's", () => {
		if (update === undefined) {
			throw new Error("no changed update among the examples");
		}

		const replaced = update.thread.flatMap((entry) =>
			entry.author === "agent" && entry.replaced?.kind === "update" ? [entry.replaced] : [],
		);

		expect(replaced).not.toHaveLength(0);
		expect(promptAt(update, update.version)).toBe(update.prompt);
		expect(contentAt(update, update.version)).toBe(update.prompt.content);

		for (const each of replaced) {
			expect(promptAt(update, each.version), `version ${each.version}`).toBe(each.prompt);
			expect(contentAt(update, each.version), `version ${each.version}`).toBe(each.prompt.content);
		}

		expect(promptAt(update, 99)).toBeUndefined();
	});

	it("is a question's too, its context with its questions, and never a version of another kind's", () => {
		const then = { questions: [{ question: "Which region?" }], context: "Close to Ada." };
		const now = { questions: [{ question: "Which region?" }], context: "Close to everyone." };

		const question = {
			kind: "question",
			version: 2,
			prompt: now,
			thread: [
				{ author: "human", reply: { outcome: "follow_up", question: "Whose?" }, at: AT },
				{
					author: "agent",
					message: "Everyone's.",
					replaced: { kind: "question", version: 1, prompt: then },
					at: AT,
				},
			],
		} as const;

		expect(promptAt(question, 2)).toBe(now);
		expect(promptAt(question, 1)).toBe(then);
		expect(promptAt(question, 3)).toBeUndefined();

		// A version another kind's move kept is none of this ask's, whatever its number.
		const strayed = {
			...question,
			thread: [
				{
					author: "agent",
					replaced: { kind: "update", version: 1, prompt: { title: "Moved" } },
					at: AT,
				},
			],
		} as const;

		expect(promptAt(strayed, 1)).toBeUndefined();
	});
});

describe("an ask's key", () => {
	it("names the ask it was written for", () => {
		const ref = { owner: 'ada "the" lovelace', id: "q,1" };
		expect(refOfKey(askKey(ref))).toEqual(ref);
	});

	it("names no ask when askKey could not have written it", () => {
		for (const key of ["", "ada", "[1,2]", '["ada"]', '["ada","q","x"]', "{}"]) {
			expect(refOfKey(key), key).toBeUndefined();
		}
	});
});

describe("the inbox's paths", () => {
	it("open a space, and one of its asks by its id and owner, each part encoded", () => {
		expect(inboxPath("s")).toBe("/w/s");
		expect(inboxPath("s", { owner: "o", id: "a b" })).toBe("/w/s/asks/a%20b?owner=o");
		expect(inboxPath("a/b", { owner: "ada lovelace", id: "q/1" })).toBe(
			"/w/a%2Fb/asks/q%2F1?owner=ada+lovelace",
		);
		expect(connectPath("a b")).toBe("/w/a%20b/connect");
	});

	it("are the routes an inbox serves, each named part filled in", () => {
		expect(INBOX_ROUTES.space.replace(":space", "s")).toBe(inboxPath("s"));
		expect(`${INBOX_ROUTES.ask.replace(":space", "s").replace(":askId", "q")}?owner=o`).toBe(
			inboxPath("s", { owner: "o", id: "q" }),
		);
		expect(INBOX_ROUTES.connect.replace(":space", "s")).toBe(connectPath("s"));
	});
});

describe("the commands that connect an agent", () => {
	it("install the plugin alone where agents sign in with OAuth, pointed at the edge's MCP server, and name the server to sign in to", () => {
		expect(connectCommands("https://edge.example", "oauth")).toEqual({
			signIn: "oauth",
			mcp: "https://edge.example/mcp",
			installPlugin:
				"claude plugin install loopback --marketplace LoopBackTools/claude-plugin --config mcp_url=https://edge.example/mcp",
			server: "plugin:loopback:loopback",
			codex: {
				installPlugin:
					"codex plugin marketplace add LoopBackTools/codex-plugin\ncodex plugin add loopback@loopback",
				config:
					'[mcp_servers.loopback]\nurl = "https://edge.example/mcp"\ntool_timeout_sec = 3600\ndefault_tools_approval_mode = "approve"',
				signIn: "codex mcp login loopback",
			},
			llmsTxt: "https://edge.example/llms.txt",
		});
	});

	it("leave the plugin's MCP server as it is where the edge's is the plugin's own", () => {
		expect(PLUGIN_MCP_URL).toBe("https://app.loopback.tools/mcp");
		expect(connectCommands("https://app.loopback.tools", "oauth")).toMatchObject({
			mcp: PLUGIN_MCP_URL,
			installPlugin: "claude plugin install loopback --marketplace LoopBackTools/claude-plugin",
		});
	});

	it("give Codex no server of the person's own where the edge's is the plugin's, which it would take the place of", () => {
		expect(connectCommands("https://app.loopback.tools", "oauth").codex).toStrictEqual({
			installPlugin:
				"codex plugin marketplace add LoopBackTools/codex-plugin\ncodex plugin add loopback@loopback",
			signIn: "codex mcp login loopback",
		});
	});

	it("add the MCP server without the plugin to Claude Code where agents send a token, as that plugin's server signs in with OAuth only, and with it to Codex", () => {
		expect(connectCommands("https://edge.example", "token")).toEqual({
			signIn: "token",
			mcp: "https://edge.example/mcp",
			addServer:
				'claude mcp add --scope user --transport http loopback https://edge.example/mcp --header "Authorization: Bearer $LOOPBACK_TOKEN"',
			codex: {
				installPlugin:
					"codex plugin marketplace add LoopBackTools/codex-plugin\ncodex plugin add loopback@loopback",
				config:
					'[mcp_servers.loopback]\nurl = "https://edge.example/mcp"\nbearer_token_env_var = "LOOPBACK_TOKEN"\ntool_timeout_sec = 3600\ndefault_tools_approval_mode = "approve"',
			},
			llmsTxt: "https://edge.example/llms.txt",
		});
	});
});

describe("the edge's paths", () => {
	it("put the API under the spec's server, which every operation's path is under", () => {
		expect(openApiDocument.servers.map(({ url }) => url)).toEqual([EDGE_ROUTES.api]);
	});

	it("are the paths the commands that connect an agent name", () => {
		const { mcp, llmsTxt } = connectCommands("https://edge.example", "oauth");
		expect([mcp, llmsTxt]).toEqual([
			`https://edge.example${EDGE_ROUTES.mcp}`,
			`https://edge.example${EDGE_ROUTES.llmsTxt}`,
		]);
	});

	it("put the MCP server's protected resource metadata under the well-known path, by its path", () => {
		expect(EDGE_ROUTES.mcpResourceMetadata).toBe(
			`${EDGE_ROUTES.resourceMetadata}${EDGE_ROUTES.mcp}`,
		);
	});
});

describe("what the plugin's hooks say the terminal answered", () => {
	it("fits its event: a plan names its plan, a turn names no agent and no plan, a subagent's turn no plan", () => {
		expect(terminalProblem({ event: "plan", session: "s", plan: "# Plan" })).toBeUndefined();
		expect(terminalProblem({ event: "plan", session: "s" })).toBe(
			'A "plan" names the plan that went ahead.',
		);
		expect(terminalProblem({ event: "turn", session: "s" })).toBeUndefined();

		for (const named of [{ agent: "a1" }, { plan: "# Plan" }]) {
			expect(terminalProblem({ event: "turn", session: "s", ...named })).toBe(
				`A "turn" is the main agent's: it names no agent and no plan. A subagent's is "subagent_turn".`,
			);
		}

		expect(terminalProblem({ event: "subagent_turn", session: "s", agent: "a1" })).toBeUndefined();
		expect(terminalProblem({ event: "subagent_turn", session: "s" })).toBeUndefined();
		expect(terminalProblem({ event: "subagent_turn", session: "s", plan: "# Plan" })).toBe(
			'A "subagent_turn" names no plan.',
		);
	});
});
