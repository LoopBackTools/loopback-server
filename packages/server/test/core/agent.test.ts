import type { BriefingInput, QuestionInput, Reply, ReviewInput } from "@loopbacktools/contract";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, type MockInstance, vi } from "vitest";
import type { AskNamed, AskOutcome, Caller, Wait } from "../../src/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { personStub } from "./stores.ts";

/**
 * What an agent asks of the core, through the binding as an edge reaches it. The person's side
 * answers through the same binding, as the inbox's edge would.
 */

const callerIn = (space: string) => callerFor("owner", space);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A wait as a blocking edge passes it: long enough for any test, alive every 200 ms. */
const waiting = (budgetMs = 10_000): Wait => ({
	budgetMs,
	keepAliveMs: 200,
	progress: async () => {},
});

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "loopback",
};

const tagline: ReviewInput = {
	title: "Tagline",
	content: [{ type: "markdown", text: "Ask anything." }],
	project: "loopback",
};

const storage: BriefingInput = {
	title: "Where things are kept",
	sections: [{ points: [{ title: "Sessions move to D1" }, { title: "R2 keeps images" }] }],
	project: "loopback",
};

/** The space's one open ask, once a call still in flight has opened it. */
const openedIn = async (caller: Caller): Promise<string> => {
	for (let tries = 0; tries < 50; tries++) {
		const snapshot = await core().Snapshots_read(caller, {});
		const id = snapshot.body.open[0]?.id;
		if (id !== undefined) return id;
		await pause(100);
	}
	throw new Error("No ask opened.");
};

/** Waits until the agent has made its move on an ask, so the person's reply comes after it. */
const theirTurn = async (caller: Caller, askId: string, entries: number) => {
	for (let tries = 0; tries < 50; tries++) {
		const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });
		if (read.status === 200 && read.body.thread.length === entries) return;
		await pause(100);
	}
	throw new Error(`Ask ${askId} never reached ${entries} entries.`);
};

/**
 * What a call failed with. An RPC promise is settled into a plain one before anything inspects it:
 * reading a property of an RPC promise pipelines another call, which fails too, unhandled.
 */
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
	call.then(
		() => {
			throw new Error("The call succeeded.");
		},
		(error: unknown) => error,
	);

const reply = async (caller: Caller, askId: string, given: Reply) => {
	const replied = await core().Asks_reply(caller, {
		id: askId,
		owner: caller.actor.id,
		reply: given,
	});
	if (replied.status !== 200) throw new Error(JSON.stringify(replied));
};

/** Waits until `ready` holds, as a call still in flight gets there, checking every 50 ms. */
const until = async (ready: () => boolean, what: string, tries = 100) => {
	for (let tried = 0; tried < tries; tried++) {
		if (ready()) return;
		await pause(50);
	}
	throw new Error(`Never ${what}.`);
};

/**
 * A wait as a blocking edge passes it, which writes down what the core tells its caller, in order:
 * `opened <askId>` when the core names the ask, and `lap <step>` each time it asks whether the
 * caller is still there. Once `leave` is called, the caller has gone, as an edge's client goes: the
 * next `progress` rejects.
 */
const recording = (budgetMs = 10_000, keepAliveMs = 200) => {
	const heard: string[] = [];
	const named: AskNamed[] = [];
	let left = false;
	const wait: Wait = {
		budgetMs,
		keepAliveMs,
		progress: async (step) => {
			heard.push(`lap ${step}`);
			if (left) throw new Error("The agent's client went away.");
		},
		opened: (ask) => {
			heard.push(`opened ${ask.askId}`);
			named.push(ask);
		},
	};
	return {
		wait,
		heard,
		named,
		laps: () => heard.filter((said) => said.startsWith("lap ")),
		leave: () => {
			left = true;
		},
	};
};

/** When each of the person's replies on an ask reached the agent, `null` for one that hasn't. */
const deliveries = (caller: Caller, askId: string) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		state.storage.sql
			.exec<{ delivered_at: string | null }>(
				"SELECT delivered_at FROM entries WHERE ask_id = ? AND author = 'human' ORDER BY seq",
				askId,
			)
			.toArray()
			.map((row) => row.delivered_at),
	);

/**
 * The core's warnings that mention `about`, among the lines a spy on `console.log` caught: the core
 * logs JSON lines to the console of the Worker the tests run in.
 */
const warningsIn = (logged: MockInstance<typeof console.log>, about: string) =>
	logged.mock.calls
		.map(([line]) => JSON.parse(String(line)) as { level?: string; message?: unknown })
		.filter((line) => line.level === "WARN" && JSON.stringify(line).includes(about));

/**
 * The core's notes that a caller left the wait on `askId`: INFO lines, among those a spy on
 * `console.log` caught, that name the ask and say its caller left.
 */
const departuresIn = (logged: MockInstance<typeof console.log>, askId: string) =>
	logged.mock.calls
		.map(([line]) => JSON.parse(String(line)) as { level?: string; message?: unknown })
		.filter(
			(line) =>
				line.level === "INFO" &&
				JSON.stringify(line.message).includes(`The caller left ask ${askId}`),
		);

/** Every ask the space holds, open or closed, by id. */
const asksIn = async (caller: Caller) => {
	const { body } = await core().Snapshots_read(caller, {});
	return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
};

/** The three calls that open an ask, each with the client `claude-code 2.1.0`, and the kind it opens. */
const OPENINGS: readonly (readonly [
	tool: string,
	open: (caller: Caller, wait: Wait) => Promise<AskOutcome>,
	kind: AskNamed["kind"],
])[] = [
	[
		"ask_question",
		(caller, wait) => core().askQuestion(caller, colour, "claude-code 2.1.0", wait, undefined),
		"question",
	],
	[
		"request_review",
		(caller, wait) => core().requestReview(caller, tagline, "claude-code 2.1.0", wait, undefined),
		"review",
	],
	[
		"send_briefing",
		(caller, wait) => core().sendBriefing(caller, storage, "claude-code 2.1.0", wait, undefined),
		"briefing",
	],
];

describe("the agent's operations, through the binding", () => {
	it("brings a review's verdict, and says how to revise", async () => {
		const caller = callerIn(crypto.randomUUID());
		const review = core().requestReview(caller, tagline, undefined, waiting());
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "changes_requested", feedback: "Warmer, please." });
		expect(await review).toEqual({
			outcome: "replied",
			askId,
			kind: "review",
			reply: { outcome: "changes_requested", feedback: "Warmer, please." },
			message: `Changes requested: review "Tagline" (${askId}), round 1.\nComment: Warmer, please.\nNext: request_review (revises "${askId}") with the next round.`,
		});
	});

	it("carries a follow-up through to the decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			status: "completed",
			askId,
			reply: { outcome: "follow_up", question: "Why?" },
			message: `They asked back on review "Tagline" (${askId}): Why?\nNext: answer_follow_up (askId "${askId}") with your answer.`,
		});
		const answering = core().answerFollowUp(caller, { askId, answer: "Because." }, waiting());
		await theirTurn(caller, askId, 2);
		await reply(caller, askId, { outcome: "approved", note: "Fine" });
		expect(await answering).toEqual({
			outcome: "replied",
			askId,
			kind: "review",
			reply: { outcome: "approved", note: "Fine" },
			message: `Approved: review "Tagline" (${askId}), round 1.\nComment: Fine`,
		});
	});

	it("names the ask's kind, and the client that opened it, with every outcome", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, "claude-code 2.1.0");
		expect(opened).toMatchObject({
			outcome: "started",
			kind: "question",
			client: "claude-code 2.1.0",
		});
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		await reply(caller, opened.askId, { outcome: "follow_up", question: "Why?" });
		const answering = core().answerFollowUp(
			caller,
			{ askId: opened.askId, answer: "Because." },
			waiting(),
		);
		await theirTurn(caller, opened.askId, 2);
		await reply(caller, opened.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await answering).toMatchObject({
			outcome: "replied",
			kind: "question",
			client: "claude-code 2.1.0",
		});
		const briefing = await core().sendBriefing(caller, storage, undefined, waiting(300));
		expect(briefing).toMatchObject({ outcome: "waiting", kind: "briefing" });
		expect(briefing).not.toHaveProperty("client");
	});

	it("starts an answer to a follow-up as a task on the agent's turn", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		await reply(caller, opened.askId, { outcome: "follow_up", question: "Why?" });
		const answered = await core().answerFollowUp(caller, {
			askId: opened.askId,
			answer: "Because.",
		});
		expect(answered).toMatchObject({
			outcome: "started",
			askId: opened.askId,
			taskId: `${opened.askId}:2`,
			turn: 2,
		});
	});

	it("carries a briefing point by point, naming each point by its title", async () => {
		const caller = callerIn(crypto.randomUUID());
		const briefing = core().sendBriefing(caller, storage, undefined, waiting());
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "responded",
			points: [{ point: "2", text: "Which bucket?" }],
		});
		expect(await briefing).toMatchObject({
			outcome: "replied",
			askId,
			message: `Replied: briefing "Where things are kept" (${askId}).\nPoint 2 "R2 keeps images": Which bucket?\nNext: answer_briefing (askId "${askId}") with an answer on point 2.`,
		});

		const answering = core().answerBriefing(
			caller,
			{ askId, answers: [{ point: "2", answer: "The images bucket." }] },
			waiting(),
		);
		await theirTurn(caller, askId, 2);
		await reply(caller, askId, {
			outcome: "responded",
			points: [
				{ point: "1", resolved: true },
				{ point: "2", resolved: true },
			],
		});
		expect(await answering).toMatchObject({
			outcome: "replied",
			askId,
			message: `Resolved: briefing "Where things are kept" (${askId}).\nPoint 1 "Sessions move to D1": resolved\nPoint 2 "R2 keeps images": resolved`,
		});
	});

	it("starts an answer to a briefing as a task on the agent's turn", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().sendBriefing(caller, storage);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		await reply(caller, opened.askId, {
			outcome: "responded",
			points: [{ point: "1", text: "Why?" }],
		});
		const answered = await core().answerBriefing(caller, {
			askId: opened.askId,
			answers: [{ point: "1", answer: "Queries." }],
		});
		expect(answered).toMatchObject({
			outcome: "started",
			askId: opened.askId,
			taskId: `${opened.askId}:2`,
			turn: 2,
		});
	});

	it("refuses what the space won't take, with the contract's status and code, in the words agents already know", async () => {
		const caller = callerIn(crypto.randomUUID());
		expect(await core().answerFollowUp(caller, { askId: "missing", answer: "Hello?" })).toEqual({
			outcome: "refused",
			status: 404,
			code: "not_found",
			message: 'No ask "missing".',
		});
		expect(
			await core().answerBriefing(caller, {
				askId: "missing",
				answers: [{ point: "1", answer: "Hello?" }],
			}),
		).toEqual({
			outcome: "refused",
			status: 404,
			code: "not_found",
			message: 'No briefing "missing".',
		});

		const question = await core().askQuestion(caller, colour);
		if (question.outcome !== "started") throw new Error(question.outcome);
		expect(
			await core().answerFollowUp(caller, { askId: question.askId, answer: "Hello?" }),
		).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.human_turn",
			message: "The person has not asked anything back on that ask, so there is nothing to answer.",
		});
		await reply(caller, question.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(
			await core().answerFollowUp(caller, { askId: question.askId, answer: "Hello?" }),
		).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message: "That ask is closed; the person has already decided.",
		});

		const briefing = await core().sendBriefing(caller, storage);
		if (briefing.outcome !== "started") throw new Error(briefing.outcome);
		const early = { askId: briefing.askId, answers: [{ point: "1", answer: "Hello?" }] };
		expect(await core().answerBriefing(caller, early)).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.human_turn",
			message:
				"The person has not replied on that briefing since your last answers, so there is nothing to answer yet.",
		});
		await reply(caller, briefing.askId, { outcome: "dismissed" });
		expect(await core().answerBriefing(caller, early)).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message:
				"The person closed that briefing. Act on what they said, or ask a new question if something is still unclear.",
		});

		expect(
			await core().requestReview(caller, {
				title: "A picture",
				content: [{ type: "image", uploadId: "nope" }],
				project: "loopback",
			}),
		).toEqual({
			outcome: "refused",
			status: 422,
			code: "content.invalid",
			message: 'No uploaded image "nope". Upload it with create_image_upload first.',
		});
	});

	it("follows a task to its reply, polled as often as the edge says", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		expect(await core().followTask(caller, opened.taskId)).toEqual({
			taskId: opened.taskId,
			status: "working",
			createdAt: opened.at,
			lastUpdatedAt: opened.at,
			pollIntervalMs: 2_000,
			message: "Waiting for the person to reply in Loopback.",
		});
		expect(await core().followTask(caller, opened.taskId, [3_000, 12_000, 40_000])).toMatchObject({
			status: "working",
			pollIntervalMs: 3_000,
		});

		await reply(caller, opened.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			taskId: opened.taskId,
			status: "completed",
			askId: opened.askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
			message: `Answered: question "Which colour should the button be?" (${opened.askId}).\nQuestion 1: "Red"`,
		});
	});

	it("cancels a task, leaving its ask open for the person", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		await core().followTask(caller, opened.taskId);
		expect(await core().cancelTask(caller, opened.taskId)).toMatchObject({
			taskId: opened.taskId,
			status: "cancelled",
		});
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			status: "cancelled",
		});
		const ask = await core().Asks_read(caller, { id: opened.askId, owner: caller.actor.id });
		expect(ask).toMatchObject({ status: 200, body: { status: "awaiting_human", waiting: false } });

		// Cancelled is final: a later reply doesn't complete the task. Asking again gets it.
		await reply(caller, opened.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			taskId: opened.taskId,
			status: "cancelled",
		});
		expect(await core().cancelTask(caller, opened.taskId)).toMatchObject({
			status: "cancelled",
		});
		expect(await core().askQuestion(caller, colour, undefined, waiting())).toMatchObject({
			outcome: "replied",
			askId: opened.askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});
	});

	it("keeps a completed task completed when it is cancelled", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		await reply(caller, opened.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await core().cancelTask(caller, opened.taskId)).toMatchObject({
			status: "completed",
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			status: "completed",
		});
	});

	it("knows no task its space does not hold", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		for (const taskId of [
			"not-a-task",
			`${crypto.randomUUID()}:0`,
			`${opened.askId}:7`,
			`${opened.askId}:-1`,
		]) {
			expect(await core().followTask(caller, taskId)).toBeNull();
			expect(await core().cancelTask(caller, taskId)).toBeNull();
		}
	});

	it("stops waiting once its caller has gone, keeping the reply for the retry", async () => {
		const caller = callerIn(crypto.randomUUID());
		const began = Date.now();
		const gone = await core().askQuestion(caller, colour, undefined, {
			budgetMs: 30_000,
			keepAliveMs: 200,
			progress: async () => {
				throw new Error("The agent's client went away.");
			},
		});
		expect(Date.now() - began).toBeLessThan(10_000);
		if (gone.outcome !== "waiting") throw new Error(gone.outcome);
		// The inbox stops showing an agent waiting.
		let stillWaiting = true;
		for (let tries = 0; stillWaiting && tries < 50; tries++) {
			const ask = await core().Asks_read(caller, { id: gone.askId, owner: caller.actor.id });
			stillWaiting = ask.status === 200 && ask.body.waiting;
			if (stillWaiting) await pause(50);
		}
		expect(stillWaiting).toBe(false);

		await reply(caller, gone.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Yes" }],
		});
		expect(await core().askQuestion(caller, colour, undefined, waiting())).toMatchObject({
			outcome: "replied",
			askId: gone.askId,
			reply: {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Yes" }],
			},
		});
	});

	it("asked only to continue, rejoins an ask its wait left, revises a review, and opens nothing new", async () => {
		const caller = callerIn(crypto.randomUUID());
		const left = await core().askQuestion(caller, colour, undefined, waiting(300));
		if (left.outcome !== "waiting") throw new Error(left.outcome);

		// The same call rejoins the ask, and waits for the person.
		const rejoining = core().askQuestion(caller, colour, undefined, waiting(), "continue");
		await pause(300);
		await reply(caller, left.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await rejoining).toMatchObject({
			outcome: "replied",
			askId: left.askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});

		// A review the person asked changes on is revised, as work they asked for.
		const reviewed = await core().requestReview(caller, tagline);
		if (reviewed.outcome !== "started") throw new Error(reviewed.outcome);
		await reply(caller, reviewed.askId, { outcome: "changes_requested", feedback: "Warmer." });
		const revised = await core().requestReview(
			caller,
			{ ...tagline, title: "Warmer tagline", revises: reviewed.askId },
			undefined,
			undefined,
			"continue",
		);
		expect(revised).toMatchObject({ outcome: "started", kind: "review" });

		// Anything new opens nothing, and says so.
		const asks = async () => {
			const { body } = await core().Snapshots_read(caller, {});
			return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
		};
		const before = await asks();
		expect(
			await core().askQuestion(
				caller,
				{ ...colour, questions: [{ question: "New?" }] },
				undefined,
				waiting(),
				"continue",
			),
		).toEqual({ outcome: "not_opened" });
		expect(
			await core().requestReview(
				caller,
				{ ...tagline, revises: "missing" },
				undefined,
				undefined,
				"continue",
			),
		).toEqual({ outcome: "not_opened" });
		expect(await core().sendBriefing(caller, storage, undefined, undefined, "continue")).toEqual({
			outcome: "not_opened",
		});
		expect(await asks()).toEqual(before);
	});

	it("carries a wait through a restart of its space", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = core().askQuestion(caller, colour, undefined, waiting());
		const askId = await openedIn(caller);
		await pause(300);
		// In-memory state gone and every socket dropped: the wait reconnects and carries on.
		await abortAllDurableObjects();
		await pause(300);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Made it" }],
		});
		expect(await call).toMatchObject({
			outcome: "replied",
			askId,
			reply: {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Made it" }],
			},
		});
	});

	it("carries a wait through its space moving onto new code", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = core().askQuestion(caller, colour, undefined, waiting());
		const askId = await openedIn(caller);
		await pause(300);
		await runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) => {
			for (const socket of state.getWebSockets(`wait:${askId}`)) {
				socket.close(1012, "Loopback was updated.");
			}
		});
		await pause(300);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Still here" }],
		});
		expect(await call).toMatchObject({
			outcome: "replied",
			askId,
			reply: {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Still here" }],
			},
		});
	});

	it("fails a wait whose ask is erased under it", async () => {
		const caller = callerIn(crypto.randomUUID());
		// Handled from the start: the call fails while the test is still erasing.
		const asking = failureOf(core().askQuestion(caller, colour, undefined, waiting()));
		await openedIn(caller);
		await pause(300);
		await core().erase(caller.space);
		expect(await asking).toBeInstanceOf(Error);
	});

	it("runs nothing it can't read from an edge newer than itself, and keeps nothing", async () => {
		const caller = callerIn(crypto.randomUUID());
		const fromTheFuture = {
			title: "A hologram",
			content: [{ type: "hologram", text: "?" }],
			project: "loopback",
		} as unknown as ReviewInput;
		const failure = await failureOf(core().requestReview(caller, fromTheFuture));
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toMatch(/newer revision of the contract/);
		expect(await core().Snapshots_read(caller, {})).toEqual({
			status: 200,
			body: { open: [], recent: [] },
		});
	});
});

describe("a blocking call's caller, through the binding", () => {
	it.each(OPENINGS)(
		"%s names the ask it opened once, before the wait's first lap",
		async (_tool, open, kind) => {
			const caller = callerIn(crypto.randomUUID());
			const told = recording(700);
			const outcome = await open(caller, told.wait);
			if (outcome.outcome !== "waiting") throw new Error(outcome.outcome);
			expect(told.named).toEqual([{ askId: outcome.askId, kind, client: "claude-code 2.1.0" }]);
			expect(told.heard.slice(0, 2)).toEqual([`opened ${outcome.askId}`, "lap 0"]);
			// Every lap after the first, and none names the ask again.
			expect(told.laps().length).toBeGreaterThan(1);
			expect(told.heard.length).toBe(told.laps().length + 1);
		},
	);

	it("names an ask a retried call rejoined, once, before its first lap, and names nothing it didn't open", async () => {
		const caller = callerIn(crypto.randomUUID());
		const left = await core().askQuestion(caller, colour, undefined, waiting(300), undefined);
		if (left.outcome !== "waiting") throw new Error(left.outcome);

		for (const mode of [undefined, "continue"] as const) {
			const rejoining = recording(300);
			expect(
				await core().askQuestion(caller, colour, undefined, rejoining.wait, mode),
				String(mode),
			).toMatchObject({ outcome: "waiting", askId: left.askId });
			expect(rejoining.named, String(mode)).toEqual([{ askId: left.askId, kind: "question" }]);
			expect(rejoining.heard.slice(0, 2), String(mode)).toEqual([`opened ${left.askId}`, "lap 0"]);
		}

		// A call that opens nothing, asked only to continue or refused for its content, names nothing.
		const notOpened = recording();
		expect(
			await core().askQuestion(
				caller,
				{ ...colour, questions: [{ question: "New?" }] },
				undefined,
				notOpened.wait,
				"continue",
			),
		).toEqual({ outcome: "not_opened" });
		const refused = recording();
		expect(
			await core().requestReview(
				caller,
				{ ...tagline, content: [{ type: "image", uploadId: "nope" }] },
				undefined,
				refused.wait,
				undefined,
			),
		).toMatchObject({ outcome: "refused", code: "content.invalid" });
		expect([...notOpened.heard, ...refused.heard]).toEqual([]);
		expect(await asksIn(caller)).toEqual([left.askId]);

		// Nor does a move on an ask already open.
		const reviewed = await core().requestReview(caller, tagline, undefined, undefined, undefined);
		if (reviewed.outcome !== "started") throw new Error(reviewed.outcome);
		await reply(caller, reviewed.askId, { outcome: "follow_up", question: "Why?" });
		const answering = recording(300);
		expect(
			await core().answerFollowUp(
				caller,
				{ askId: reviewed.askId, answer: "Because." },
				answering.wait,
			),
		).toMatchObject({ outcome: "waiting", askId: reviewed.askId });
		expect(answering.named).toEqual([]);
		expect(answering.laps()[0]).toBe("lap 0");
	});

	it("counts the time its opened callback takes against the wait's budget", async () => {
		const caller = callerIn(crypto.randomUUID());
		// A lap longer than the budget, so only the budget can cut the callback short.
		const slow = recording(300, 1_000);
		const outcome = await core().askQuestion(
			caller,
			colour,
			undefined,
			{
				...slow.wait,
				opened: (named) => {
					slow.named.push(named);
					return new Promise<void>(() => {});
				},
			},
			undefined,
		);
		if (outcome.outcome !== "waiting") throw new Error(outcome.outcome);
		expect(slow.named).toEqual([{ askId: outcome.askId, kind: "question" }]);
		// The budget ran while the core waited for the callback, so it was spent once the core gave
		// the callback up: the wait ended before its first lap. A budget that started over after the
		// callback would have told the caller a lap, however long the call took to get there.
		expect(slow.laps()).toEqual([]);
	});

	it("waits a lap at most for an opened callback that never settles, then waits for the reply", async () => {
		const caller = callerIn(crypto.randomUUID());
		const stuck = recording(10_000, 200);
		const logged = vi.spyOn(console, "log");
		const call = core().askQuestion(
			caller,
			colour,
			undefined,
			{
				...stuck.wait,
				opened: (named) => {
					stuck.heard.push(`opened ${named.askId}`);
					return new Promise<void>(() => {});
				},
			},
			undefined,
		);
		const askId = await openedIn(caller);
		await until(() => stuck.laps().length > 0, "reached the first lap", 40);
		expect(stuck.heard.slice(0, 2)).toEqual([`opened ${askId}`, "lap 0"]);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await call).toEqual({
			outcome: "replied",
			askId,
			kind: "question",
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
			message: `Answered: question "Which colour should the button be?" (${askId}).\nQuestion 1: "Red"`,
		});
		const warned = warningsIn(logged, askId);
		logged.mockRestore();
		expect(warned).toHaveLength(1);
		expect(JSON.stringify(warned[0]?.message)).toMatch(/opened callback .* took longer than/);
	});

	it.each([
		[
			"throws",
			() => {
				throw new Error("The meter is down.");
			},
		],
		[
			"rejects",
			async () => {
				throw new Error("The meter is down.");
			},
		],
	] as const)(
		"opens the ask and answers as usual when its opened callback %s",
		async (_how, failing) => {
			const caller = callerIn(crypto.randomUUID());
			const tried: string[] = [];
			// The core's logs, which reach the console of the Worker the tests run in.
			const logged = vi.spyOn(console, "log");
			const call = core().askQuestion(
				caller,
				colour,
				undefined,
				{
					...waiting(),
					opened: (named) => {
						tried.push(named.askId);
						return failing();
					},
				},
				undefined,
			);
			const askId = await openedIn(caller);
			await reply(caller, askId, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Red"] }],
			});
			expect(await call).toEqual({
				outcome: "replied",
				askId,
				kind: "question",
				reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
				message: `Answered: question "Which colour should the button be?" (${askId}).\nQuestion 1: "Red"`,
			});
			expect(tried).toEqual([askId]);
			const warned = warningsIn(logged, askId);
			logged.mockRestore();
			expect(warned).toHaveLength(1);
			expect(JSON.stringify(warned[0]?.message)).toContain("opened callback failed");
			expect(JSON.stringify(warned[0])).toContain("The meter is down.");
		},
	);

	it("leaves a reply that lands after its caller went for the retry, which rejoins the ask and takes it", async () => {
		const caller = callerIn(crypto.randomUUID());
		// Laps far apart, so no lap finds the caller gone before the reply lands.
		const leaving = recording(30_000, 20_000);
		const logged = vi.spyOn(console, "log");
		const call = core().askQuestion(caller, colour, undefined, leaving.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => leaving.laps().length === 1, "told the caller the first lap");
		leaving.leave();
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Blue"] }],
		});
		expect(await call).toMatchObject({ outcome: "waiting", askId });
		expect(await deliveries(caller, askId)).toEqual([null]);
		// One note, for the measurement: which ask, which lap, at the handover, and what the caller said.
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map((line) => line.message)).toEqual([
			`The caller left ask ${askId} at lap 1, as its reply was about to be handed over: The agent's client went away.`,
		]);

		// The agent calls again with the same arguments: it rejoins the ask, and gets the reply.
		expect(
			await core().askQuestion(caller, colour, undefined, waiting(1_000), undefined),
		).toMatchObject({
			outcome: "replied",
			askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Blue"] }] },
		});
		expect(await deliveries(caller, askId)).toEqual([expect.any(String)]);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("notes a caller a lap finds gone, with the lap and what the caller said, and stops waiting", async () => {
		const caller = callerIn(crypto.randomUUID());
		const leaving = recording(30_000, 200);
		const logged = vi.spyOn(console, "log");
		const call = core().askQuestion(caller, colour, undefined, leaving.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => leaving.laps().length >= 2, "told the caller two laps");
		leaving.leave();
		expect(await call).toMatchObject({ outcome: "waiting", askId });
		const lap = leaving.laps().length - 1;
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map((line) => line.message)).toEqual([
			`The caller left ask ${askId} at lap ${lap}, while it waited: The agent's client went away.`,
		]);
	});

	it("notes nothing of a caller that stays", async () => {
		const caller = callerIn(crypto.randomUUID());
		const staying = recording(30_000, 200);
		const logged = vi.spyOn(console, "log");
		const call = core().askQuestion(caller, colour, undefined, staying.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => staying.laps().length >= 2, "told the caller two laps");
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await call).toMatchObject({ outcome: "replied", askId });
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left).toEqual([]);
	});

	it("hands a reply to a caller still waiting once it has asked them, and marks it delivered", async () => {
		const caller = callerIn(crypto.randomUUID());
		const staying = recording(30_000, 20_000);
		const call = core().askQuestion(caller, colour, undefined, staying.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => staying.laps().length === 1, "told the caller the first lap");
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await call).toEqual({
			outcome: "replied",
			askId,
			kind: "question",
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
			message: `Answered: question "Which colour should the button be?" (${askId}).\nQuestion 1: "Red"`,
		});
		// The first lap, then the reply landed and the caller was asked once more before it was handed over.
		expect(staying.laps()).toEqual(["lap 0", "lap 1"]);
		expect(await deliveries(caller, askId)).toEqual([expect.any(String)]);
	});
});

describe("a blocking call its caller cancels on another request", () => {
	/**
	 * A wait named `call`, as an edge names a 2025-era MCP tool call, with laps far apart, so only a
	 * cancel of the call can stop it before the reply lands.
	 */
	const named = (call: string, budgetMs = 30_000) => {
		const recorded = recording(budgetMs, 20_000);
		const wait: Wait = { ...recorded.wait, call };
		return { ...recorded, wait };
	};

	it("stops waiting at once, and leaves the reply that lands then for the retry", async () => {
		const caller = callerIn(crypto.randomUUID());
		const calling = named("session-1:7");
		const logged = vi.spyOn(console, "log");
		const call = core().askQuestion(caller, colour, undefined, calling.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:7");
		// It ended before its next lap, 20 s off: only the cancel could have ended it.
		expect(await call).toMatchObject({ outcome: "waiting", askId });
		expect(calling.laps()).toEqual(["lap 0"]);
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map((line) => line.message)).toEqual([
			`The caller left ask ${askId} at lap 1, while it waited: The caller cancelled the call on another request.`,
		]);

		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Blue"] }],
		});
		expect(await deliveries(caller, askId)).toEqual([null]);
		expect(
			await core().askQuestion(caller, colour, undefined, waiting(1_000), undefined),
		).toMatchObject({
			outcome: "replied",
			askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Blue"] }] },
		});
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("stops at once a wait whose call was cancelled before the wait began", async () => {
		const caller = callerIn(crypto.randomUUID());
		await core().cancelCall(caller, "session-1:8");
		const calling = named("session-1:8");
		const outcome = await core().askQuestion(caller, colour, undefined, calling.wait, undefined);
		// It ended after its first lap, before its next, 20 s off: only the cancel could have ended it.
		expect(outcome).toMatchObject({ outcome: "waiting" });
		expect(calling.laps()).toEqual(["lap 0"]);
		if (outcome.outcome !== "waiting") throw new Error(outcome.outcome);
		await reply(caller, outcome.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await deliveries(caller, outcome.askId)).toEqual([null]);
	});

	it("takes back a reply already handed to it, for the retry", async () => {
		const caller = callerIn(crypto.randomUUID());
		const calling = named("session-1:9");
		const call = core().askQuestion(caller, colour, undefined, calling.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await call).toMatchObject({ outcome: "replied", askId });
		expect(await deliveries(caller, askId)).toEqual([expect.any(String)]);

		// The client had cancelled the call as the reply went down its stream, and dropped it.
		await core().cancelCall(caller, "session-1:9");
		expect(await deliveries(caller, askId)).toEqual([null]);
		expect(
			await core().askQuestion(caller, colour, undefined, waiting(1_000), undefined),
		).toMatchObject({
			outcome: "replied",
			askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});
		expect(await deliveries(caller, askId)).toEqual([expect.any(String)]);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("isn't handed a reply when the cancel lands as the reply is about to be handed over", async () => {
		const caller = callerIn(crypto.randomUUID());
		const laps: string[] = [];
		// The caller still answers, but cancels the call on another request as the reply lands.
		const wait: Wait = {
			budgetMs: 30_000,
			keepAliveMs: 20_000,
			call: "session-1:12",
			progress: async (step) => {
				laps.push(`lap ${step}`);
				if (step === 1) await core().cancelCall(caller, "session-1:12");
			},
		};
		const logged = vi.spyOn(console, "log");
		const call = core().askQuestion(caller, colour, undefined, wait, undefined);
		const askId = await openedIn(caller);
		await until(() => laps.length === 1, "told the caller the first lap");
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Blue"] }],
		});
		expect(await call).toMatchObject({ outcome: "waiting", askId });
		expect(await deliveries(caller, askId)).toEqual([null]);
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map((line) => line.message)).toEqual([
			`The caller left ask ${askId} at lap 1, as its reply was about to be handed over: The caller cancelled the call on another request.`,
		]);
	});

	it("never takes back a reply the agent's next move on the ask showed it had", async () => {
		const caller = callerIn(crypto.randomUUID());
		const calling = named("session-1:13");
		const call = core().askQuestion(caller, colour, undefined, calling.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await reply(caller, askId, { outcome: "follow_up", question: "Which button?" });
		expect(await call).toMatchObject({ outcome: "replied", askId });
		// The agent answers what the person asked back: it had their question.
		const answered = await core().answerFollowUp(caller, { askId, answer: "The big one." });
		expect(answered).toMatchObject({ outcome: "started", askId });
		await core().cancelCall(caller, "session-1:13");
		expect(await deliveries(caller, askId)).toEqual([expect.any(String)]);
	});

	it("leaves a wait, and a reply handed to it, alone when its caller cancels another call, or another person cancels one of the same name", async () => {
		const caller = callerIn(crypto.randomUUID());
		const someoneElse = callerFor("ada", caller.space);
		const staying = named("session-1:10");
		const call = core().askQuestion(caller, colour, undefined, staying.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => staying.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:11");
		await core().cancelCall(caller, "session-2:10");
		await core().cancelCall(someoneElse, "session-1:10");
		const asked = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });
		expect(asked.status === 200 && asked.body.waiting).toBe(true);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await call).toMatchObject({ outcome: "replied", askId });
		expect(staying.laps()).toEqual(["lap 0", "lap 1"]);
		await core().cancelCall(someoneElse, "session-1:10");
		expect(await deliveries(caller, askId)).toEqual([expect.any(String)]);
	});

	describe("once the reply was handed over", () => {
		/**
		 * How long after a reply is handed over a cancel of its call still takes it back: the race
		 * between the reply going down the call's stream and the client's cancel coming in.
		 */
		const WINDOW_MS = 30_000;

		/** Runs `act` with the clock, in the core and in every space, at `when`; timers run as ever. */
		const atTime = async <A>(when: number, act: () => Promise<A>): Promise<A> => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(when);
			try {
				return await act();
			} finally {
				vi.useRealTimers();
			}
		};

		/** A named call handed the person's reply, and when the space marked it handed over. */
		const handedOver = async (call: string) => {
			const caller = callerIn(crypto.randomUUID());
			const calling = named(call);
			const asking = core().askQuestion(caller, colour, undefined, calling.wait, undefined);
			const askId = await openedIn(caller);
			await until(() => calling.laps().length === 1, "told the caller the first lap");
			await reply(caller, askId, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Red"] }],
			});
			expect(await asking).toMatchObject({ outcome: "replied", askId });
			const [deliveredAt] = await deliveries(caller, askId);
			if (deliveredAt === null || deliveredAt === undefined) throw new Error("Not handed over.");
			return { caller, askId, deliveredAt };
		};

		it("a cancel 30 s after the handover takes the reply back, and the retry gets it", async () => {
			const { caller, askId, deliveredAt } = await handedOver("session-1:20");
			await atTime(Date.parse(deliveredAt) + WINDOW_MS, () =>
				core().cancelCall(caller, "session-1:20"),
			);
			expect(await deliveries(caller, askId)).toEqual([null]);
			expect(
				await core().askQuestion(caller, colour, undefined, waiting(1_000), undefined),
			).toMatchObject({
				outcome: "replied",
				askId,
				reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
			});
			expect(await asksIn(caller)).toEqual([askId]);
		}, 20_000);

		it("a cancel later than that leaves the reply delivered, and the same question again is a new ask", async () => {
			const { caller, askId, deliveredAt } = await handedOver("session-1:21");
			// The MCP spec lets a receiver ignore a cancel of a request it has answered: the client may
			// well have used the answer, and the person's reply mustn't come back as a new one.
			await atTime(Date.parse(deliveredAt) + WINDOW_MS + 1, () =>
				core().cancelCall(caller, "session-1:21"),
			);
			expect(await deliveries(caller, askId)).toEqual([deliveredAt]);
			const again = await core().askQuestion(caller, colour, undefined, waiting(1_000), undefined);
			expect(again).toMatchObject({ outcome: "waiting" });
			if (again.outcome !== "waiting") throw new Error(again.outcome);
			expect(again.askId).not.toBe(askId);
			expect(await asksIn(caller)).toEqual([askId, again.askId].toSorted());
		}, 20_000);
	});

	it("stops an answer to a follow-up waiting, and its retry rejoins the answer and gets the decision that closed the ask", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Which page?" });
		const calling = named("session-1:30");
		const answering = core().answerFollowUp(
			caller,
			{ askId, answer: "The landing page." },
			calling.wait,
		);
		await theirTurn(caller, askId, 2);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:30");
		expect(await answering).toMatchObject({ outcome: "waiting", askId });
		expect(calling.laps()).toEqual(["lap 0"]);
		// The person decides, which closes the ask, while no one waits.
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Blue"] }],
		});
		expect(
			await core().answerFollowUp(caller, { askId, answer: "The landing page." }, waiting(1_000)),
		).toMatchObject({
			outcome: "replied",
			askId,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Blue"] }] },
		});
		expect(await deliveries(caller, askId)).toEqual([expect.any(String), expect.any(String)]);
		expect(await asksIn(caller)).toEqual([askId]);
	}, 20_000);

	it("stops an answer to a follow-up waiting, and its retry gets the person's next question rather than answering again over it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const calling = named("session-1:31");
		const answering = core().answerFollowUp(caller, { askId, answer: "Because." }, calling.wait);
		await theirTurn(caller, askId, 2);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:31");
		expect(await answering).toMatchObject({ outcome: "waiting", askId });
		await reply(caller, askId, { outcome: "follow_up", question: "Because of what?" });
		expect(
			await core().answerFollowUp(caller, { askId, answer: "Because." }, waiting(1_000)),
		).toMatchObject({
			outcome: "replied",
			askId,
			reply: { outcome: "follow_up", question: "Because of what?" },
		});
		// One answer, as the agent made one move: the retry recorded nothing.
		const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });
		if (read.status !== 200) throw new Error(String(read.status));
		expect(read.body.thread.map((entry) => entry.author)).toEqual(["human", "agent", "human"]);
	}, 20_000);

	it("records an answer the same as the last as a new move once the person's reply to the last reached the agent", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const answering = core().answerFollowUp(caller, { askId, answer: "Because." }, waiting());
		await theirTurn(caller, askId, 2);
		await reply(caller, askId, { outcome: "follow_up", question: "Really?" });
		expect(await answering).toMatchObject({ outcome: "replied", askId });
		// The agent had their second question, so the same words again answer it.
		expect(await core().answerFollowUp(caller, { askId, answer: "Because." })).toMatchObject({
			outcome: "started",
			askId,
			turn: 4,
		});
		const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });
		if (read.status !== 200) throw new Error(String(read.status));
		expect(read.body.thread.map((entry) => entry.author)).toEqual([
			"human",
			"agent",
			"human",
			"agent",
		]);
	});

	it("stops an answer to a briefing waiting, and its retry rejoins the answers and gets the replies", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().sendBriefing(caller, storage);
		if (opened.outcome !== "started") throw new Error(opened.outcome);
		const { askId } = opened;
		await reply(caller, askId, { outcome: "responded", points: [{ point: "2", text: "Which?" }] });
		const answers = { askId, answers: [{ point: "2", answer: "The images bucket." }] };
		const calling = named("session-1:40");
		const answering = core().answerBriefing(caller, answers, calling.wait);
		await theirTurn(caller, askId, 2);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:40");
		expect(await answering).toMatchObject({ outcome: "waiting", askId });
		expect(calling.laps()).toEqual(["lap 0"]);
		await reply(caller, askId, {
			outcome: "responded",
			points: [
				{ point: "1", resolved: true },
				{ point: "2", resolved: true },
			],
		});
		expect(await core().answerBriefing(caller, answers, waiting(1_000))).toMatchObject({
			outcome: "replied",
			askId,
			message: expect.stringMatching(/^Resolved: briefing "Where things are kept"/),
		});
		expect(await asksIn(caller)).toEqual([askId]);
	}, 20_000);
});
