import { UNSHARED } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type {
	Actor,
	Ask,
	AskPage,
	Entry,
	QuestionAsk,
	QuestionInput,
	Reply,
	ReviewAsk,
} from "@loopbacktools/contract";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
	findsAll,
	SEARCH_DECODES_AT_MOST,
	SEARCH_READS_AT_MOST,
	searchTerms,
} from "../../src/core/domain/search.ts";
import { renderAsk, renderSearch } from "../../src/core/replies.ts";
import type { Caller, Wait } from "../../src/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { personStub } from "./stores.ts";
import { found } from "./answered.ts";
import { populate } from "./meter.ts";

/**
 * Recall: an agent looks up what the person already decided, and picks a thread back up after its
 * context was compacted, through `search_asks` and `read_ask`; the inbox searches with `GET /asks`,
 * the same search. Each space keeps one row per ask in a contentless FTS5 table, written when the ask
 * opens, when what it shows changes, and when it closes. See docs/agent-tools.md, "Recall".
 */

const OWNER = { id: "owner", name: "Owner" };

const fresh = (): Caller => callerFor(OWNER.id);

/** The caller's own store, which holds their agents' asks and searches them. */
const stubOf = (caller: Caller) => personStub(caller.space, caller.actor.id);

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** A question opened in the caller's space, not waited on. */
const ask = async (caller: Caller, input: QuestionInput) => {
	const opened = await core().askQuestion(caller, input, undefined, undefined, undefined);

	if (opened.outcome !== "started") {
		throw new Error(opened.outcome);
	}

	return opened.askId;
};

const asking = (question: string, project = "loopback"): QuestionInput => ({
	questions: [{ question, options: [{ label: "Yes" }, { label: "No" }] }],
	project,
});

const replyTo = async (caller: Caller, id: string, reply: Reply) => {
	const replied = await core().Asks_reply(caller, { id, owner: caller.actor.id, reply });

	if (replied.status !== 200) {
		throw new Error(JSON.stringify(replied));
	}

	return replied.body;
};

/** What `search_asks` finds: the asks, and the lines the agent reads. */
const search = async (
	caller: Caller,
	input: Parameters<ReturnType<typeof core>["searchAsks"]>[1] = {},
) => found(await core().searchAsks(caller, input));

const idsFound = async (caller: Caller, query: string) =>
	(await search(caller, { query })).asks.map((hit) => hit.id);

/** What the inbox's `GET /asks` answers. */
const list = async (
	caller: Caller,
	input: Parameters<ReturnType<typeof core>["Asks_list"]>[1],
): Promise<AskPage> => {
	const listed = await core().Asks_list(caller, input);

	if (listed.status !== 200) {
		throw new Error(JSON.stringify(listed));
	}

	return listed.body;
};

/** Forgets that the space ran the search's migration and every one after it, so it runs them again. */
const FROM_ASK_TEXT_ON = `
	DELETE FROM effect_sql_migrations
	WHERE migration_id >= (SELECT migration_id FROM effect_sql_migrations WHERE name = 'ask_text')
`;

/** Runs SQL against a space's storage. */
const exec = (caller: Caller, query: string, ...bindings: Array<SqlStorageValue>) =>
	runInDurableObject(stubOf(caller), (_, state) =>
		state.storage.sql.exec(query, ...bindings).toArray(),
	);

describe("searchTerms", () => {
	it("splits words where the contract does, each folded to lower case with its accents dropped", () => {
		expect(searchTerms("  Postgres   eu-west ")).toEqual(new Set(["postgres", "eu", "west"]));
		expect(searchTerms('say "hi"')).toEqual(new Set(["say", "hi"]));
		expect(searchTerms("NEAR(a b)")).toEqual(new Set(["near", "a", "b"]));
		expect(searchTerms("orange,overall")).toEqual(new Set(["orange", "overall"]));
		expect(searchTerms("plan.ts:42")).toEqual(new Set(["plan", "ts", "42"]));
		// Letters, numbers and the marks that combine with them, in any script: an accent written as
		// one character or as a mark after its letter is the same word.
		expect(searchTerms("Café 李 café")).toEqual(new Set(["cafe", "李"]));
	});

	it("looks for nothing without words, and for what matches nothing with only punctuation", () => {
		expect(searchTerms(" \n\t ")).toBeUndefined();
		expect(searchTerms("")).toBeUndefined();

		for (const query of ['"', "*", "(", "-- :: ()"]) {
			expect(searchTerms(query), query).toEqual(new Set());
		}
	});
});

/** A question ask as search reads it, asking `text`, with its thread. */
const questionAsk = (text: string, thread: ReadonlyArray<Entry> = []) =>
	({
		kind: "question",
		prompt: { questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }] },
		thread,
	}) as const;

describe("findsAll", () => {
	it("finds an ask holding every one of the words, as whole words, case and accents aside", () => {
		const terms = searchTerms("deploys CAFÉ") ?? new Set<string>();
		expect(findsAll(terms, questionAsk("Should the café stop its deploys?"))).toBe(true);
		// One word missing finds nothing.
		expect(findsAll(terms, questionAsk("Should the café open late?"))).toBe(false);
		// Not stemmed, and never a part of a word.
		expect(findsAll(terms, questionAsk("Should the café stop its deploy?"))).toBe(false);
		expect(findsAll(terms, questionAsk("Should the cafeteria stop its deploys?"))).toBe(false);
	});

	it("finds an ask by what its thread says, and finds nothing of a kind it can't read", () => {
		const thread: ReadonlyArray<Entry> = [
			{
				author: "human",
				at: "2026-11-26T00:00:00.000Z",
				reply: { outcome: "follow_up", question: "Would Postgres do?" },
			},
		];

		expect(
			findsAll(new Set(["database", "postgres"]), questionAsk("Which database?", thread)),
		).toBe(true);
		expect(findsAll(new Set(["postgres"]), { kind: "unknown" })).toBe(false);
		expect(findsAll(new Set(), questionAsk("Which database?", thread))).toBe(false);
	});
});

describe("search's index", () => {
	it("is kept as it was, and left unwritten, for code before this to search after a rollback", async () => {
		const caller = fresh();
		const id = await ask(caller, asking("Turn on billing?"));
		await replyTo(caller, id, { outcome: "dismissed" });

		const tables = await exec(
			caller,
			"SELECT name, sql FROM sqlite_master WHERE name LIKE 'ask_text%' ORDER BY name",
		);

		expect(tables.map((table) => table["name"])).toEqual([
			"ask_text",
			"ask_text_config",
			"ask_text_data",
			"ask_text_docsize",
			"ask_text_idx",
		]);
		expect(tables[0]?.["sql"]).toBe(
			"CREATE VIRTUAL TABLE ask_text USING fts5(text, content='', contentless_delete=1, tokenize='porter unicode61')",
		);
		expect(await exec(caller, "SELECT count(*) AS n FROM ask_text_docsize")).toEqual([{ n: 0 }]);
	});

	it("is owed its backfill at every start, so code before this indexes every ask after each rollback", async () => {
		const caller = fresh();
		await core().Snapshots_read(caller, {});
		expect(await exec(caller, "SELECT name FROM owed_backfills")).toEqual([{ name: "ask_text" }]);
		// Rolled back, code before this ran the backfill and struck it off; forward again, it is owed
		// again, so a second rollback finds what this code kept since.
		await exec(caller, "DELETE FROM owed_backfills WHERE name = 'ask_text'");
		await evictDurableObject(stubOf(caller));
		await core().Snapshots_read(caller, {});
		expect(await exec(caller, "SELECT name FROM owed_backfills")).toEqual([{ name: "ask_text" }]);
	});

	it("is read by no search: a store that lost it finds what it holds", async () => {
		const caller = fresh();
		const id = await ask(caller, asking("Rename the inbox to Loopback?"));
		await replyTo(caller, id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"], text: "Keep the old URL working" }],
		});
		await exec(caller, "DROP TABLE ask_text");
		await evictDurableObject(stubOf(caller));
		expect(await idsFound(caller, "rename")).toEqual([id]);
		expect(await idsFound(caller, "url")).toEqual([id]);
	});

	it("starts a space that ran search's migration before it owed its backfill, and owes it", async () => {
		const caller = fresh();
		const id = await ask(caller, asking("Rename the inbox to Loopback?"));
		// As a space that ran search's migration when it indexed every ask itself, before hooks: no
		// table of owed backfills, and the hooks' migration not yet run.
		await exec(caller, "DROP TABLE owed_backfills");
		await exec(
			caller,
			"DELETE FROM effect_sql_migrations WHERE migration_id >= (SELECT migration_id FROM effect_sql_migrations WHERE name = 'hooks')",
		);
		await evictDurableObject(stubOf(caller));
		expect(await idsFound(caller, "rename")).toEqual([id]);
		expect(await exec(caller, "SELECT name FROM owed_backfills")).toEqual([{ name: "ask_text" }]);
	});

	it("finds the asks of a space whose schema is older than the store reading them, once the schema is whole", async () => {
		const caller = fresh();
		const id = await ask(caller, asking("Rename the inbox to Loopback?"));
		// As a space kept it before search and hooks: no index, and no column for the hook that
		// opened an ask, which the store reads every ask with.
		await exec(caller, "DROP TABLE ask_text");
		await exec(caller, "DROP INDEX asks_open_hooks");
		await exec(caller, "DROP INDEX asks_awaiting_agent");
		await exec(caller, "ALTER TABLE asks DROP COLUMN hook");
		await exec(caller, FROM_ASK_TEXT_ON);
		await evictDurableObject(stubOf(caller));
		expect(await idsFound(caller, "rename")).toEqual([id]);
		expect(await exec(caller, "SELECT count(*) AS n FROM ask_text_docsize")).toEqual([{ n: 0 }]);
	});
});

/** Every statement a space runs while it is metered, with the rows each wrote. */
let metered: Array<{
	readonly sql: string;
	readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
}> = [];

/**
 * Meters a space's statements while `work` runs, by wrapping its storage's `exec`, the one the
 * space's SQL client calls: the rows each statement wrote, as its cursor counts them for billing.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown in the type of a call whose answer is only awaited, and no declared type takes what every caller's call answers
const meter = async <A>(caller: Caller, work: () => A) => {
	await runInDurableObject(stubOf(caller), (_, state) => {
		const sql = state.storage.sql;
		const unwrapped = sql.exec.bind(sql);
		metered = [];

		const wrapped = (query: string, ...bindings: Array<SqlStorageValue>) => {
			const cursor = unwrapped(query, ...bindings);
			metered.push({ sql: query, cursor });

			return cursor;
		};

		Object.assign(sql, { exec: wrapped });
	});

	try {
		await work();
	} finally {
		await runInDurableObject(stubOf(caller), (_, state) => {
			Reflect.deleteProperty(state.storage.sql, "exec");
		});
	}

	const lines = metered.map(({ sql, cursor }) => ({
		sql,
		rowsWritten: cursor.rowsWritten,
		rowsRead: cursor.rowsRead,
	}));

	metered = [];

	return lines;
};

const written = (lines: ReadonlyArray<{ readonly rowsWritten: number }>) =>
	lines.reduce((sum, line) => sum + line.rowsWritten, 0);

describe("what searching writes", () => {
	it("is nothing, at any turn of an ask's life", async () => {
		const caller = fresh();
		let id = "";

		const opened = await meter(caller, async () => {
			id = await ask(caller, asking("Turn on billing?"));
		});

		const askedBack = await meter(caller, () =>
			replyTo(caller, id, { outcome: "follow_up", question: "Which plan?" }),
		);

		const answeredBack = await meter(caller, () =>
			core().updateAsk(caller, { askId: id, message: "The paid one." }),
		);

		const changed = await meter(caller, () =>
			core().updateAsk(caller, {
				askId: id,
				questions: [
					{ question: "Turn on paid billing?", options: [{ label: "Yes" }, { label: "No" }] },
				],
			}),
		);

		const answered = await meter(caller, () =>
			replyTo(caller, id, {
				outcome: "answered",
				version: 2,
				answers: [{ question: "1", selected: ["Yes"] }],
			}),
		);

		const searched = await meter(caller, () => search(caller, { query: "billing" }));

		expect(
			[opened, askedBack, answeredBack, changed, answered, searched].map(
				(lines) => lines.filter((line) => /\bask_text\b/.test(line.sql)).length,
			),
		).toEqual([0, 0, 0, 0, 0, 0]);
		expect(written(searched)).toBe(0);
	});

	/**
	 * Rows written, as each statement's cursor counts them for billing: 5 to open it (its row, its id,
	 * its key, its place in the inbox and by when it last changed) and 5 to answer it (the entry and
	 * its key, the ask, its place in the inbox and by when it last changed). The index's row, written
	 * as it opened and as it closed, made it 12.
	 */
	it("costs a question ask, open to answer, 10 rows written, none of them search's", async () => {
		const caller = fresh();
		await core().Snapshots_read(caller, {});
		let id = "";

		const opened = await meter(caller, async () => {
			id = await ask(caller, asking("Which region should the database live in?"));
		});

		const answered = await meter(caller, () =>
			replyTo(caller, id, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Yes"], text: "eu-west, with a US replica" }],
			}),
		);

		expect([written(opened), written(answered)]).toEqual([5, 5]);
	});
});

describe("searching", () => {
	it("finds a closed ask by what was answered", async () => {
		const caller = fresh();

		const id = await ask(caller, {
			questions: [
				{
					question: "Which database?",
					header: "Database",
					options: [{ label: "Postgres" }, { label: "D1" }],
				},
			],
			project: "loopback",
		});

		await replyTo(caller, id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "Database", selected: ["Postgres"] }],
		});
		expect(await idsFound(caller, "postgres")).toEqual([id]);
		expect(await idsFound(caller, "POSTGRES")).toEqual([id]);
	});

	it("finds a review by the notes and replies of a question asked back on it and of its approval, once it closes", async () => {
		const caller = fresh();

		const opened = await core().requestReview(
			caller,
			{
				title: "Tagline",
				content: [{ type: "markdown", text: "Ask anything." }],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const id = opened.askId;

		await replyTo(caller, id, {
			outcome: "follow_up",
			version: 1,
			notes: [{ on: { block: 1, quote: "anything" }, text: "Cormorants too?" }],
		});
		await core().updateAsk(
			caller,
			{ askId: id, notes: [{ id: "n1", reply: "Seabirds, yes." }] },
			undefined,
		);
		await replyTo(caller, id, {
			outcome: "follow_up",
			version: 1,
			replies: [{ note: "n1", text: "And puffins?" }],
		});
		await core().updateAsk(
			caller,
			{ askId: id, notes: [{ id: "n1", reply: "Puffins too." }] },
			undefined,
		);
		await replyTo(caller, id, {
			outcome: "approved",
			version: 1,
			replies: [{ note: "n1", text: "Gannets as well." }],
		});
		expect(await idsFound(caller, "cormorants")).toEqual([id]);
		expect(await idsFound(caller, "puffins")).toEqual([id]);
		expect(await idsFound(caller, "gannets")).toEqual([id]);
	});

	it("finds a hook's ask, an action and an update once each closes, by what it came to", async () => {
		const caller = fresh();
		const short: Wait = { budgetMs: 300, keepAliveMs: 100, progress: async () => {} };
		const cwd = "/Users/ada/projects/loopback";

		// A permission prompt, denied in words; a plan, approved with a comment.
		const command = JSON.stringify({ command: "pnpm deploy" });

		const prompt = await core().askPermission(
			caller,
			{ tool: "Bash", input: command, session: "s", cwd },
			undefined,
			short,
			undefined,
		);

		const plan = await core().reviewPlan(
			caller,
			{ plan: "# Plan: ship it\n\n1. Deploy.", planFile: "/tmp/plan.md", session: "s", cwd },
			undefined,
			short,
			undefined,
		);

		const action = await core().requestAction(
			caller,
			{ title: "Add STRIPE_KEY to the vault", project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		const update = await core().sendUpdate(
			caller,
			{ title: "Deployed", body: "The rollout reached the canary fleet.", project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		const ids = [prompt, plan, action, update].map((outcome) => {
			if (!("askId" in outcome)) {
				throw new Error(JSON.stringify(outcome));
			}

			return outcome.askId;
		});

		const [promptId = "", planId = "", actionId = "", updateId = ""] = ids;

		// What only their replies hold isn't found while they're open.
		for (const words of ["pipeline", "rehearsal", "sandbox"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await idsFound(caller, words), words).toEqual([]);
		}

		await replyTo(caller, promptId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Deny"], text: "Use the staging pipeline." }],
		});
		await replyTo(caller, planId, {
			outcome: "approved",
			version: 1,
			comment: "After the rehearsal.",
		});
		await replyTo(caller, actionId, { outcome: "done", version: 1, note: "Item Stripe sandbox." });
		await replyTo(caller, updateId, {
			outcome: "read",
			version: 1,
			comment: "Promote it on Monday.",
		});

		const closed = async (words: string) =>
			(await search(caller, { query: words, open: false })).asks.map((hit) => hit.id);

		expect(await closed("pipeline")).toEqual([promptId]);
		expect(await closed("rehearsal")).toEqual([planId]);
		expect(await closed("sandbox")).toEqual([actionId]);
		expect(await closed("canary")).toEqual([updateId]);
		expect(await closed("monday")).toEqual([updateId]);
	});

	it("finds an open ask by its thread, as each turn is written", async () => {
		const caller = fresh();

		const id = await ask(caller, {
			questions: [{ question: "Which database?", options: [{ label: "D1" }, { label: "SQLite" }] }],
			project: "loopback",
		});

		await replyTo(caller, id, { outcome: "follow_up", question: "Would Postgres do?" });
		expect(await idsFound(caller, "postgres")).toEqual([id]);
		await core().updateAsk(caller, { askId: id, message: "Postgres would, managed." });
		expect(await idsFound(caller, "managed")).toEqual([id]);
	});

	it("finds an open ask by the words of its question, as written", async () => {
		const caller = fresh();
		const id = await ask(caller, asking("Should the worker retry failed deploys?"));
		await ask(caller, asking("Which colour for the button?"));
		expect(await idsFound(caller, "deploys retry")).toEqual([id]);
		// A search reads what it finds as written: no word is stemmed.
		expect(await idsFound(caller, "deploy retries")).toEqual([]);
	});

	it("finds the asks holding every one of the words, newest first, by when each last changed", async () => {
		const caller = fresh();
		const retries = await ask(caller, asking("Should the worker retry failed deploys?"));
		await pause(5);
		const colour = await ask(caller, asking("Which colour should the retry button be?"));
		// Two of the three words in one ask, one in the other: neither holds them all.
		expect(await idsFound(caller, "retry button deploys")).toEqual([]);
		expect(await idsFound(caller, "retry")).toEqual([colour, retries]);
		await pause(5);
		await replyTo(caller, retries, { outcome: "dismissed" });
		expect(await idsFound(caller, "retry")).toEqual([retries, colour]);
		expect(await idsFound(caller, "failed worker")).toEqual([retries]);
	});

	it("finds a thread by a few of its distinctive words, and nothing for a question asked of it", async () => {
		const caller = fresh();
		const billing = await ask(caller, asking("Should billing move to the Stripe checkout?"));
		await replyTo(caller, billing, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"], text: "Yes, from March." }],
		});
		await ask(caller, asking("Which colour for the button?"));
		expect(await idsFound(caller, "billing stripe")).toEqual([billing]);
		// Its filler words aren't all in the thread, so a question finds nothing.
		expect(await idsFound(caller, "what did we decide about billing")).toEqual([]);
	});

	// Every word that holds a letter or a number is looked for; one that holds neither matches nothing.
	it.each([
		['"', false],
		["*", false],
		["(", false],
		["-x", true],
		["NEAR(a b)", true],
		["a AND", true],
		["col:x", true],
		['x" OR "y', true],
		["^start", true],
		["a + b", true],
	])("matches %j as words, never as FTS5 syntax, and never fails", async (query, words) => {
		const caller = fresh();
		const id = await ask(caller, asking(`Is ${query} a fair thing to search for?`));
		const searched = await search(caller, { query });
		expect(searched.asks.map((each) => each.id)).toEqual(words ? [id] : []);
		expect(searched.message).toMatch(words ? /^1 ask:\n/ : /^No asks match\.$/);
		const listed = await list(caller, { query });
		expect(listed.items.map((each) => each.id)).toEqual(words ? [id] : []);
	});

	// Each holds the words apart, so only words split as the tokenizer splits them find the ask.
	it.each(["orange,overall", "(orange)", "plan.ts:42"])(
		"finds an ask holding the words of %j, split as the index splits them",
		async (query) => {
			const caller = fresh();

			const id = await ask(
				caller,
				asking(
					"Is the button too orange? Tighten it overall: the constant in plan.ts is on line 42.",
				),
			);

			await ask(caller, asking("Which colour for the header?"));
			expect(await idsFound(caller, query)).toEqual([id]);
			expect((await list(caller, { query })).items.map((each) => each.id)).toEqual([id]);
		},
	);

	it("lists the newest first, by when each last changed, without a query", async () => {
		const caller = fresh();
		const first = await ask(caller, asking("First?"));
		await pause(5);
		const second = await ask(caller, asking("Second?"));
		await pause(5);
		const third = await ask(caller, asking("Third?"));
		await pause(5);
		await replyTo(caller, first, { outcome: "dismissed" });

		for (const query of [undefined, "", "   "]) {
			const input = query === undefined ? {} : { query };
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await search(caller, input)).asks.map((each) => each.id)).toEqual([
				first,
				third,
				second,
			]);
			// The inbox's search lists so with a project: without one, it pages through its lists.
			expect(
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				(await list(caller, { ...input, project: "loopback" })).items.map((each) => each.id),
			).toEqual([first, third, second]);
		}
	});

	it("pages a search by words by cursor, from where its last page stopped", async () => {
		const caller = fresh();
		const older = await ask(caller, asking("Is the cache warm?"));
		await pause(5);
		await ask(caller, asking("Which colour for the button?"));
		await pause(5);
		const newer = await ask(caller, asking("Should the cache be cleared?"));
		const page = await list(caller, { query: "cache", limit: 1 });
		expect(page.items.map((each) => each.id)).toEqual([newer]);
		expect(page.nextBefore).toMatch(/^\d+_.+$/);
		const rest = await list(caller, { query: "cache", limit: 5, before: page.nextBefore ?? "" });
		expect(rest.items.map((each) => each.id)).toEqual([older]);
		expect(rest).not.toHaveProperty("nextBefore");
	});

	it("pages through asks that last changed at the same moment, each once, by words and by project", async () => {
		const caller = fresh();
		const ids: Array<string> = [];

		for (let index = 0; index < 5; index++) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			ids.push(await ask(caller, asking(`Feed the otter, round ${index}?`)));
		}

		// As a turn's end closing several asks in one run stamps them: one moment for all five.
		const moment = "2026-11-20T09:00:00.000Z";
		await exec(caller, "UPDATE asks SET updated_at = ?, created_at = ?", moment, moment);

		const through = async (input: Parameters<typeof list>[1]) => {
			const seen: Array<string> = [];
			let before: string | undefined;

			for (let page = 0; page < 10; page++) {
				// oxlint-disable-next-line no-await-in-loop -- each page starts where the one before it stopped
				const listed = await list(caller, before === undefined ? input : { ...input, before });
				seen.push(...listed.items.map((each) => each.id));

				if (listed.nextBefore === undefined) {
					return seen;
				}

				before = listed.nextBefore;
			}

			return seen;
		};

		expect((await through({ query: "otter", limit: 2 })).toSorted()).toEqual(ids.toSorted());
		expect((await through({ project: "loopback", limit: 2 })).toSorted()).toEqual(ids.toSorted());
	});

	it("decodes at most as many asks as one search decodes, and says where it stopped", async () => {
		const caller = fresh();
		await core().Snapshots_read(caller, {});
		// Asks whose stored thread holds "dismissed", as every dismissal's does, though nothing they say does.
		const base = Date.now() - (SEARCH_DECODES_AT_MOST + 50) * 60_000;

		await runInDurableObject(stubOf(caller), (_object, state) => {
			state.storage.transactionSync(() => {
				for (let index = 0; index < SEARCH_DECODES_AT_MOST + 50; index++) {
					const id = `d${index.toString(36).padStart(7, "0")}`;
					const at = new Date(base + index * 60_000).toISOString();
					state.storage.sql.exec(
						`INSERT INTO asks (id, kind, key, status, prompt, raised_by, audience, created_at,
							updated_at, closed_at, revision, state, sort_at)
						 VALUES (?, 'question', ?, 'closed', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
						id,
						crypto.randomUUID(),
						JSON.stringify({
							questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
						}),
						JSON.stringify({ id: caller.actor.id }),
						JSON.stringify(UNSHARED),
						at,
						at,
						at,
						REVISION,
						Date.parse(at),
					);
					state.storage.sql.exec(
						"INSERT INTO entries (ask_id, seq, author, body, delivered_at, revision) VALUES (?, 1, 'human', ?, NULL, ?)",
						id,
						JSON.stringify({ author: "human", at, reply: { outcome: "dismissed" } }),
						REVISION,
					);
				}
			});
		});

		const page = await list(caller, { query: "dismissed" });
		expect(page.items).toEqual([]);
		expect(page.nextBefore).toMatch(/^\d+_.+$/);
		expect((await search(caller, { query: "dismissed" })).message).toBe(
			"No asks match as far as one search reads, from the newest.",
		);
	}, 60_000);

	it("reads a diagram's source and finds nothing in it: a word only in an edited one, or in a dot one, costs a decode", async () => {
		// A word the stored text holds in a diagram's source and nowhere a search reads: an edited
		// diagram in an approval, and a dot diagram a review shows.
		const edited = {
			prompt: {
				title: "Board",
				content: [{ type: "diagram", syntax: "mermaid", source: "flowchart LR\n  a --> b\n" }],
			},
			reply: {
				outcome: "approved",
				version: 1,
				diagrams: [{ block: 1, source: "flowchart LR\n  a --> b\n  b --> zanzibar\n" }],
			},
		};

		const dot = {
			prompt: {
				title: "Board",
				content: [{ type: "diagram", syntax: "dot", source: "digraph { a -> zanzibar }" }],
			},
			reply: { outcome: "approved", version: 1 },
		};

		for (const [name, stored] of [
			["an edited diagram's", edited],
			["a dot diagram's", dot],
		] as const) {
			const caller = fresh();
			// oxlint-disable-next-line no-await-in-loop -- each stored is tried in a space of its own, one after the other, as the writes of one are heavy
			await core().Snapshots_read(caller, {});
			const base = Date.now() - (SEARCH_DECODES_AT_MOST + 50) * 60_000;

			// oxlint-disable-next-line no-await-in-loop -- each stored is tried in a space of its own, one after the other, as the writes of one are heavy
			await runInDurableObject(stubOf(caller), (_object, state) => {
				state.storage.transactionSync(() => {
					for (let index = 0; index < SEARCH_DECODES_AT_MOST + 50; index++) {
						const id = `d${index.toString(36).padStart(7, "0")}`;
						const at = new Date(base + index * 60_000).toISOString();

						state.storage.sql.exec(
							`INSERT INTO asks (id, kind, key, status, prompt, raised_by, audience, created_at,
								updated_at, closed_at, revision, state, sort_at)
							 VALUES (?, 'review', ?, 'closed', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
							id,
							crypto.randomUUID(),
							JSON.stringify(stored.prompt),
							JSON.stringify({ id: caller.actor.id }),
							JSON.stringify(UNSHARED),
							at,
							at,
							at,
							REVISION,
							Date.parse(at),
						);

						state.storage.sql.exec(
							"INSERT INTO entries (ask_id, seq, author, body, delivered_at, revision) VALUES (?, 1, 'human', ?, NULL, ?)",
							id,
							JSON.stringify({ author: "human", at, reply: stored.reply }),
							REVISION,
						);
					}
				});
			});

			// oxlint-disable-next-line no-await-in-loop -- each stored is tried in a space of its own, one after the other, as the writes of one are heavy
			const page = await list(caller, { query: "zanzibar" });

			// Nothing is found, though the stored text holds the word in each...
			expect(page.items, name).toEqual([]);
			// ...and every ask was decoded to learn that, so the search stops at the bound.
			expect(page.nextBefore, name).toMatch(/^\d+_.+$/);
			// oxlint-disable-next-line no-await-in-loop -- each stored is tried in a space of its own, one after the other, as the writes of one are heavy
			expect((await search(caller, { query: "zanzibar" })).message, name).toBe(
				"No asks match as far as one search reads, from the newest.",
			);
		}
	}, 60_000);

	// Twenty thousand asks are written into the store at once; reading them takes about a second.
	it("reads at most the newest twenty thousand asks, and says where it stopped", async () => {
		const caller = fresh();
		const oldest = await ask(caller, asking("Where did the cormorants nest?"));
		// Older than every ask written after it, which `populate` dates from a minute a row back.
		const long = "2020-01-01T00:00:00.000Z";
		await exec(
			caller,
			"UPDATE asks SET created_at = ?, updated_at = ?, sort_at = ? WHERE id = ?",
			long,
			long,
			Date.parse(long),
			oldest,
		);
		await populate(stubOf(caller), { open: 0, closed: SEARCH_READS_AT_MOST });
		const page = await list(caller, { query: "cormorants" });
		expect(page.items).toEqual([]);
		expect(page.nextBefore).toMatch(/^\d+_.+$/);
		const rest = await list(caller, { query: "cormorants", before: page.nextBefore ?? "" });
		expect(rest.items.map((each) => each.id)).toEqual([oldest]);
		const searched = await search(caller, { query: "cormorants" });
		expect(searched.asks).toEqual([]);
		expect(searched.message).toBe("No asks match as far as one search reads, from the newest.");
	}, 60_000);

	it("narrows to a project, and to open or closed asks", async () => {
		const caller = fresh();
		const open = await ask(caller, asking("Open in loopback?"));
		const closed = await ask(caller, asking("Closed in loopback?"));
		await replyTo(caller, closed, { outcome: "dismissed" });
		const elsewhere = await ask(caller, asking("Open elsewhere?", "orchard"));

		const ids = async (input: Parameters<typeof search>[1]) =>
			(await search(caller, input)).asks.map((each) => each.id).toSorted();

		expect(await ids({ project: "loopback" })).toEqual([open, closed].toSorted());
		expect(await ids({ open: true })).toEqual([open, elsewhere].toSorted());
		expect(await ids({ open: false })).toEqual([closed]);
		expect(await ids({ query: "open", project: "orchard" })).toEqual([elsewhere]);
		expect(await ids({ query: "elsewhere", open: false })).toEqual([]);
		expect(await ids({ query: "closed", open: false })).toEqual([closed]);
	});

	it("fills its limit with the asks it narrows to, however many better matches it leaves out", async () => {
		const caller = fresh();

		for (const index of [1, 2, 3]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await ask(caller, asking(`Deploy, deploy, deploy: deploy ${index}?`));
		}

		const closed = await ask(caller, asking("Did the deploy go out?"));
		await replyTo(caller, closed, { outcome: "dismissed" });
		const firstFound = await search(caller, { query: "deploy", open: false, limit: 1 });
		expect(firstFound.asks.map((each) => each.id)).toEqual([closed]);
	});

	// Four hundred calls fill the space, which under a full run's load can take past the default.
	it("lists a page without words for about a page of rows read, however many asks the space holds", async () => {
		const caller = fresh();
		// The open asks are the oldest, under every closed one, as asks left unanswered end up.
		const opened: Array<string> = [];

		for (let index = 0; index < 200; index++) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			opened.push(await ask(caller, asking(`Ask ${index}?`)));
		}

		for (const id of opened.slice(10)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await replyTo(caller, id, { outcome: "dismissed" });
		}

		/** The rows the statement listing the asks read. */
		const listing = async (input: Parameters<typeof search>[1]) => {
			const lines = await meter(caller, () => search(caller, { ...input, limit: 10 }));

			const read = lines.filter((line) =>
				/^\s*SELECT\b[\s\S]*\bFROM asks\s+WHERE revision\b/.test(line.sql),
			);

			expect(read).toHaveLength(1);

			return read[0]?.rowsRead ?? Infinity;
		};

		expect(await listing({})).toBeLessThanOrEqual(30);
		expect(await listing({ open: false })).toBeLessThanOrEqual(30);
		expect(await listing({ open: true })).toBeLessThanOrEqual(30);
		expect(await listing({ project: "loopback" })).toBeLessThanOrEqual(30);
		// Two hundred asks opened and 190 replied to, each a call into the store: 4 s in a full run.
	}, 20_000);

	it("holds to its limit, ten when not given", async () => {
		const caller = fresh();

		for (let index = 0; index < 12; index++) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await ask(caller, asking(`Question ${index}?`));
		}

		expect((await search(caller)).asks).toHaveLength(10);
		expect((await search(caller, { limit: 3 })).asks).toHaveLength(3);
		expect((await search(caller, { query: "question", limit: 11 })).asks).toHaveLength(11);
	});

	it("pages back through the inbox's history by cursor, leaving out archived asks a search finds", async () => {
		const caller = fresh();
		const ids: Array<string> = [];

		for (let index = 0; index < 5; index++) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const id = await ask(caller, asking(`Closed ${index}?`));
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await pause(5);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await replyTo(caller, id, { outcome: "dismissed" });
			ids.unshift(id);
		}

		await ask(caller, asking("Still open?"));

		const archived = await core().Asks_archive(caller, {
			id: ids[1] ?? "",
			owner: caller.actor.id,
		});

		expect(archived.status).toBe(200);
		const page = await list(caller, { open: false, limit: 2 });
		expect(page.items.map((each) => each.id)).toEqual([ids[0], ids[2]]);
		expect(page.nextBefore).toMatch(/^\d+_.+$/);
		const rest = await list(caller, { open: false, limit: 5, before: page.nextBefore ?? "" });
		expect(rest.items.map((each) => each.id)).toEqual(ids.slice(3));
		expect(rest).not.toHaveProperty("nextBefore");
		// A search finds the archived one, with the reader's own archive on it.
		const listedAsks = await list(caller, { project: "loopback", open: false, limit: 10 });
		expect(listedAsks.items.find((each) => each.id === ids[1])?.archivedAt).toEqual(
			expect.any(String),
		);
	});
});

const day = (at: string | undefined) =>
	new Date(at ?? "").toLocaleDateString("en-GB", {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
	});

describe("search_asks", () => {
	it("answers one line per ask, with what each came to or whose move it is", async () => {
		const caller = fresh();

		const action = await core().requestAction(
			caller,
			{ title: "Add STRIPE_KEY to the Loopback vault", project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (action.outcome !== "started") {
			throw new Error(action.outcome);
		}

		await pause(5);

		const question = await ask(caller, {
			questions: [
				{
					question: "Which database?",
					header: "Database",
					options: [{ label: "Postgres" }, { label: "D1" }],
				},
				{
					question: "Which region?",
					header: "Region",
					options: [{ label: "eu-west" }, { label: "us-east" }],
				},
			],
			project: "loopback",
		});

		await replyTo(caller, question, {
			outcome: "answered",
			version: 1,
			answers: [
				{ question: "Database", selected: ["Postgres"] },
				{ question: "Region", selected: ["eu-west"] },
			],
		});
		await pause(5);

		const review = await core().requestReview(
			caller,
			{
				title: "Billing copy",
				content: [{ type: "markdown", text: "Flat $20." }],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (review.outcome !== "started") {
			throw new Error(review.outcome);
		}

		const approved = await replyTo(caller, review.askId, { outcome: "approved", version: 1 });

		const answeredAt = (await core().Asks_read(caller, { id: question, owner: caller.actor.id }))
			.body;

		expect((await search(caller)).message).toBe(
			[
				"3 asks:",
				`${review.askId} · review · loopback · ${day(approved.closedAt)} · "Billing copy": approved`,
				`${question} · question · loopback · ${day("closedAt" in answeredAt ? answeredAt.closedAt : undefined)} · "Database and Region": Postgres; eu-west`,
				`${action.askId} · action · loopback · open, their move · "Add STRIPE_KEY to the Loopback vault"`,
			].join("\n"),
		);
	});

	it("says so when nothing matches", async () => {
		const caller = fresh();
		await ask(caller, asking("Anything?"));
		expect(await search(caller, { query: "nothing-like-it" })).toEqual({
			outcome: "found",
			asks: [],
			message: "No asks match.",
		});
	});
});

describe("read_ask", () => {
	it("reads a review in full: its header, what it shows, its thread, its open notes and whose move it is", async () => {
		const caller = fresh();

		const opened = await core().requestReview(
			caller,
			{
				title: "Billing copy",
				summary: "The pricing card.",
				content: [
					{
						type: "markdown",
						text: "A flat price of $20 a month.\n\nCancel any time.",
						filename: "copy.md",
					},
					{
						type: "code",
						code: "const LIMIT = 1_000_000;\n",
						language: "ts",
						filename: "src/plan.ts",
						startLine: 42,
					},
				],
				blocking: "The pricing page.",
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const id = opened.askId;
		await replyTo(caller, id, {
			outcome: "changes_requested",
			version: 1,
			comment: "Tighten it.",
			notes: [
				{ on: { block: 1, quote: "flat price of $20" }, text: "Make it $25." },
				{ on: { block: 2, lines: { start: 42, end: 42 } }, text: "Why a constant?" },
			],
		});
		const read = await core().readAsk(caller, { askId: id });

		if (read.outcome !== "read") {
			throw new Error(read.outcome);
		}

		expect(read.ask.id).toBe(id);
		const lines = read.message.split("\n");
		expect(lines[0]).toBe(`review "Billing copy" (${id}) · loopback · version 1`);
		expect(lines[1]).toMatch(/^Opened \d{1,2} [A-Z][a-z]{2}; open, your move\.$/);
		expect(read.message).toContain("Blocking: The pricing page.");
		expect(read.message).toContain("Summary:\nThe pricing card.");
		expect(read.message).toContain(
			"markdown 1, copy.md:\nA flat price of $20 a month.\n\nCancel any time.",
		);
		expect(read.message).toContain(
			"code 2, src/plan.ts from line 42:\n```ts\nconst LIMIT = 1_000_000;\n```",
		);
		expect(read.message).toMatch(
			/\n\d{1,2} [A-Z][a-z]{2} · They asked for changes on version 1, with notes n1 and n2\. Comment: Tighten it\.\n/,
		);
		expect(read.message).toContain(
			[
				"Open notes:",
				'n1 on copy.md "flat price of $20": Make it $25. Your move.',
				"n2 on src/plan.ts:42 `const LIMIT = 1_000_000;`: Why a constant? Your move.",
			].join("\n"),
		);
		expect(lines.at(-1)).toBe(
			`Next: update_ask (askId "${id}") with the next round, and done or a reply on n1 and n2.`,
		);
	});

	it("shows a closed review's notes with their text and no move, never as open: an approval's, and those a dismissal left", async () => {
		const caller = fresh();

		const review = async (title: string) => {
			const opened = await core().requestReview(
				caller,
				{
					title,
					content: [{ type: "markdown", text: "A flat price of $20 a month." }],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			);

			if (opened.outcome !== "started") {
				throw new Error(opened.outcome);
			}

			return opened.askId;
		};

		const note = { on: { block: 1, quote: "flat price" }, text: "Make it $25." };
		const approved = await review("Approved with a note");
		await replyTo(caller, approved, { outcome: "approved", version: 1, notes: [note] });
		const dismissed = await review("Dismissed with a note open");
		await replyTo(caller, dismissed, { outcome: "changes_requested", version: 1, notes: [note] });
		await replyTo(caller, dismissed, { outcome: "dismissed" });

		for (const id of [approved, dismissed]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const read = await core().readAsk(caller, { askId: id });

			if (read.outcome !== "read") {
				throw new Error(read.outcome);
			}

			expect(read.message, id).not.toContain("Open notes:");
			expect(read.message, id).not.toContain("Settled:");
			expect(read.message, id).not.toMatch(/Your move|Their move|Next:/);
			expect(read.message.split("\n").slice(-2), id).toEqual([
				"Notes:",
				'n1 on "flat price": Make it $25.',
			]);
		}
	});

	it("gives back an approval's notes in full once the review is closed, for an agent picking the thread up", async () => {
		const caller = fresh();

		const opened = await core().requestReview(
			caller,
			{
				title: "Billing copy",
				content: [
					{ type: "markdown", text: "A flat price of $20 a month.", filename: "copy.md" },
					{ type: "code", code: "const LIMIT = 1_000_000;\n", filename: "src/plan.ts" },
				],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		await replyTo(caller, opened.askId, {
			outcome: "approved",
			version: 1,
			comment: "Ship it.",
			notes: [
				{ on: { block: 1, quote: "$20 a month" }, text: "Say per seat." },
				{ on: { block: 2, lines: { start: 1, end: 1 } }, text: "Name the limit's unit." },
			],
		});
		const read = await core().readAsk(caller, { askId: opened.askId });

		if (read.outcome !== "read") {
			throw new Error(read.outcome);
		}

		expect(read.message).toMatch(/: approved\.\n/);
		expect(read.message).toContain(
			[
				"Notes:",
				'n1 on copy.md "$20 a month": Say per seat.',
				"n2 on src/plan.ts:1 `const LIMIT = 1_000_000;`: Name the limit's unit.",
			].join("\n"),
		);
		expect(read.message).not.toMatch(/Your move|Their move|Settled:|Next:/);
	});

	it("is refused for an ask the space doesn't hold, with 404", async () => {
		expect(await core().readAsk(fresh(), { askId: "missing" })).toEqual({
			outcome: "refused",
			status: 404,
			code: "not_found",
			message: 'No ask "missing".',
		});
	});
});

const AT = "2026-11-17T09:30:00.000Z";

const common = {
	version: 1,
	waiting: false,
	raisedBy: { id: "ada" },
	owner: "ada",
	audience: UNSHARED,
	permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
	project: "loopback",
	createdAt: "2026-11-16T08:00:00.000Z",
	updatedAt: AT,
} as const;

const human = (reply: Reply): Entry => ({ author: "human", reply, at: AT });

const closed = (thread: ReadonlyArray<Entry>, title = "Billing copy"): ReviewAsk => ({
	kind: "review",
	id: "k3f6q2ab",
	plan: false,
	status: "closed",
	closedAt: AT,
	prompt: { title, content: [{ type: "markdown", text: "Flat." }] },
	thread: [...thread],
	...common,
});

describe("renderSearch", () => {
	it("says a search stopped as far as it reads, whether it found any or not", () => {
		const approved = closed([human({ outcome: "approved", version: 1 })]);
		expect(renderSearch([approved], "2026-12-01T00:00:00.000Z", true)).toBe(
			'1 ask as far as one search reads, from the newest:\nk3f6q2ab · review · loopback · 17 Nov · "Billing copy": approved',
		);
		expect(renderSearch([], "2026-12-01T00:00:00.000Z", true)).toBe(
			"No asks match as far as one search reads, from the newest.",
		);
		expect(renderSearch([], "2026-12-01T00:00:00.000Z")).toBe("No asks match.");
	});

	it("dates a closed ask by when it closed, short, with its year only when it isn't this one", () => {
		const approved = closed([human({ outcome: "approved", version: 1 })]);
		expect(renderSearch([approved], "2026-12-01T00:00:00.000Z")).toBe(
			'1 ask:\nk3f6q2ab · review · loopback · 17 Nov · "Billing copy": approved',
		);
		expect(renderSearch([approved], "2027-01-02T00:00:00.000Z")).toBe(
			'1 ask:\nk3f6q2ab · review · loopback · 17 Nov 2026 · "Billing copy": approved',
		);
	});

	it("says in a few words what each closed ask came to, and shortens a long title", () => {
		const now = "2026-11-18T00:00:00.000Z";
		const outcome = (shown: Ask) => renderSearch([shown], now).split(": ").at(-1);
		expect(
			outcome(closed([human({ outcome: "changes_requested", version: 1, comment: "No." })])),
		).toBe("changes requested");
		expect(outcome(closed([human({ outcome: "dismissed" })]))).toBe("dismissed");
		expect(outcome(closed([{ author: "agent", closed: "Overtaken.", at: AT }]))).toBe("closed");

		const words: QuestionAsk = {
			kind: "question",
			id: "qa7mzdab",
			status: "closed",
			closedAt: AT,
			prompt: { questions: [{ question: "Which database?" }] },
			thread: [
				human({
					outcome: "answered",
					version: 1,
					answers: [
						{
							question: "1",
							selected: [],
							text: "Postgres, managed, in eu-west with a US replica for reads",
						},
					],
				}),
			],
			...common,
		};

		// Their words, when they chose nothing: over 40 characters, the first 20 and the last 15.
		expect(outcome(words)).toBe('"Postgres, managed, i…plica for reads"');
		const long = closed([human({ outcome: "approved", version: 1 })], "x".repeat(100));
		expect(renderSearch([long], now)).toContain(`"${"x".repeat(40)}…${"x".repeat(30)}"`);
	});

	it("says whose move an open ask is, and leaves out a project it doesn't have", () => {
		const { project: _, ...noProject } = common;

		const open: QuestionAsk = {
			kind: "question",
			id: "qa7mzdab",
			status: "awaiting_agent",
			prompt: { questions: [{ question: "Which database?" }] },
			thread: [human({ outcome: "follow_up", question: "Which one is cheaper?" })],
			...noProject,
		};

		expect(renderSearch([open], AT)).toBe(
			'1 ask:\nqa7mzdab · question · open, your move · "Which database?"',
		);
	});
});

/** The last line `read_ask` answers for a closed review: its last note. */
const noteOf = (shown: ReviewAsk) =>
	renderAsk(shown, "2026-11-18T00:00:00.000Z").split("\n").at(-1);

describe("renderAsk", () => {
	it("reads a question in full, its answers one line per turn", () => {
		const question: QuestionAsk = {
			kind: "question",
			id: "qa7mzdab",
			status: "closed",
			closedAt: AT,
			prompt: {
				context: "We need **one** store.",
				questions: [
					{
						question: "Which database?",
						header: "Database",
						options: [{ label: "Postgres", description: "Managed." }, { label: "D1" }],
						recommended: "Postgres",
					},
					{
						question: "Which regions?",
						options: [{ label: "eu-west" }, { label: "us-east" }],
						multiSelect: true,
					},
				],
			},
			thread: [
				human({ outcome: "follow_up", question: "What does the replica\ncost?" }),
				{ author: "agent", message: "About $20 a month.", at: AT },
				human({
					outcome: "answered",
					version: 1,
					answers: [
						{ question: "Database", selected: ["Postgres"] },
						{ question: "2", selected: ["eu-west", "us-east"], text: "US for reads" },
					],
					comment: "Go ahead.",
				}),
			],
			...common,
		};

		expect(renderAsk(question, "2026-11-18T00:00:00.000Z")).toBe(
			[
				'question "Database" (qa7mzdab) · loopback · version 1',
				"Opened 16 Nov; closed 17 Nov: Postgres; eu-west, us-east.",
				"",
				"Context:",
				"We need **one** store.",
				"",
				"Question 1, Database: Which database?",
				"- Postgres (your recommendation): Managed.",
				"- D1",
				"",
				"Question 2 (pick any): Which regions?",
				"- eu-west",
				"- us-east",
				"",
				"Thread:",
				"17 Nov · They asked back: What does the replica cost?",
				"17 Nov · You wrote: About $20 a month.",
				'17 Nov · They answered: Database: "Postgres" (your recommendation); Question 2: "eu-west", "us-east". They wrote: "US for reads"; Comment: Go ahead.',
			].join("\n"),
		);
	});

	it("names who wrote each turn someone the ask was shared with gave, on the thread and on its notes", () => {
		const bo = { id: "bo", name: "Bo" };
		const ada = { id: "ada", name: "Ada" };

		const review: ReviewAsk = {
			...closed([
				{
					author: "human",
					reply: {
						outcome: "changes_requested",
						version: 1,
						notes: [{ on: { block: 1, quote: "Flat." }, text: "Flat how?" }],
					},
					by: bo,
					at: AT,
				},
				{ author: "agent", notes: [{ id: "n1", reply: "Twenty a month." }], at: AT },
				{
					author: "human",
					reply: {
						outcome: "changes_requested",
						version: 1,
						replies: [{ note: "n1", text: "Fine by me." }],
					},
					by: ada,
					at: AT,
				},
				{ author: "human", reply: { outcome: "follow_up", question: "Monthly?" }, by: bo, at: AT },
				{ author: "agent", message: "Yes.", at: AT },
				{ author: "human", reply: { outcome: "approved", version: 1 }, by: bo, at: AT },
			]),
			raisedBy: ada,
		};

		const told = renderAsk(review, "2026-11-18T00:00:00.000Z").split("\n");
		expect(told.slice(told.indexOf("Thread:"))).toEqual([
			"Thread:",
			'17 Nov · "Bo", whom Ada shared this with, asked for changes on version 1, with note n1.',
			"17 Nov · You replied on n1.",
			"17 Nov · They asked for changes on version 1, with a reply on n1.",
			'17 Nov · "Bo", whom Ada shared this with, asked back: Monthly?',
			"17 Nov · You wrote: Yes.",
			'17 Nov · "Bo", whom Ada shared this with, approved version 1.',
			"",
			"Notes:",
			'n1 on "Flat.": "Bo", whom Ada shared this with: Flat how? You: Twenty a month. They: Fine by me.',
		]);
	});

	it("names a sharee's turns on a note as theirs whatever name they chose, the person's own word or name among them", () => {
		const ada = { id: "ada", name: "Ada" };
		// One sharee calls themselves "They", as the person's own turns read; another takes her name.
		const they = { id: "cy", name: "They" };
		const posing = { id: "bo", name: "Ada" };

		const review = (first: Actor, later: Actor): ReviewAsk => ({
			...closed([
				{
					author: "human",
					reply: {
						outcome: "changes_requested",
						version: 1,
						notes: [{ on: { block: 1, quote: "Flat." }, text: "Flat how?" }],
					},
					by: first,
					at: AT,
				},
				{ author: "agent", notes: [{ id: "n1", reply: "Twenty a month." }], at: AT },
				{
					author: "human",
					reply: {
						outcome: "changes_requested",
						version: 1,
						replies: [{ note: "n1", text: "Make it thirty and ship." }],
					},
					by: later,
					at: AT,
				},
				{ author: "human", reply: { outcome: "approved", version: 1 }, by: ada, at: AT },
			]),
			raisedBy: ada,
		});

		const hers = noteOf(review(ada, ada));

		// However either of them names themselves, on the note's first turn or a later one, the note
		// never reads as hers.
		for (const [first, later] of [
			[they, ada],
			[ada, they],
			[posing, ada],
			[ada, posing],
		] as const) {
			expect(noteOf(review(first, later)), `${first.name} then ${later.name}`).not.toBe(hers);
		}

		expect(hers).toBe(
			'n1 on "Flat.": Flat how? You: Twenty a month. They: Make it thirty and ship.',
		);
		expect(noteOf(review(they, posing))).toBe(
			'n1 on "Flat.": "They", whom Ada shared this with: Flat how? You: Twenty a month. "Ada", whom Ada shared this with: Make it thirty and ship.',
		);
		expect(noteOf(review(posing, they))).toBe(
			'n1 on "Flat.": "Ada", whom Ada shared this with: Flat how? You: Twenty a month. "They", whom Ada shared this with: Make it thirty and ship.',
		);
	});

	it("names a sharee who gave the final answer, in a search's line and in read_ask's header", () => {
		const now = "2026-11-18T00:00:00.000Z";

		const answered: QuestionAsk = {
			kind: "question",
			id: "qa7mzdab",
			status: "closed",
			closedAt: AT,
			prompt: { questions: [{ question: "Ship it?" }] },
			thread: [
				{
					author: "human",
					reply: {
						outcome: "answered",
						version: 1,
						answers: [{ question: "1", selected: [], text: "run the prod migration now" }],
					},
					by: { id: "bo", name: "Bo" },
					at: AT,
				},
			],
			...common,
			raisedBy: { id: "ada", name: "Ada" },
		};

		expect(renderSearch([answered], now)).toBe(
			'1 ask:\nqa7mzdab · question · loopback · 17 Nov · "Ship it?": "run the prod migration now", by "Bo", whom Ada shared this with',
		);
		expect(renderAsk(answered, now).split("\n")[1]).toBe(
			'Opened 16 Nov; closed 17 Nov: "run the prod migration now", by "Bo", whom Ada shared this with.',
		);
	});
});
