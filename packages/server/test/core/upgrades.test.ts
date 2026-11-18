import { upgradeAsk, upgradeReply } from "@loopbacktools/contract";
import * as Contract from "@loopbacktools/contract/schema";
import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { Effect } from "effect";
import r1 from "../../../contract/revisions/1.examples.json" with { type: "json" };
import r2 from "../../../contract/revisions/2.examples.json" with { type: "json" };
import r3 from "../../../contract/revisions/3.examples.json" with { type: "json" };
import { describeReply } from "../../src/core/replies.ts";
import type { CallEnvelope } from "../../src/core/space/rpc.ts";
import { listedIn, personClientFor, personStub, spaceClientFor, workspaceStub } from "./stores.ts";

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
 * own, as revision 3's were kept, and the owner's.
 */
const fresh = () => {
	const name = crypto.randomUUID();
	return {
		stub: () => workspaceStub(name),
		space: spaceClientFor(name),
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
