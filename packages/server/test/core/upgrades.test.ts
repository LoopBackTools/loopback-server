import {
	anchorProblem,
	foldNotes,
	plainText,
	upgradeAsk,
	upgradeEntry,
	upgradeReply,
} from "@loopbacktools/contract";
import * as Contract from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Effect, Schema } from "effect";
import r1 from "../../../contract/revisions/1.examples.json" with { type: "json" };
import r2 from "../../../contract/revisions/2.examples.json" with { type: "json" };
import r3 from "../../../contract/revisions/3.examples.json" with { type: "json" };
import { MAX_ASK_BYTES } from "../../src/core/domain/ask.ts";
import { describeReply } from "../../src/core/replies.ts";
import { BACKFILL_INBOX_ORDER } from "../../src/core/space/migrations.ts";
import type { CallEnvelope } from "../../src/core/space/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { listedIn, personClientFor, personStub, spaceClientFor, workspaceStub } from "./stores.ts";
import { ok } from "./answered.ts";

/**
 * Revision 4 reshaped questions: one ask holds several, and an answer answers each. What revisions 1
 * to 3 wrote is still read, upgraded by the contract's upgrades: each frozen question of theirs holds
 * its question in `questions[0]` and each answer answers question 1, and a space reads the rows it
 * stored then, and the calls older code still makes, the same way. That every frozen example then
 * decodes at the latest revision is the contract's own test (`packages/contract/test/schemas.test.ts`).
 * See docs/versioned-messages.md and docs/agent-tools.md, "Revision 4 and what's stored".
 */

type Message = Record<string, unknown>;

const EXAMPLES: Readonly<Record<number, Readonly<Record<string, readonly unknown[]>>>> = {
	1: r1,
	2: r2,
	3: r3,
};

/** Every question ask a frozen message holds, as it was frozen. */
const questionsIn = (value: unknown): Message[] => {
	if (Array.isArray(value)) return value.flatMap(questionsIn);
	if (typeof value !== "object" || value === null) return [];
	const record = value as Message;
	const here = record["kind"] === "question" && "prompt" in record ? [record] : [];
	return [...here, ...Object.values(record).flatMap(questionsIn)];
};

/** Every `answered` reply a frozen message holds, as it was frozen. */
const answersIn = (value: unknown): Message[] => {
	if (Array.isArray(value)) return value.flatMap(answersIn);
	if (typeof value !== "object" || value === null) return [];
	const record = value as Message;
	const here = record["outcome"] === "answered" ? [record] : [];
	return [...here, ...Object.values(record).flatMap(answersIn)];
};

describe("the frozen examples of revisions 1 to 3", () => {
	it("hold questions, and answers to them, to upgrade", () => {
		const all = Object.values(EXAMPLES).flatMap((examples) => Object.values(examples));
		expect(all.flatMap(questionsIn).length).toBeGreaterThan(0);
		for (const examples of Object.values(EXAMPLES)) {
			expect(Object.values(examples).flatMap(answersIn).length).toBeGreaterThan(0);
		}
	});
});

describe.each([1, 2, 3])("revision %i's frozen examples", (revision) => {
	const examples = EXAMPLES[revision] ?? {};

	it("hold each question's question in questions[0], its choices and context kept", () => {
		for (const question of Object.values(examples).flatMap(questionsIn)) {
			const before = question["prompt"] as {
				readonly question: string;
				readonly options: readonly unknown[];
				readonly multiple: boolean;
				readonly context?: string;
			};
			const after = upgradeAsk(question, revision) as Message;
			expect(after["version"]).toBe(1);
			expect(after["prompt"]).toEqual({
				questions: [
					{
						question: before.question,
						...(before.options.length === 0 ? {} : { options: before.options }),
						...(before.multiple ? { multiSelect: true } : {}),
					},
				],
				...(before.context === undefined ? {} : { context: before.context }),
			});
		}
	});

	it("hold each answer as the answer to question 1, of version 1", () => {
		for (const answer of Object.values(examples).flatMap(answersIn)) {
			expect(upgradeReply(answer, revision)).toEqual({
				outcome: "answered",
				version: 1,
				answers: [
					{
						question: "1",
						selected: answer["selected"],
						...(answer["text"] === undefined ? {} : { text: answer["text"] }),
					},
				],
			});
		}
	});
});

/** Every review a frozen message holds, as it was frozen. */
const reviewsIn = (value: unknown): Message[] => {
	if (Array.isArray(value)) return value.flatMap(reviewsIn);
	if (typeof value !== "object" || value === null) return [];
	const record = value as Message;
	const here = record["kind"] === "review" && "prompt" in record ? [record] : [];
	return [...here, ...Object.values(record).flatMap(reviewsIn)];
};

describe("the frozen review of revision 1", () => {
	it("revises no other review, and its request for changes is a comment on its first version", () => {
		const review = reviewsIn(r1).find((found) => "revises" in found);
		if (review === undefined) throw new Error("No frozen review revises another.");
		const upgraded = upgradeAsk(review, 1) as Message;
		expect(upgraded).not.toHaveProperty("revises");
		expect(upgraded["thread"]).toContainEqual(
			expect.objectContaining({
				reply: { outcome: "changes_requested", version: 1, comment: "Shorter headline." },
			}),
		);
	});
});

/** A moment of the stored asks below, `minute` minutes past 09:00. */
const T = (minute: number) => `2026-11-01T09:${String(minute).padStart(2, "0")}:00.000Z`;

/** Every briefing a frozen message holds, as it was frozen. */
const briefingsIn = (value: unknown): Message[] => {
	if (Array.isArray(value)) return value.flatMap(briefingsIn);
	if (typeof value !== "object" || value === null) return [];
	const record = value as Message;
	const here = record["kind"] === "briefing" && "prompt" in record ? [record] : [];
	return [...here, ...Object.values(record).flatMap(briefingsIn)];
};

interface FrozenPoint {
	readonly id: string;
	readonly title: string;
	readonly detail?: string;
}

/** Every point of a frozen briefing, the sub-points the agent added while answering included. */
const pointsOf = (briefing: Message): FrozenPoint[] => {
	const prompt = briefing["prompt"] as {
		readonly sections: readonly { readonly points: readonly FrozenPoint[] }[];
	};
	const thread = (briefing["thread"] ?? []) as readonly { readonly points?: FrozenPoint[] }[];
	return [
		...prompt.sections.flatMap((section) => section.points),
		...thread.flatMap((entry) => entry.points ?? []),
	];
};

/** An upgraded ask as the latest revision decodes it. */
const decoded = (ask: unknown) => Schema.decodeUnknownSync(Contract.Ask)(ask);

/** The one block of a review, and its notes as its thread leaves them. */
const reviewed = (ask: unknown) => {
	const review = decoded(ask);
	if (review.kind !== "review") throw new Error(`It reads as a ${review.kind}.`);
	return { review, block: review.prompt.content[0], tree: foldNotes(review.thread) };
};

describe("the frozen briefings of revisions 1 to 3", () => {
	const frozen = [1, 2, 3].flatMap((revision) =>
		briefingsIn(EXAMPLES[revision]).map((briefing) => ({ revision, briefing })),
	);

	it("are there to upgrade", () => {
		expect(frozen.length).toBeGreaterThan(0);
	});

	it("read as closed reviews of one markdown block holding every point's title", () => {
		for (const { revision, briefing } of frozen) {
			const { review, block } = reviewed(upgradeAsk(briefing, revision));
			const prompt = briefing["prompt"] as { readonly title: string; readonly summary?: string };
			expect(review).toMatchObject({
				status: "closed",
				version: 1,
				prompt: { title: prompt.title, summary: prompt.summary },
				closedAt: briefing["closedAt"] ?? briefing["updatedAt"],
			});
			expect(review.prompt.content).toHaveLength(1);
			if (block?.type !== "markdown") throw new Error("Its block isn't markdown.");
			for (const point of pointsOf(briefing)) {
				expect(block.text).toContain(`**${point.id}. ${point.title}**`);
				expect(block.text).toContain(point.detail ?? "");
			}
		}
	});

	it("hold each reply on a point as a note quoting the point's title, and the answer as a reply on it", () => {
		const briefing = frozen.find(({ briefing }) => briefing["id"] === "ask_b1");
		if (briefing === undefined) throw new Error("No frozen briefing ask_b1.");
		const { review, block, tree } = reviewed(upgradeAsk(briefing.briefing, briefing.revision));
		expect(review.thread).toEqual([
			{
				author: "human",
				reply: {
					outcome: "changes_requested",
					version: 1,
					notes: [
						{ on: { block: 1, quote: "Spaces update within five minutes" }, text: "Why five?" },
					],
				},
				at: "2026-10-30T13:01:00.000Z",
			},
			{
				author: "agent",
				notes: [{ id: "n1", reply: "That is Cloudflare's default delay." }],
				at: "2026-10-30T13:02:00.000Z",
			},
		]);
		expect(tree.notes.map((note) => [note.id, note.state])).toEqual([["n1", "with_person"]]);
		if (block === undefined) throw new Error("No block.");
		for (const note of tree.notes) expect(anchorProblem(block, note.on)).toBeNull();
		// What a point showed beside its detail follows it, as markdown.
		expect(block).toEqual({
			type: "markdown",
			text: [
				"## Build",
				"**1. Vite builds the app**",
				"Into dist.",
				"```\nvite build\n```",
				"**2. Wrangler uploads it**",
				"**3. Spaces update within five minutes**",
				"**3.1. It can be configured**",
			].join("\n\n"),
		});
	});
});

describe("the agent's answer from before revision 4", () => {
	it("holds what it showed beside it as markdown after its message, as the frozen review of revision 1 has it", () => {
		const review = reviewsIn(r1).find((found) => found["id"] === "ask_r1");
		if (review === undefined) throw new Error("No frozen review ask_r1.");
		expect((upgradeAsk(review, 1) as { readonly thread: unknown[] }).thread[1]).toEqual({
			author: "agent",
			message: "Shortened.\n\nNow six words.",
			at: "2026-10-30T11:02:00.000Z",
		});
	});

	it("fences code and a diff by more backticks than they hold, and leaves out an image", () => {
		expect(
			upgradeEntry(
				{
					author: "agent",
					answer: "Here.",
					content: [
						{ type: "code", code: "a ``` b", language: "ts" },
						{ type: "diff", diff: "-a\n+b" },
						{ type: "image", uploadId: "u1" },
					],
					at: T(1),
				},
				3,
			),
		).toEqual({
			author: "agent",
			message: "Here.\n\n````ts\na ``` b\n````\n\n```diff\n-a\n+b\n```",
			at: T(1),
		});
	});
});

/**
 * A briefing as revision 3 wrote it: the person resolves point 1 and asks on point 2, the agent
 * answers point 2 with a sub-point, the person asks on that, the agent answers, and the person
 * resolves point 2, which resolves 2.1 beneath it, and point 3.
 */
const storage = {
	kind: "briefing",
	id: "b7d2x4ab",
	status: "closed",
	waiting: false,
	project: "loopback",
	prompt: {
		title: "Where things are kept",
		summary: "Three stores, one each.",
		sections: [
			{
				title: "Databases",
				points: [
					{ id: "1", title: "Sessions move to D1", detail: "One table, keyed by space." },
					{ id: "2", title: "R2 keeps `images`" },
				],
			},
			{ points: [{ id: "3", title: "KV keeps nothing" }] },
		],
	},
	thread: [
		{
			author: "human",
			reply: {
				outcome: "responded",
				points: [
					{ point: "1", resolved: true },
					{ point: "2", text: "Which bucket?" },
				],
			},
			by: { id: "owner" },
			at: T(1),
		},
		{
			author: "agent",
			answer: "The uploads bucket.",
			point: "2",
			points: [{ id: "2.1", title: "Its name is set per deployment", detail: "In its config." }],
			at: T(2),
		},
		{
			author: "human",
			reply: { outcome: "responded", points: [{ point: "2.1", text: "Where, exactly?" }] },
			at: T(3),
		},
		{ author: "agent", answer: "In cloudflare.config.ts.", point: "2.1", at: T(4) },
		{
			author: "human",
			reply: {
				outcome: "responded",
				points: [
					{ point: "2", resolved: true },
					{ point: "3", resolved: true },
				],
			},
			at: T(5),
		},
	],
	createdAt: T(0),
	updatedAt: T(5),
	closedAt: T(5),
};

describe("a briefing from before revision 4", () => {
	it("holds its first reply on point 2 as note n1, quoting point 2's title", () => {
		const { review, block, tree } = reviewed(upgradeAsk(storage, 3));
		expect(review.thread[0]).toEqual({
			author: "human",
			reply: {
				outcome: "changes_requested",
				version: 1,
				notes: [{ on: { block: 1, quote: "R2 keeps `images`" }, text: "Which bucket?" }],
			},
			by: { id: "owner" },
			at: T(1),
		});
		expect(tree.notes[0]).toMatchObject({
			id: "n1",
			version: 1,
			on: { block: 1, quote: "R2 keeps `images`" },
		});
		if (block === undefined) throw new Error("No block.");
		for (const note of tree.notes) expect(anchorProblem(block, note.on)).toBeNull();
	});

	it.each([
		["a tag-like generic", "Return Promise<void> from the handler"],
		["a generic beside code", "Use Array<T> here, not `Array<T>`"],
		["a link", "See [the docs](https://x.y)"],
		["an image", "![img](x.png) shows it"],
		["an entity", "Escape &amp; entities"],
		["a backslash before a tag", "Match \\<T>, not <T>"],
	])("shows a title holding %s as written, and its note's quote fits the block", (_, title) => {
		const { block, tree } = reviewed(
			upgradeAsk(
				{
					...storage,
					prompt: { title: "Titles", sections: [{ points: [{ id: "1", title }] }] },
					thread: [
						{
							author: "human",
							reply: { outcome: "responded", points: [{ point: "1", text: "Why?" }] },
							at: T(1),
						},
					],
				},
				3,
			),
		);
		if (block?.type !== "markdown") throw new Error("Its block isn't markdown.");
		expect(tree.notes.map((note) => note.on)).toEqual([{ block: 1, quote: title }]);
		expect(anchorProblem(block, { block: 1, quote: title })).toBeNull();
		// The person reads it as the agent wrote it: only code spans lose their backticks.
		expect(plainText(block.text)).toBe(`1. ${title.replaceAll("`", "")}`);
	});

	it("lists its sections and points in one markdown block, sub-points beneath their parent", () => {
		const { block } = reviewed(upgradeAsk(storage, 3));
		expect(block).toEqual({
			type: "markdown",
			text: [
				"## Databases",
				"**1. Sessions move to D1**",
				"One table, keyed by space.",
				"**2. R2 keeps `images`**",
				"**2.1. Its name is set per deployment**",
				"In its config.",
				"**3. KV keeps nothing**",
			].join("\n\n"),
		});
	});

	it("holds the agent's answers as replies on their notes, and a resolve as resolving them all", () => {
		const { review, tree } = reviewed(upgradeAsk(storage, 3));
		expect(review.thread.slice(1)).toEqual([
			{ author: "agent", notes: [{ id: "n1", reply: "The uploads bucket." }], at: T(2) },
			{
				author: "human",
				reply: {
					outcome: "changes_requested",
					version: 1,
					notes: [
						{ on: { block: 1, quote: "Its name is set per deployment" }, text: "Where, exactly?" },
					],
				},
				at: T(3),
			},
			{ author: "agent", notes: [{ id: "n2", reply: "In cloudflare.config.ts." }], at: T(4) },
			{
				author: "human",
				reply: {
					outcome: "changes_requested",
					version: 1,
					replies: [
						{ note: "n1", resolved: true },
						{ note: "n2", resolved: true },
					],
				},
				at: T(5),
			},
		]);
		expect(tree.notes.map((note) => [note.id, note.state])).toEqual([
			["n1", "done"],
			["n2", "done"],
		]);
	});

	it("resolves a note made in the same reply that resolves its point", () => {
		const { tree } = reviewed(
			upgradeAsk(
				{
					...storage,
					thread: [
						{
							author: "human",
							reply: {
								outcome: "responded",
								points: [{ point: "3", text: "Good.", resolved: true }],
							},
							at: T(1),
						},
					],
				},
				3,
			),
		);
		expect(tree.notes.map((note) => [note.id, note.state, note.on.quote])).toEqual([
			["n1", "done", "KV keeps nothing"],
		]);
	});

	it("comes up closed while it was open, closed when it was last updated", () => {
		const open = { ...storage, status: "awaiting_agent", closedAt: undefined, thread: [] };
		const { review } = reviewed(upgradeAsk(open, 3));
		expect(review).toMatchObject({ status: "closed", closedAt: T(5), thread: [] });
	});
});

describe("upgradeReply", () => {
	it("leaves every reply that isn't an answer or a verdict as it was", () => {
		const replies = [
			{ outcome: "follow_up", question: "Why?" },
			{ outcome: "dismissed" },
			{ outcome: "responded", points: [{ point: "1", resolved: true }] },
		];
		for (const revision of [1, 2, 3]) {
			for (const reply of replies) expect(upgradeReply(reply, revision)).toBe(reply);
		}
	});

	it("puts a verdict from before revision 4 on the review's first version, its words a comment", () => {
		for (const revision of [1, 2, 3]) {
			expect(upgradeReply({ outcome: "approved", note: "Ship it." }, revision)).toEqual({
				outcome: "approved",
				version: 1,
				comment: "Ship it.",
			});
			expect(upgradeReply({ outcome: "approved" }, revision)).toEqual({
				outcome: "approved",
				version: 1,
			});
			expect(
				upgradeReply({ outcome: "changes_requested", feedback: "Shorter." }, revision),
			).toEqual({ outcome: "changes_requested", version: 1, comment: "Shorter." });
		}
	});

	it("leaves a verdict written at revision 4 as it was", () => {
		const verdict = { outcome: "changes_requested", version: 2, comment: "Shorter." };
		expect(upgradeReply(verdict, 4)).toBe(verdict);
	});

	it("leaves an answer written at revision 4 as it was", () => {
		const answer = {
			outcome: "answered",
			version: 2,
			answers: [{ question: "Database", selected: ["D1"] }],
		};
		expect(upgradeReply(answer, 4)).toBe(answer);
	});
});

const OWNER = { id: "owner" };

/**
 * A workspace of its own: its store, which holds the asks from before people had stores of their
 * own, as revision 3's were kept, read by the owner, who replies there; and the owner's.
 */
const fresh = () => {
	const name = crypto.randomUUID();
	return {
		stub: () => workspaceStub(name),
		space: spaceClientFor(name, { id: OWNER.id, groups: [] }),
		person: () => personStub(name, OWNER.id),
		own: personClientFor(name, OWNER.id),
		name,
	};
};

/** What a Worker on `revision` sends the owner's store in the workspace `space` with each call. */
const envelopeAt = (revision: number, space: string): CallEnvelope => ({
	revision,
	reader: { id: OWNER.id, groups: [] },
	store: { space, person: OWNER.id },
});

/** Runs SQL against a space's storage, as code of an older revision left it. */
const exec = (stub: DurableObjectStub, query: string, ...bindings: unknown[]) =>
	Effect.promise(() =>
		runInDurableObject(stub, (_, state) => state.storage.sql.exec(query, ...bindings).toArray()),
	);

/** A question as revision 3 stored it, open, with no thread. */
const storeRevision3Question = (stub: DurableObjectStub, id: string) =>
	exec(
		stub,
		`INSERT INTO asks (id, kind, key, status, prompt, project, created_at, updated_at, last_waited_at, revision)
		VALUES (?, 'question', 'k', 'awaiting_human', ?, 'loopback', ?, ?, ?, 3)`,
		id,
		JSON.stringify({
			question: "Which database should the cache use?",
			options: [{ label: "KV" }, { label: "D1" }],
			multiple: false,
			context: "Reads outnumber writes.",
		}),
		"2026-11-01T09:00:00.000Z",
		"2026-11-01T09:00:00.000Z",
		"2026-11-01T09:00:00.000Z",
	);

describe("a space's stored rows from revision 3", () => {
	it.live("read as revision 4: the question in questions[0], its answer to question 1", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			yield* listedIn(space);
			yield* storeRevision3Question(stub(), "old-q");
			yield* exec(
				stub(),
				`INSERT INTO entries (ask_id, seq, author, body, revision) VALUES ('old-q', 1, 'human', ?, 3)`,
				JSON.stringify({
					author: "human",
					reply: { outcome: "answered", selected: ["D1"], text: "Keep it simple." },
					at: "2026-11-01T09:01:00.000Z",
				}),
			);
			yield* exec(
				stub(),
				"UPDATE asks SET status = 'closed', closed_at = ? WHERE id = 'old-q'",
				"2026-11-01T09:01:00.000Z",
			);
			const ask = yield* space.get("old-q");
			expect(ask).toMatchObject({
				kind: "question",
				version: 1,
				prompt: {
					questions: [
						{
							question: "Which database should the cache use?",
							options: [{ label: "KV" }, { label: "D1" }],
						},
					],
					context: "Reads outnumber writes.",
				},
				thread: [
					{
						author: "human",
						reply: {
							outcome: "answered",
							version: 1,
							answers: [{ question: "1", selected: ["D1"], text: "Keep it simple." }],
						},
					},
				],
			});
			expect(describeReply(ask, 1)).toBe(
				'Answered: question "Which database should the cache use?" (old-q).\nQuestion 1: "D1". They wrote: "Keep it simple."',
			);
		}),
	);

	it.live("read the agent's answer to what the person asked back as its message", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			yield* listedIn(space);
			yield* storeRevision3Question(stub(), "asked-q");
			for (const [seq, author, entry] of [
				[1, "human", { author: "human", reply: { outcome: "follow_up", question: "Why KV?" } }],
				[2, "agent", { author: "agent", answer: "Reads outnumber writes." }],
			] as const) {
				yield* exec(
					stub(),
					`INSERT INTO entries (ask_id, seq, author, body, revision) VALUES ('asked-q', ?, ?, ?, 3)`,
					seq,
					author,
					JSON.stringify({ ...entry, at: "2026-11-01T09:01:00.000Z" }),
				);
			}
			const ask = yield* space.get("asked-q");
			expect(ask.thread[1]).toEqual({
				author: "agent",
				message: "Reads outnumber writes.",
				at: "2026-11-01T09:01:00.000Z",
			});
		}),
	);

	it.live("read as revision 4 still once a revision 4 reply has stamped the ask", () =>
		Effect.gen(function* () {
			const { stub, space } = fresh();
			yield* listedIn(space);
			yield* storeRevision3Question(stub(), "open-q");
			const closed = yield* space.reply(
				"open-q",
				{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["KV"] }] },
				OWNER,
			);
			expect(closed.status).toBe("closed");
			// The ask is stamped with the reply's revision, and its prompt is as revision 3 wrote it.
			expect(yield* exec(stub(), "SELECT revision FROM asks WHERE id = 'open-q'")).toEqual([
				{ revision: Contract.REVISION },
			]);
			const ask = yield* space.get("open-q");
			expect(ask.kind === "question" && ask.prompt.questions[0]?.question).toBe(
				"Which database should the cache use?",
			);
			expect((yield* listedIn(space)).recent.map((recent) => recent.id)).toEqual(["open-q"]);
		}),
	);
});

describe("a space's stored review from revision 3", () => {
	it.live(
		"reads as revision 4: revising no other, its request for changes a comment on round 1",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				yield* listedIn(space);
				yield* exec(
					stub(),
					`INSERT INTO asks (id, kind, key, status, prompt, project, revises, created_at, updated_at, closed_at, last_waited_at, revision)
				VALUES ('old-r', 'review', 'k', 'closed', ?, 'loopback', 'older', ?, ?, ?, ?, 3)`,
					JSON.stringify({
						title: "Tagline",
						content: [{ type: "markdown", text: "Ask anything." }],
					}),
					"2026-11-01T09:00:00.000Z",
					"2026-11-01T09:01:00.000Z",
					"2026-11-01T09:01:00.000Z",
					"2026-11-01T09:00:00.000Z",
				);
				yield* exec(
					stub(),
					`INSERT INTO entries (ask_id, seq, author, body, revision) VALUES ('old-r', 1, 'human', ?, 3)`,
					JSON.stringify({
						author: "human",
						reply: { outcome: "changes_requested", feedback: "Warmer." },
						at: "2026-11-01T09:01:00.000Z",
					}),
				);
				const ask = yield* space.get("old-r");
				expect(ask).not.toHaveProperty("revises");
				expect(ask).toMatchObject({
					kind: "review",
					version: 1,
					thread: [{ reply: { outcome: "changes_requested", version: 1, comment: "Warmer." } }],
				});
				expect(describeReply(ask, 1)).toBe(
					[
						'Changes requested: review "Tagline" (old-r), round 1.',
						"Comment: Warmer.",
						'Next: update_ask (askId "old-r") with the next round.',
					].join("\n"),
				);
			}),
	);
});

/**
 * A briefing as revision 3 stored it, at `status`, with the first `turns` of `storage`'s thread.
 */
const storeRevision3Briefing = (stub: DurableObjectStub, id: string, status: string, turns = 2) =>
	Effect.gen(function* () {
		yield* exec(
			stub,
			`INSERT INTO asks (id, kind, key, status, prompt, project, created_at, updated_at, closed_at, last_waited_at, revision)
			VALUES (?, 'briefing', 'k', ?, ?, 'loopback', ?, ?, ?, ?, 3)`,
			id,
			status,
			JSON.stringify(storage.prompt),
			T(0),
			T(2),
			status === "closed" ? T(2) : null,
			T(2),
		);
		// In the inbox's order, as migration 0009 put every ask kept before it.
		yield* exec(stub, BACKFILL_INBOX_ORDER);
		for (const [index, entry] of storage.thread.slice(0, turns).entries()) {
			yield* exec(
				stub,
				`INSERT INTO entries (ask_id, seq, author, body, revision) VALUES (?, ?, ?, ?, 3)`,
				id,
				index + 1,
				entry.author,
				JSON.stringify(entry),
			);
		}
	});

describe("a space's stored briefing from revision 3", () => {
	it.live(
		"reads as a closed review, its replies notes and the agent's answers replies on them",
		() =>
			Effect.gen(function* () {
				const { stub, space } = fresh();
				yield* listedIn(space);
				yield* storeRevision3Briefing(stub(), "old-b", "closed");
				const ask = yield* space.get("old-b");
				expect(ask).toMatchObject({
					kind: "review",
					status: "closed",
					version: 1,
					closedAt: T(2),
					prompt: { title: "Where things are kept", summary: "Three stores, one each." },
					thread: [
						{
							author: "human",
							reply: {
								outcome: "changes_requested",
								version: 1,
								notes: [{ on: { block: 1, quote: "R2 keeps `images`" }, text: "Which bucket?" }],
							},
						},
						{ author: "agent", notes: [{ id: "n1", reply: "The uploads bucket." }] },
					],
				});
				expect(ask.kind === "review" && ask.prompt.content).toEqual([
					{
						type: "markdown",
						text: expect.stringContaining("**2.1. Its name is set per deployment**"),
					},
				]);
				expect((yield* listedIn(space)).recent.map((recent) => recent.id)).toEqual(["old-b"]);
			}),
	);

	it.live(
		"left open by revision 3, is closed by the space's migration, and listed among the closed as the review it reads as",
		() =>
			Effect.gen(function* () {
				// In the owner's store, which a search reads.
				const { person: stub, own: space } = fresh();
				yield* listedIn(space);
				yield* storeRevision3Briefing(stub(), "kept-b", "awaiting_agent");
				// As a space on revision 3 kept it: none of the migrations from the one that closes such
				// asks on have run. Those after it, if any, must run again just as well.
				const [closing] = yield* exec(
					stub(),
					"SELECT migration_id AS id FROM effect_sql_migrations WHERE name = 'close_asks_read_as_closed'",
				);
				expect(closing).toBeDefined();
				yield* exec(
					stub(),
					"DELETE FROM effect_sql_migrations WHERE migration_id >= ?",
					closing?.["id"],
				);
				yield* Effect.promise(() => evictDurableObject(stub()));
				const { open, recent } = yield* listedIn(space);
				expect(open).toEqual([]);
				expect(recent.map((ask) => [ask.id, ask.kind, ask.status, ask.closedAt])).toEqual([
					["kept-b", "review", "closed", T(2)],
				]);
				expect((yield* space.page("recent", null, 10)).items.map((ask) => ask.id)).toEqual([
					"kept-b",
				]);
				expect(
					(yield* space.search({ open: false, limit: 10 })).items.map((ask) => ask.id),
				).toEqual(["kept-b"]);
				// Indexed when the migrations ran again, as every ask kept before search is.
				expect(
					(yield* space.search({ query: "where things are kept", limit: 10 })).items.map(
						(ask) => ask.id,
					),
				).toEqual(["kept-b"]);
				expect(
					yield* exec(
						stub(),
						"SELECT status, closed_at AS closedAt, revision FROM asks WHERE id = 'kept-b'",
					),
				).toEqual([{ status: "closed", closedAt: T(2), revision: 3 }]);
			}),
	);

	it.live(
		"left open by revision 3 with notes on it, reads after the upgrade with none open or owed, as the agent's close settles them",
		() =>
			Effect.gen(function* () {
				// In the owner's store, where its agent reads it.
				const { person: stub, own: space, name } = fresh();
				yield* listedIn(space);
				// n1 is with the person, the agent having answered it, and n2 with the agent.
				yield* storeRevision3Briefing(stub(), "owed-b", "awaiting_agent", 3);
				expect(foldNotes((yield* space.get("owed-b")).thread)).toMatchObject({
					owed: ["n2"],
					open: ["n1", "n2"],
				});
				// As at the upgrade: the migrations from the one that closes such asks on run again.
				const upgrade = Effect.gen(function* () {
					const [closing] = yield* exec(
						stub(),
						"SELECT migration_id AS id FROM effect_sql_migrations WHERE name = 'close_asks_read_as_closed'",
					);
					yield* exec(
						stub(),
						"DELETE FROM effect_sql_migrations WHERE migration_id >= ?",
						closing?.["id"],
					);
					yield* Effect.promise(() => evictDurableObject(stub()));
				});
				yield* upgrade;
				const closed = yield* space.get("owed-b");
				expect(closed).toMatchObject({ kind: "review", status: "closed", closedAt: T(2) });
				expect(closed.thread.at(-1)).toEqual({
					author: "agent",
					closed: "Closed by the upgrade: briefings are reviews now.",
					at: T(2),
				});
				expect(foldNotes(closed.thread)).toMatchObject({ owed: [], open: [] });
				const read = yield* Effect.promise(async () =>
					core().readAsk(callerFor(OWNER.id, name), { askId: "owed-b" }),
				);
				if (read.outcome !== "read") throw new Error(read.outcome);
				expect(read.message).not.toContain("Open notes:");
				expect(read.message).toContain('Notes:\nn1 on "R2 keeps `images`": Which bucket?');
				// Run again, the migration finds nothing open, and closes it no second time.
				yield* upgrade;
				expect((yield* space.get("owed-b")).thread).toHaveLength(4);
			}),
	);

	it.live("comes up closed while it was open, and takes no reply and no move", () =>
		Effect.gen(function* () {
			// In the owner's store, where an agent's move can reach it.
			const { person: stub, own: space } = fresh();
			yield* listedIn(space);
			yield* storeRevision3Briefing(stub(), "open-b", "awaiting_human");
			expect(yield* space.get("open-b")).toMatchObject({
				kind: "review",
				status: "closed",
				closedAt: T(2),
			});
			expect((yield* listedIn(space)).open).toEqual([]);
			const replied = yield* Effect.flip(
				space.reply("open-b", { outcome: "approved", version: 1 }, OWNER),
			);
			expect(replied._tag).toBe("AskClosed");
			const moved = yield* Effect.flip(space.update({ askId: "open-b", message: "More." }));
			expect(moved._tag).toBe("AskClosed");
			expect((yield* space.get("open-b")).thread).toHaveLength(2);
		}),
	);

	it.live(
		"reads the same through the core's binding, as an edge reads it, and takes nothing there",
		() =>
			Effect.gen(function* () {
				// In the owner's store, where an agent's move can reach it.
				const { person: stub, own, name } = fresh();
				yield* listedIn(own);
				yield* storeRevision3Briefing(stub(), "edge-b", "awaiting_agent");
				const person = callerFor(OWNER.id, name);
				const read = yield* Effect.promise(async () =>
					core().Asks_read(person, { id: "edge-b", owner: OWNER.id }),
				);
				expect(read.status).toBe(200);
				const { review, tree } = reviewed(read.body);
				expect(review).toMatchObject({ id: "edge-b", status: "closed", closedAt: T(2) });
				expect(tree.notes.map((note) => [note.id, note.state, note.on.quote])).toEqual([
					["n1", "with_person", "R2 keeps `images`"],
				]);
				const snapshot = ok(yield* Effect.promise(async () => core().Snapshots_read(person, {})));
				expect(snapshot.body.open).toEqual([]);
				const replied = yield* Effect.promise(async () =>
					core().Asks_reply(person, {
						id: "edge-b",
						owner: OWNER.id,
						reply: { outcome: "approved", version: 1 },
					}),
				);
				expect(replied).toMatchObject({ status: 409, body: { code: "ask.closed" } });
				const moved = yield* Effect.promise(async () =>
					core().updateAsk(person, { askId: "edge-b", message: "More." }),
				);
				expect(moved).toMatchObject({ outcome: "refused", status: 409, code: "ask.closed" });
			}),
	);
});

describe("a space called by a Worker still on revision 3", () => {
	const revision3 = (space: string) => envelopeAt(3, space);

	it.live("takes its approval of a review as one on the review's first version", () =>
		Effect.gen(function* () {
			const { person: stub, own: space, name } = fresh();
			const review = yield* space.open({
				actor: OWNER,
				kind: "review",
				input: {
					title: "Tagline",
					content: [{ type: "markdown", text: "Ask anything." }],
					project: "loopback",
				},
			});
			yield* Effect.promise((): Promise<unknown> =>
				stub().call(
					"reply",
					[review.id, { outcome: "approved", note: "Ship it." }, OWNER],
					revision3(name),
				),
			);
			expect(yield* space.get(review.id)).toMatchObject({
				status: "closed",
				thread: [{ reply: { outcome: "approved", version: 1, comment: "Ship it." } }],
			});
		}),
	);

	it.live("opens its question as revision 4, and takes its answer to it", () =>
		Effect.gen(function* () {
			const { person: stub, own: space, name } = fresh();
			const opened = yield* Effect.promise((): Promise<unknown> =>
				stub().call(
					"open",
					[
						{
							actor: OWNER,
							kind: "question",
							input: {
								question: "Ship it?",
								options: [{ label: "Yes" }, { label: "No" }],
								multiple: true,
								project: "loopback",
							},
						},
					],
					revision3(name),
				),
			);
			const askId = JSON.stringify(opened).match(/"id":"([a-z2-7]{8})"/)?.[1] ?? "";
			expect(yield* space.get(askId)).toMatchObject({
				version: 1,
				prompt: {
					questions: [
						{
							question: "Ship it?",
							options: [{ label: "Yes" }, { label: "No" }],
							multiSelect: true,
						},
					],
				},
			});
			yield* Effect.promise((): Promise<unknown> =>
				stub().call(
					"reply",
					[askId, { outcome: "answered", selected: ["Yes", "No"], text: "Both." }, OWNER],
					revision3(name),
				),
			);
			expect(yield* space.get(askId)).toMatchObject({
				status: "closed",
				thread: [
					{
						reply: {
							outcome: "answered",
							version: 1,
							answers: [{ question: "1", selected: ["Yes", "No"], text: "Both." }],
						},
					},
				],
			});
		}),
	);
});

describe("a space called by a Worker still on revision 3, once the agent changed the ask", () => {
	it.live(
		"refuses its answer to the first version as a reply that doesn't fit, which it can read",
		() =>
			Effect.gen(function* () {
				const { person: stub, own: space, name } = fresh();
				const ask = yield* space.open({
					actor: OWNER,
					kind: "question",
					input: {
						questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }],
						project: "loopback",
					},
				});
				yield* space.update({
					askId: ask.id,
					questions: [{ question: "Ship it today?", options: [{ label: "Yes" }, { label: "No" }] }],
				});
				// A revision 3 Worker's answer is upgraded to one on version 1, which the agent replaced.
				// That Worker decodes no `AskChanged`, so it is told in a refusal it can decode.
				const answered = yield* Effect.promise((): Promise<unknown> =>
					stub().call(
						"reply",
						[ask.id, { outcome: "answered", selected: ["Yes"] }, OWNER],
						envelopeAt(3, name),
					),
				);
				expect(JSON.stringify(answered)).toContain('"_tag":"ReplyInvalid"');
				expect(JSON.stringify(answered)).toContain(
					'"reason":"It changed while you were answering; reload."',
				);
				expect(JSON.stringify(answered)).not.toContain("AskChanged");
				// A Worker on this revision is told the ask changed, as it is.
				const current = yield* Effect.promise((): Promise<unknown> =>
					stub().call(
						"reply",
						[
							ask.id,
							{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Yes"] }] },
							OWNER,
						],
						envelopeAt(Contract.REVISION, name),
					),
				);
				expect(JSON.stringify(current)).toContain('"_tag":"AskChanged"');
				expect((yield* space.get(ask.id)).thread).toHaveLength(1);
			}),
	);
});

describe("a space called by a Worker still on revision 3, with a reply past 256 KiB", () => {
	it.live("refuses it as a reply that doesn't fit, which it can read, writing nothing", () =>
		Effect.gen(function* () {
			const { person: stub, own: space, name } = fresh();
			const ask = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: {
					questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }],
					project: "loopback",
				},
			});
			const reply = { outcome: "follow_up", question: "w".repeat(MAX_ASK_BYTES) };
			// That Worker decodes no `ReplyTooLarge`, so it is told in a refusal it can decode.
			const old = yield* Effect.promise((): Promise<unknown> =>
				stub().call("reply", [ask.id, reply, OWNER], envelopeAt(3, name)),
			);
			expect(JSON.stringify(old)).toContain('"_tag":"ReplyInvalid"');
			expect(JSON.stringify(old)).toContain("too large to keep");
			expect(JSON.stringify(old)).not.toContain("ReplyTooLarge");
			// A Worker on this revision is told it is too large, as it is.
			const current = yield* Effect.promise((): Promise<unknown> =>
				stub().call("reply", [ask.id, reply, OWNER], envelopeAt(Contract.REVISION, name)),
			);
			expect(JSON.stringify(current)).toContain('"_tag":"ReplyTooLarge"');
			expect((yield* space.get(ask.id)).thread).toEqual([]);
		}),
	);
});
