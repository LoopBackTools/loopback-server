import type { Question, QuestionAnswer, QuestionInput, Reply } from "@loopbacktools/contract";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { MAX_ASK_BYTES } from "../../src/core/domain/ask.ts";
import { describeReply } from "../../src/core/replies.ts";
import type { Caller } from "../../src/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { listedIn, personClientFor } from "./stores.ts";

/**
 * Several questions in one ask, answered with one Send: what an agent may open, what a person's
 * answer must hold, and what the agent reads once they have answered. See docs/agent-tools.md,
 * "Inputs" and "What the agent sees".
 */

const OWNER = { id: "owner" };

/** The owner's store in a workspace of its own, where their agents' asks live. */
const fresh = () => personClientFor(crypto.randomUUID(), OWNER.id);

const callerIn = (space: string): Caller => callerFor(OWNER.id, space);

const database: Question = {
	question: "Which database should sessions live in?",
	header: "Database",
	options: [{ label: "Postgres" }, { label: "SQLite" }],
	recommended: "Postgres",
};

const region: Question = {
	question: "Which region should it run in?",
	header: "Region",
	options: [{ label: "eu-west" }, { label: "us-east" }],
};

const databaseAndRegion: QuestionInput = { questions: [database, region], project: "loopback" };

/** What failed an Exit: each error's tag and reason, or each defect. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>): string =>
	Exit.isSuccess(exit)
		? "succeeded"
		: exit.cause.reasons
				.map((reason) => {
					if (!Cause.isFailReason(reason)) {
						return Cause.pretty(Cause.fromReasons([reason]));
					}

					const error = reason.error as { readonly _tag: string; readonly reason?: string };

					return `${error._tag}: ${error.reason ?? ""}`;
				})
				.join("\n");

const answered = (version: number, ...answers: Array<QuestionAnswer>) =>
	({ outcome: "answered", version, answers }) satisfies Reply;

/** The region question with no header, so it is named by its number. */
const { header: _header, ...unnamedRegion } = region;

describe("opening an ask of several questions", () => {
	it.effect("keeps every question, in order, at version 1", () =>
		Effect.gen(function* () {
			const space = fresh();

			const ask = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: { ...databaseAndRegion, blocking: "Provisioning the store" },
			});

			expect(ask).toMatchObject({
				kind: "question",
				version: 1,
				blocking: "Provisioning the store",
				prompt: { questions: [database, region] },
			});
		}),
	);

	it.effect("refuses a recommendation that names no option", () =>
		Effect.gen(function* () {
			const space = fresh();

			const exit = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "question",
					input: {
						questions: [database, { ...region, recommended: "ap-south" }],
						project: "loopback",
					},
				}),
			);

			expect(failureOf(exit)).toContain("ContentInvalid");
			expect(failureOf(exit)).toContain(
				'Question 2 recommends "ap-south", which is not one of its options.',
			);
			expect((yield* listedIn(space)).open).toEqual([]);
		}),
	);

	it.effect("refuses a recommendation on a question that offers no options", () =>
		Effect.gen(function* () {
			const space = fresh();

			const exit = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "question",
					input: {
						questions: [{ question: "Anything else?", recommended: "No" }],
						project: "loopback",
					},
				}),
			);

			expect(failureOf(exit)).toContain(
				'Question 1 recommends "No", which is not one of its options.',
			);
		}),
	);

	it.effect("refuses two questions sharing a header", () =>
		Effect.gen(function* () {
			const space = fresh();

			const exit = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "question",
					input: { questions: [database, { ...region, header: "Database" }], project: "loopback" },
				}),
			);

			expect(failureOf(exit)).toContain("ContentInvalid");
			expect(failureOf(exit)).toContain(
				'Questions 1 and 2 share the header "Database". Give each its own.',
			);
		}),
	);

	it.effect("refuses a header that is another question's number, which it is named by", () =>
		Effect.gen(function* () {
			const space = fresh();

			const exit = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "question",
					input: {
						questions: [{ ...database, header: "2" }, { question: "And the region?" }],
						project: "loopback",
					},
				}),
			);

			expect(failureOf(exit)).toContain(
				'Question 1\'s header "2" is how question 2, which has none, is named. Give it another.',
			);
		}),
	);

	it.effect("refuses seven questions, which the contract doesn't read, and opens nothing", () =>
		Effect.gen(function* () {
			const space = fresh();
			const seven = Array.from({ length: 7 }, (_, index) => ({ question: `Question ${index}?` }));

			const exit = yield* Effect.exit(
				space.open({
					actor: OWNER,
					kind: "question",
					input: { questions: seven, project: "loopback" },
				}),
			);

			expect(failureOf(exit)).toContain("at most 6");
			expect((yield* listedIn(space)).open).toEqual([]);
		}),
	);
});

describe("answering an ask of several questions", () => {
	it.effect("refuses an answer that leaves a question without a choice or text", () =>
		Effect.gen(function* () {
			const space = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: databaseAndRegion });

			const exit = yield* Effect.exit(
				space.reply(
					ask.id,
					answered(
						1,
						{ question: "Database", selected: ["Postgres"] },
						{ question: "Region", selected: [], text: "  " },
					),
					OWNER,
				),
			);

			expect(failureOf(exit)).toContain("ReplyInvalid");
			expect(failureOf(exit)).toContain("Question 2 needs a choice or some text.");

			const missing = yield* Effect.exit(
				space.reply(ask.id, answered(1, { question: "Database", selected: ["Postgres"] }), OWNER),
			);

			expect(failureOf(missing)).toContain("Question 2 needs a choice or some text.");
			expect((yield* space.get(ask.id)).status).toBe("awaiting_human");
		}),
	);

	it.effect("refuses an answer naming a version the ask isn't at", () =>
		Effect.gen(function* () {
			const space = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: databaseAndRegion });

			const exit = yield* Effect.exit(
				space.reply(
					ask.id,
					answered(
						2,
						{ question: "Database", selected: ["Postgres"] },
						{ question: "Region", selected: ["eu-west"] },
					),
					OWNER,
				),
			);

			expect(failureOf(exit)).toContain("AskChanged");
			expect((yield* space.get(ask.id)).thread).toEqual([]);
		}),
	);

	it.effect("refuses answers to questions the ask doesn't have, or to one twice", () =>
		Effect.gen(function* () {
			const space = fresh();
			const ask = yield* space.open({ actor: OWNER, kind: "question", input: databaseAndRegion });

			const stranger = yield* Effect.exit(
				space.reply(
					ask.id,
					answered(
						1,
						{ question: "Database", selected: ["Postgres"] },
						{ question: "Region", selected: ["eu-west"] },
						{ question: "Cache", selected: [], text: "KV" },
					),
					OWNER,
				),
			);

			expect(failureOf(stranger)).toContain('This ask has no question "Cache".');

			const twice = yield* Effect.exit(
				space.reply(
					ask.id,
					answered(
						1,
						{ question: "Database", selected: ["Postgres"] },
						{ question: "Database", selected: ["SQLite"] },
						{ question: "Region", selected: ["eu-west"] },
					),
					OWNER,
				),
			);

			expect(failureOf(twice)).toContain("Question 1 is answered more than once.");
		}),
	);

	it.effect("holds each question's choices to its own options, one unless it takes several", () =>
		Effect.gen(function* () {
			const space = fresh();

			const ask = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: {
					questions: [database, { ...region, multiSelect: true }],
					project: "loopback",
				},
			});

			const reply = (...answers: Array<QuestionAnswer>) =>
				Effect.exit(space.reply(ask.id, answered(1, ...answers), OWNER));

			const elsewhere = yield* reply(
				{ question: "Database", selected: ["eu-west"] },
				{ question: "Region", selected: ["eu-west"] },
			);

			expect(failureOf(elsewhere)).toContain('Not among question 1\'s choices: "eu-west".');

			const two = yield* reply(
				{ question: "Database", selected: ["Postgres", "SQLite"] },
				{ question: "Region", selected: ["eu-west"] },
			);

			expect(failureOf(two)).toContain("Question 1 takes one choice.");

			const both = yield* space.reply(
				ask.id,
				answered(
					1,
					{ question: "Database", selected: ["SQLite"] },
					{ question: "Region", selected: ["eu-west", "us-east"] },
				),
				OWNER,
			);

			expect(both.status).toBe("closed");
		}),
	);

	it.effect("names a question without a header by its number", () =>
		Effect.gen(function* () {
			const space = fresh();

			const ask = yield* space.open({
				actor: OWNER,
				kind: "question",
				input: {
					questions: [{ question: "Ship it on Friday?" }, unnamedRegion],
					project: "loopback",
				},
			});

			const closed = yield* space.reply(
				ask.id,
				answered(
					1,
					{ question: "2", selected: ["us-east"] },
					{ question: "1", selected: [], text: "Monday" },
				),
				OWNER,
			);

			expect(describeReply(closed, 1)).toBe(
				[
					`Answered: question "Ship it on Friday?" (${ask.id}).`,
					'Question 1. They wrote: "Monday"',
					'Question 2: "us-east"',
				].join("\n"),
			);
		}),
	);
});

describe("through the core, as an agent and an inbox reach it", () => {
	it("refuses what an agent can't open with 422 content.invalid", async () => {
		const caller = callerIn(crypto.randomUUID());

		const shared = await core().askQuestion(
			caller,
			{ questions: [database, { ...region, header: "Database" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		expect(shared).toEqual({
			outcome: "refused",
			status: 422,
			code: "content.invalid",
			message: 'Questions 1 and 2 share the header "Database". Give each its own.',
		});

		const recommended = await core().askQuestion(
			caller,
			{ questions: [{ ...database, recommended: "MySQL" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		expect(recommended).toMatchObject({ outcome: "refused", status: 422, code: "content.invalid" });
	});

	it("refuses a reply on an older version with 409 ask.changed, and one leaving a question bare with 422", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await core().askQuestion(
			caller,
			databaseAndRegion,
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const stale = await core().Asks_reply(caller, {
			id: opened.askId,
			owner: OWNER.id,
			reply: answered(
				2,
				{ question: "Database", selected: ["Postgres"] },
				{ question: "Region", selected: ["eu-west"] },
			),
		});

		expect(stale).toEqual({
			status: 409,
			body: {
				code: "ask.changed",
				message:
					"This ask changed while you were answering. Read it again and answer what it asks now.",
			},
		});

		const bare = await core().Asks_reply(caller, {
			id: opened.askId,
			owner: OWNER.id,
			reply: answered(1, { question: "Database", selected: ["Postgres"] }),
		});

		expect(bare).toEqual({
			status: 422,
			body: { code: "reply.invalid", message: "Question 2 needs a choice or some text." },
		});
	});

	it("takes a reply of 256 KiB, and refuses one a byte past it, writing nothing", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await core().askQuestion(
			caller,
			databaseAndRegion,
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		// The reply as JSON, its answers' words and its comment together, at `bytes` in all.
		const sized = (bytes: number) => {
			const bare = {
				...answered(
					1,
					{ question: "Database", selected: ["Postgres"], text: "" },
					{ question: "Region", selected: ["eu-west"] },
				),
				comment: "",
			};

			const room = bytes - new TextEncoder().encode(JSON.stringify(bare)).length;
			const text = Math.floor(room / 2);

			return {
				...answered(
					1,
					{ question: "Database", selected: ["Postgres"], text: "t".repeat(text) },
					{ question: "Region", selected: ["eu-west"] },
				),
				comment: "c".repeat(room - text),
			};
		};

		expect(new TextEncoder().encode(JSON.stringify(sized(MAX_ASK_BYTES))).length).toBe(
			MAX_ASK_BYTES,
		);

		const over = await core().Asks_reply(caller, {
			id: opened.askId,
			owner: OWNER.id,
			reply: sized(MAX_ASK_BYTES + 1),
		});

		expect(over).toEqual({
			status: 422,
			body: {
				code: "reply.too_large",
				message: "This reply is too large to keep: 257 KiB, where the most is 256 KiB. Shorten it.",
			},
		});
		const untouched = await core().Asks_read(caller, { id: opened.askId, owner: OWNER.id });
		expect(untouched).toMatchObject({
			status: 200,
			body: { status: "awaiting_human", thread: [] },
		});

		const fits = await core().Asks_reply(caller, {
			id: opened.askId,
			owner: OWNER.id,
			reply: sized(MAX_ASK_BYTES),
		});

		expect(fits).toMatchObject({ status: 200, body: { status: "closed" } });
	});

	it("closes on a valid answer to every question, and tells the agent each answer, with their comment", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await core().askQuestion(
			caller,
			databaseAndRegion,
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const replied = await core().Asks_reply(caller, {
			id: opened.askId,
			owner: OWNER.id,
			reply: {
				...answered(
					1,
					{ question: "Database", selected: ["Postgres"] },
					{ question: "Region", selected: ["eu-west"], text: "keep a US replica" },
				),
				comment: "go ahead once both are set.",
			},
		});

		expect(replied).toMatchObject({ status: 200, body: { status: "closed" } });
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			status: "completed",
			askId: opened.askId,
			message: [
				`Answered: question "Database and Region" (${opened.askId}).`,
				'Database: "Postgres" (your recommendation)',
				'Region: "eu-west". They wrote: "keep a US replica"',
				"Comment: go ahead once both are set.",
			].join("\n"),
		});
	});
});
