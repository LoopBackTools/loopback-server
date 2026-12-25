import type {
	ActionInput,
	PermissionInput,
	PlanReviewInput,
	QuestionInput,
	Reply,
	ReviewInput,
} from "@loopbacktools/contract";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { Predicate } from "effect";
import { ERASING_MESSAGE } from "../../src/core/domain/errors.ts";
import type { AskNamed, AskOutcome, Caller, Wait } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace, releaseWorkspace } from "./clock.ts";
import { personStub } from "./stores.ts";
import { ok } from "./answered.ts";
import type { JsonObject } from "../json.ts";

/**
 * What an agent asks of the core, through the binding as an edge reaches it. The person's side
 * answers through the same binding, as the inbox's edge would.
 */

const callerIn = (space: string) => callerFor("owner", space);

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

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

const access: ActionInput = { title: "Grant me access to the repo", project: "loopback" };

/** Plan mode's plan, as its hook passes it on. */
const farewell: PlanReviewInput = {
	plan: "# Plan: add farewell\n\n1. Write `farewell(name)` in greet.js.",
	planFile: "/Users/ada/.claude/plans/plan-farewell.md",
	session: "session-1",
	cwd: "/Users/ada/projects/loopback",
};

/** A tool call Claude Code asks permission for, as its hook passes it on. */
const runTests: PermissionInput = {
	tool: "Bash",
	input: JSON.stringify({ command: "pnpm test" }),
	session: "session-1",
	cwd: "/Users/ada/projects/loopback",
};

/** The space's one open ask, once a call still in flight has opened it. */
const openedIn = async (caller: Caller): Promise<string> => {
	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		const snapshot = ok(await core().Snapshots_read(caller, {}));
		const id = snapshot.body.open[0]?.id;

		if (id !== undefined) {
			return id;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(100);
	}

	throw new Error("No ask opened.");
};

/** Waits until the agent has made its move on an ask, so the person's reply comes after it. */
const theirTurn = async (caller: Caller, askId: string, entries: number) => {
	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });

		if (read.status === 200 && read.body.thread.length === entries) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(100);
	}

	throw new Error(`Ask ${askId} never reached ${entries} entries.`);
};

/**
 * What a call failed with. An RPC promise is settled into a plain one before anything inspects it:
 * reading a property of an RPC promise pipelines another call, which fails too, unhandled.
 */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: what a call rejects with is unknown, as use-unknown-in-catch-callback-variable has its callback take it, and naming it anything else is an assertion no-unsafe-type-assertion refuses
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
	call.then(
		() => {
			throw new Error("The call succeeded.");
		},
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
		(error: unknown) => error,
	);

const reply = async (caller: Caller, askId: string, given: Reply) => {
	const replied = await core().Asks_reply(caller, {
		id: askId,
		owner: caller.actor.id,
		reply: given,
	});

	if (replied.status !== 200) {
		throw new Error(JSON.stringify(replied));
	}
};

/** Waits until `ready` holds, as a call still in flight gets there, checking every 50 ms. */
const until = async (ready: () => boolean, what: string, tries = 100) => {
	for (let tried = 0; tried < tries; tried++) {
		if (ready()) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(50);
	}

	throw new Error(`Never ${what}.`);
};

/**
 * A wait as a blocking edge passes it, which writes down each lap the core tells its caller, as
 * `lap <step>`, each time it asks whether the caller is still there. Once `leave` is called, the
 * caller has gone, as an edge's client goes: the next `progress` rejects.
 */
const recording = (budgetMs = 10_000, keepAliveMs = 200) => {
	const heard: Array<string> = [];
	let left = false;

	const wait: Wait = {
		budgetMs,
		keepAliveMs,
		progress: async (step) => {
			heard.push(`lap ${step}`);

			if (left) {
				throw new Error("The agent's client went away.");
			}
		},
	};

	return {
		wait,
		laps: () => [...heard],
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

/** The lines among those a spy on a console method caught: the core runs in the Worker the tests run in. */
const linesIn = (logged: MockInstance<typeof console.warn>) =>
	logged.mock.calls.map(([line]) => {
		const written: JsonObject | undefined = line;

		return Predicate.isObjectOrArray(written) ? written : {};
	});

/** The core's warnings about ask `askId`, among the lines a spy on `console.warn` caught. */
const warningsIn = (logged: MockInstance<typeof console.warn>, askId: string) =>
	linesIn(logged).filter((line) => line["loopback.ask.id"] === askId);

/**
 * The core's notes that a caller left the wait on `askId`, among the lines a spy on `console.info`
 * caught: facts, each with the lap, whether a reply was about to be handed over, and what said the
 * caller had gone.
 */
const departuresIn = (logged: MockInstance<typeof console.info>, askId: string) =>
	linesIn(logged).filter(
		(line) => line["event"] === "core.caller_left" && line["loopback.ask.id"] === askId,
	);

/** A departure's note, as the lap, whether a reply was being handed over, and what said so. */
const departureOf = (line: JsonObject) => [
	line["loopback.lap"],
	line["loopback.handing_over"],
	line["loopback.departure"],
];

/** Every ask the space holds, open or closed, by id. */
const asksIn = async (caller: Caller) => {
	const { body } = ok(await core().Snapshots_read(caller, {}));

	return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
};

/**
 * The calls that open an ask and wait for the person, each with the client `claude-code 2.1.0`, the
 * kind it opens, and a reply the person may give it: the three openings, and the two the plugin's
 * hooks make.
 */
const OPENINGS: ReadonlyArray<
	readonly [
		tool: string,
		open: (caller: Caller, wait: Wait) => Promise<AskOutcome>,
		kind: AskNamed["kind"],
		answer: Reply,
	]
> = [
	[
		"ask_question",
		(caller, wait) => core().askQuestion(caller, colour, "claude-code 2.1.0", wait, undefined),
		"question",
		{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
	],
	[
		"request_review",
		(caller, wait) => core().requestReview(caller, tagline, "claude-code 2.1.0", wait, undefined),
		"review",
		{ outcome: "approved", version: 1 },
	],
	[
		"request_action",
		(caller, wait) => core().requestAction(caller, access, "claude-code 2.1.0", wait, undefined),
		"action",
		{ outcome: "done", version: 1 },
	],
	[
		"review_plan",
		(caller, wait) => core().reviewPlan(caller, farewell, "claude-code 2.1.0", wait, undefined),
		"review",
		{ outcome: "approved", version: 1 },
	],
	[
		"ask_permission",
		(caller, wait) => core().askPermission(caller, runTests, "claude-code 2.1.0", wait, undefined),
		"question",
		{ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Allow"] }] },
	],
];

describe("the agent's operations, through the binding", () => {
	it("brings a review's verdict, and says to send the next round", async () => {
		const caller = callerIn(crypto.randomUUID());
		const review = core().requestReview(caller, tagline, undefined, waiting(), undefined);
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			comment: "Warmer, please.",
		});
		expect(await review).toEqual({
			outcome: "replied",
			askId,
			kind: "review",
			reply: { outcome: "changes_requested", version: 1, comment: "Warmer, please." },
			message: `Changes requested: review "Tagline" (${askId}), round 1.\nComment: Warmer, please.\nNext: update_ask (askId "${askId}") with the next round.`,
		});
	});

	it.each([
		[
			"socket dropped",
			async (caller: Caller, askId: string) => {
				await runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) => {
					for (const socket of state.getWebSockets(`wait:${askId}`)) {
						socket.close(1012, "The store restarts.");
					}
				});
			},
		],
		["store restarted", async () => abortAllDurableObjects()],
	] as const)(
		"tells a call that was waiting, its %s, that a later release wrote on its ask, which can't be shown now",
		async (_how, reopens) => {
			const caller = callerIn(crypto.randomUUID());
			const asked = core().askQuestion(caller, colour, undefined, waiting(8000), undefined);
			const askId = await openedIn(caller);
			const store = personStub(caller.space, caller.actor.id);

			await expect
				.poll(() =>
					runInDurableObject(
						store,
						(_object, state) => state.getWebSockets(`wait:${askId}`).length,
					),
				)
				.toBe(1);

			await runInDurableObject(store, (_object, state) => {
				state.storage.sql.exec("UPDATE asks SET revision = 99 WHERE id = ?", askId);
			});
			await reopens(caller, askId);

			expect(await asked).toMatchObject({
				outcome: "refused",
				status: 404,
				code: "ask.unavailable",
			});
		},
	);

	it("carries a follow-up through to the decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			status: "completed",
			askId,
			reply: { outcome: "follow_up", question: "Why?" },
			message: `They asked back on review "Tagline" (${askId}): Why?\nNext: update_ask (askId "${askId}") with your answer in message. You can change the content in the same call.`,
		});
		const answering = core().updateAsk(caller, { askId, message: "Because." }, waiting());
		await theirTurn(caller, askId, 2);
		await reply(caller, askId, { outcome: "approved", version: 1, comment: "Fine" });
		expect(await answering).toEqual({
			outcome: "replied",
			askId,
			kind: "review",
			reply: { outcome: "approved", version: 1, comment: "Fine" },
			message: `Approved: review "Tagline" (${askId}), round 1.\nComment: Fine`,
		});
	});

	it("names the ask's kind, and the client that opened it, with every outcome", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await core().askQuestion(
			caller,
			colour,
			"claude-code 2.1.0",
			undefined,
			undefined,
		);

		expect(opened).toMatchObject({
			outcome: "started",
			kind: "question",
			client: "claude-code 2.1.0",
		});

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		await reply(caller, opened.askId, { outcome: "follow_up", question: "Why?" });

		const answering = core().updateAsk(
			caller,
			{ askId: opened.askId, message: "Because." },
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
		const review = await core().requestReview(caller, tagline, undefined, waiting(300), undefined);
		expect(review).toMatchObject({ outcome: "waiting", kind: "review" });
		expect(review).not.toHaveProperty("client");
	});

	it("starts an answer to a follow-up as a task on the agent's turn", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		await reply(caller, opened.askId, { outcome: "follow_up", question: "Why?" });

		const answered = await core().updateAsk(caller, {
			askId: opened.askId,
			message: "Because.",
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
		expect(await core().updateAsk(caller, { askId: "missing", message: "Hello?" })).toEqual({
			outcome: "refused",
			status: 404,
			code: "not_found",
			message: 'No ask "missing".',
		});

		const question = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (question.outcome !== "started") {
			throw new Error(question.outcome);
		}

		await reply(caller, question.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		});
		expect(await core().updateAsk(caller, { askId: question.askId, message: "Hello?" })).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message: "That ask is closed. Open a new ask for anything still to settle.",
		});

		expect(
			await core().requestReview(
				caller,
				{
					title: "A picture",
					content: [{ type: "image", uploadId: "nope" }],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toEqual({
			outcome: "refused",
			status: 422,
			code: "content.invalid",
			message: 'No uploaded image "nope". Upload it with create_upload first.',
		});
	});

	it("follows a task to its reply, polled as often as the edge says", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		expect(await core().followTask(caller, opened.taskId)).toEqual({
			taskId: opened.taskId,
			status: "working",
			createdAt: opened.at,
			lastUpdatedAt: opened.at,
			pollIntervalMs: 2000,
			message: "Waiting for the person to reply in Loopback.",
		});
		expect(await core().followTask(caller, opened.taskId, [3000, 12_000, 40_000])).toMatchObject({
			status: "working",
			pollIntervalMs: 3000,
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
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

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
		expect(await core().askQuestion(caller, colour, undefined, waiting(), undefined)).toMatchObject(
			{
				outcome: "replied",
				askId: opened.askId,
				reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
			},
		);
	});

	it("keeps a completed task completed when it is cancelled", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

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
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		for (const taskId of [
			"not-a-task",
			`${crypto.randomUUID()}:0`,
			`${opened.askId}:7`,
			`${opened.askId}:-1`,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await core().followTask(caller, taskId)).toBeNull();
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await core().cancelTask(caller, taskId)).toBeNull();
		}
	});

	it("stops waiting once its caller has gone, keeping the reply for the retry", async () => {
		const caller = callerIn(crypto.randomUUID());
		const began = Date.now();

		const gone = await core().askQuestion(
			caller,
			colour,
			undefined,
			{
				budgetMs: 30_000,
				keepAliveMs: 200,
				progress: async () => {
					throw new Error("The agent's client went away.");
				},
			},
			undefined,
		);

		expect(Date.now() - began).toBeLessThan(10_000);

		if (gone.outcome !== "waiting") {
			throw new Error(gone.outcome);
		}

		// The inbox stops showing an agent waiting.
		let stillWaiting = true;

		for (let tries = 0; stillWaiting && tries < 50; tries++) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			const ask = await core().Asks_read(caller, { id: gone.askId, owner: caller.actor.id });
			stillWaiting = ask.status === 200 && ask.body.waiting;

			if (stillWaiting) {
				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await pause(50);
			}
		}

		expect(stillWaiting).toBe(false);

		await reply(caller, gone.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Yes" }],
		});
		expect(await core().askQuestion(caller, colour, undefined, waiting(), undefined)).toMatchObject(
			{
				outcome: "replied",
				askId: gone.askId,
				reply: {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: [], text: "Yes" }],
				},
			},
		);
	});

	it("asked only to continue, rejoins an ask its wait left, and opens nothing new", async () => {
		const caller = callerIn(crypto.randomUUID());
		const left = await core().askQuestion(caller, colour, undefined, waiting(300), undefined);

		if (left.outcome !== "waiting") {
			throw new Error(left.outcome);
		}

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

		// Anything new opens nothing, and says so.
		const asks = async () => {
			const { body } = ok(await core().Snapshots_read(caller, {}));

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
				{ ...tagline, title: "Warmer tagline" },
				undefined,
				undefined,
				"continue",
			),
		).toEqual({ outcome: "not_opened" });
		expect(await asks()).toEqual(before);
	});

	it("carries a wait through a restart of its space", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = core().askQuestion(caller, colour, undefined, waiting(), undefined);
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
		const call = core().askQuestion(caller, colour, undefined, waiting(), undefined);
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

	it("answers a wait whose store is erased under it 401, as its person can no longer be reached", async () => {
		const caller = callerIn(crypto.randomUUID());
		const asking = core().askQuestion(caller, colour, undefined, waiting(), undefined);
		await openedIn(caller);
		await pause(300);
		await core().erase(caller.space);
		// Its wait reconnects to a store that no longer knows whose it is, which refuses it.
		expect(await asking).toEqual({
			outcome: "refused",
			status: 401,
			code: "auth.unauthorized",
			message: ERASING_MESSAGE,
		});
	});

	it("runs nothing it can't read from an edge newer than itself, and keeps nothing", async () => {
		const caller = callerIn(crypto.randomUUID());

		const fromTheFuture = {
			title: "A hologram",
			content: [{ type: "hologram", text: "?" }],
			project: "loopback",
		};

		const logged = vi.spyOn(console, "error");
		// @ts-expect-error A hologram is a block from a newer revision, which no caller here could send.
		const failure = await failureOf(core().requestReview(caller, fromTheFuture));
		const died = linesIn(logged).filter((line) => line["event"] === "core.call_died");
		logged.mockRestore();
		// The call dies, logged once, here, and its caller is told only that, and the incident the
		// core's line names: why the store couldn't read what it was sent is the core's to log, and
		// could quote it.
		expect(failure).toBeInstanceOf(Error);
		expect(failure).toMatchObject({
			remote: true,
			error: { code: "CallDied", message: "The call died. The callee logged why." },
		});
		expect(died).toEqual([expect.objectContaining({ "service.name": "loopback-core" })]);
		expect(failure).toHaveProperty(["error", "incident"], died[0]?.["loopback.incident.id"]);
		expect(JSON.stringify(died)).not.toContain("hologram");
		expect(await core().Snapshots_read(caller, {})).toEqual({
			status: 200,
			body: { open: [], recent: [] },
		});
	});
});

/** Whether the caller's own store shows an agent waiting on the ask. */
const waitingOn = async (caller: Caller, askId: string) => {
	const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });

	if (read.status !== 200) {
		throw new Error(JSON.stringify(read));
	}

	return read.body.waiting;
};

/** When the person's reply on the ask was marked as the agent's, if it was. */
const handedOverAt = (caller: Caller, askId: string) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		state.storage.sql
			.exec<{ delivered: string | null }>(
				"SELECT delivered_at AS delivered FROM entries WHERE ask_id = ? AND seq > 0",
				askId,
			)
			.toArray()
			.map((row) => row.delivered),
	);

/** A task opened by a question, as a client with Tasks opens one. */
const taskOf = async (caller: Caller) => {
	const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

	if (opened.outcome !== "started") {
		throw new Error(opened.outcome);
	}

	return opened;
};

/** Polls until `check` holds, for up to `ms`. */
const eventually = async (check: () => Promise<boolean>, ms = 2000) => {
	const deadline = Date.now() + ms;

	// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
	while (!(await check())) {
		if (Date.now() > deadline) {
			return false;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(20);
	}

	return true;
};

const RED: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: ["Red"] }],
};

describe("a task's check, held", () => {
	it("holds until the person replies, then answers working at once, and a fresh check takes the reply", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		const started = Date.now();
		const held = core().followTask(caller, opened.taskId, undefined, waiting(5000));
		await pause(300);
		expect(await waitingOn(caller, opened.askId)).toBe(true);
		await reply(caller, opened.askId, RED);

		expect(await held).toMatchObject({
			taskId: opened.taskId,
			status: "working",
			pollIntervalMs: 250,
			message: "Waiting for the person to reply in Loopback.",
		});
		expect(Date.now() - started).toBeLessThan(4000);
		// The held check hands nothing over: its connection may be the one that died.
		expect(await handedOverAt(caller, opened.askId)).toEqual([null]);
		expect(await core().followTask(caller, opened.taskId, undefined, waiting(5000))).toMatchObject({
			status: "completed",
			reply: RED,
		});
		expect(await handedOverAt(caller, opened.askId)).not.toEqual([null]);
	});

	it("answers a quiet check working once its wait's budget runs out, to be made again within a second", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		const started = Date.now();

		expect(await core().followTask(caller, opened.taskId, undefined, waiting(400))).toMatchObject({
			status: "working",
			pollIntervalMs: 1000,
		});
		expect(Date.now() - started).toBeGreaterThanOrEqual(400);
		// Its socket stays open past its answer, for the next check's to open over it.
		expect(await waitingOn(caller, opened.askId)).toBe(true);
	});

	it("lets go as soon as its caller has gone, and shows no agent waiting", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		const started = Date.now();

		const gone: Wait = {
			budgetMs: 10_000,
			keepAliveMs: 100,
			progress: async () => {
				throw new Error("The client went.");
			},
		};

		expect(await core().followTask(caller, opened.taskId, undefined, gone)).toMatchObject({
			status: "working",
		});
		expect(Date.now() - started).toBeLessThan(2000);
		expect(await eventually(async () => !(await waitingOn(caller, opened.askId)))).toBe(true);
	});

	it("shows no agent waiting on a task's thread until its first check, nor once a check let go of it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		expect(await waitingOn(caller, opened.askId)).toBe(false);

		const gone: Wait = {
			budgetMs: 10_000,
			keepAliveMs: 100,
			progress: async () => {
				throw new Error("The client went.");
			},
		};

		await core().followTask(caller, opened.taskId, undefined, gone);
		expect(await eventually(async () => !(await waitingOn(caller, opened.askId)))).toBe(true);
	});

	it("answers a cancel made while it holds as cancelled, at once, and lets go", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		const started = Date.now();
		const held = core().followTask(caller, opened.taskId, undefined, waiting(5000));
		await pause(300);
		expect(await core().cancelTask(caller, opened.taskId)).toMatchObject({ status: "cancelled" });
		expect(await held).toMatchObject({ taskId: opened.taskId, status: "cancelled" });
		expect(Date.now() - started).toBeLessThan(3000);
		expect(await eventually(async () => !(await waitingOn(caller, opened.askId)))).toBe(true);
	});

	it("answers at once with a reply that is already there", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		await reply(caller, opened.askId, RED);
		const started = Date.now();

		expect(await core().followTask(caller, opened.taskId, undefined, waiting(5000))).toMatchObject({
			status: "completed",
			reply: RED,
		});
		expect(Date.now() - started).toBeLessThan(1000);
	});

	// The socket is kept 25 s past the answer: the test waits that out.
	it("lets go of a quiet check's socket 25 s after it answers, when no check follows", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await taskOf(caller);
		await core().followTask(caller, opened.taskId, undefined, waiting(100));
		const answered = Date.now();
		await pause(24_000);
		expect(await waitingOn(caller, opened.askId)).toBe(true);
		expect(await eventually(async () => !(await waitingOn(caller, opened.askId)), 5000)).toBe(true);
		expect(Date.now() - answered).toBeGreaterThanOrEqual(25_000);
	}, 40_000);
});

describe("a blocking call's caller, through the binding", () => {
	it.each(OPENINGS)(
		"%s, its caller gone before the ask is named, leaves the reply for its retry",
		async (_tool, open, kind, answer) => {
			const caller = callerIn(crypto.randomUUID());
			// Gone before the call reaches the core: the ask opens, and the wait's first lap finds no
			// one there.
			const gone = recording();
			gone.leave();
			const noted = vi.spyOn(console, "info");
			const warned = vi.spyOn(console, "warn");
			const outcome = await open(caller, gone.wait);

			if (outcome.outcome !== "waiting") {
				throw new Error(outcome.outcome);
			}

			expect(gone.laps()).toEqual(["lap 0"]);
			await reply(caller, outcome.askId, answer);
			expect(await deliveries(caller, outcome.askId)).toEqual([null]);
			const left = departuresIn(noted, outcome.askId);
			const warnings = warningsIn(warned, outcome.askId);
			noted.mockRestore();
			warned.mockRestore();
			// Noted once, as a fact, at the first lap: nothing warns of a caller that left.
			expect(left.map(departureOf)).toEqual([[0, false, "refused"]]);
			expect(warnings).toEqual([]);

			// The agent calls again with the same arguments: it rejoins the ask, and gets the reply.
			expect(await open(caller, waiting(1000))).toMatchObject({
				outcome: "replied",
				askId: outcome.askId,
				kind,
				client: "claude-code 2.1.0",
				reply: answer,
			});
			expect(await asksIn(caller)).toEqual([outcome.askId]);
		},
	);

	it("asks nothing of the caller of a call that opens nothing: one asked only to continue, or refused for its content", async () => {
		const caller = callerIn(crypto.randomUUID());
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
		expect([...notOpened.laps(), ...refused.laps()]).toEqual([]);
		expect(await asksIn(caller)).toEqual([]);
	});

	it("leaves a reply that lands after its caller went for the retry, which rejoins the ask and takes it", async () => {
		const caller = callerIn(crypto.randomUUID());
		// Laps far apart, so no lap finds the caller gone before the reply lands.
		const leaving = recording(30_000, 20_000);
		const logged = vi.spyOn(console, "info");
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
		// One note, for the measurement: which ask, which lap, at the handover, and that the caller's
		// callback refused, but never what it said.
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map(departureOf)).toEqual([[1, true, "refused"]]);
		expect(left[0]).toMatchObject({
			message: "A caller left its wait",
			"service.name": "loopback-core",
		});
		// A fact, which `loopback.departure` says all of: no failure, not even the rejection's type.
		expect(Object.keys(left[0] ?? {}).filter((key) => key.startsWith("exception."))).toEqual([]);
		expect(JSON.stringify(left)).not.toContain("The agent's client went away.");

		// The agent calls again with the same arguments: it rejoins the ask, and gets the reply.
		expect(
			await core().askQuestion(caller, colour, undefined, waiting(1000), undefined),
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
		const logged = vi.spyOn(console, "info");
		const call = core().askQuestion(caller, colour, undefined, leaving.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => leaving.laps().length >= 2, "told the caller two laps");
		leaving.leave();
		expect(await call).toMatchObject({ outcome: "waiting", askId });
		const lap = leaving.laps().length - 1;
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map(departureOf)).toEqual([[lap, false, "refused"]]);
		expect(JSON.stringify(left)).not.toContain("The agent's client went away.");
	});

	it("notes nothing of a caller that stays", async () => {
		const caller = callerIn(crypto.randomUUID());
		const staying = recording(30_000, 200);
		const logged = vi.spyOn(console, "info");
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

/**
 * A wait named `call`, as an edge names a 2025-era MCP tool call, with laps far apart, so only a
 * cancel of the call can stop it before the reply lands.
 */
const named = (call: string, budgetMs = 30_000) => {
	const recorded = recording(budgetMs, 20_000);
	const wait: Wait = { ...recorded.wait, call };

	return { ...recorded, wait };
};

/**
 * Runs `act` with the clock of the stores of `space` at `when`, where a cancel reads when it came
 * in; timers run as ever.
 */
const atTime = async <A>(space: string, when: number, act: () => Promise<A>): Promise<A> => {
	holdWorkspace(space, when);

	try {
		return await act();
	} finally {
		releaseWorkspace(space);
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

	if (deliveredAt === null || deliveredAt === undefined) {
		throw new Error("Not handed over.");
	}

	return { caller, askId, deliveredAt };
};

describe("a blocking call its caller cancels on another request", () => {
	it("stops waiting at once, and leaves the reply that lands then for the retry", async () => {
		const caller = callerIn(crypto.randomUUID());
		const calling = named("session-1:7");
		const logged = vi.spyOn(console, "info");
		const call = core().askQuestion(caller, colour, undefined, calling.wait, undefined);
		const askId = await openedIn(caller);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:7");
		// It ended before its next lap, 20 s off: only the cancel could have ended it.
		expect(await call).toMatchObject({ outcome: "waiting", askId });
		expect(calling.laps()).toEqual(["lap 0"]);
		const left = departuresIn(logged, askId);
		logged.mockRestore();
		expect(left.map(departureOf)).toEqual([[1, false, "cancelled"]]);

		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Blue"] }],
		});
		expect(await deliveries(caller, askId)).toEqual([null]);
		expect(
			await core().askQuestion(caller, colour, undefined, waiting(1000), undefined),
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

		if (outcome.outcome !== "waiting") {
			throw new Error(outcome.outcome);
		}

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
			await core().askQuestion(caller, colour, undefined, waiting(1000), undefined),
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
		const laps: Array<string> = [];

		// The caller still answers, but cancels the call on another request as the reply lands.
		const wait: Wait = {
			budgetMs: 30_000,
			keepAliveMs: 20_000,
			call: "session-1:12",
			progress: async (step) => {
				laps.push(`lap ${step}`);

				if (step === 1) {
					await core().cancelCall(caller, "session-1:12");
				}
			},
		};

		const logged = vi.spyOn(console, "info");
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
		expect(left.map(departureOf)).toEqual([[1, true, "cancelled"]]);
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
		const answered = await core().updateAsk(caller, { askId, message: "The big one." });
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

		it("a cancel 30 s after the handover takes the reply back, and the retry gets it", async () => {
			const { caller, askId, deliveredAt } = await handedOver("session-1:20");
			await atTime(caller.space, Date.parse(deliveredAt) + WINDOW_MS, () =>
				core().cancelCall(caller, "session-1:20"),
			);
			expect(await deliveries(caller, askId)).toEqual([null]);
			expect(
				await core().askQuestion(caller, colour, undefined, waiting(1000), undefined),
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
			await atTime(caller.space, Date.parse(deliveredAt) + WINDOW_MS + 1, () =>
				core().cancelCall(caller, "session-1:21"),
			);
			expect(await deliveries(caller, askId)).toEqual([deliveredAt]);
			const again = await core().askQuestion(caller, colour, undefined, waiting(1000), undefined);
			expect(again).toMatchObject({ outcome: "waiting" });

			if (again.outcome !== "waiting") {
				throw new Error(again.outcome);
			}

			expect(again.askId).not.toBe(askId);
			expect(await asksIn(caller)).toEqual([askId, again.askId].toSorted());
		}, 20_000);
	});

	it("stops an answer to a follow-up waiting, and its retry rejoins the answer and gets the decision that closed the ask", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Which page?" });
		const calling = named("session-1:30");

		const answering = core().updateAsk(
			caller,
			{ askId, message: "The landing page." },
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
			await core().updateAsk(caller, { askId, message: "The landing page." }, waiting(1000)),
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
		const opened = await core().requestReview(caller, tagline, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const calling = named("session-1:31");
		const answering = core().updateAsk(caller, { askId, message: "Because." }, calling.wait);
		await theirTurn(caller, askId, 2);
		await until(() => calling.laps().length === 1, "told the caller the first lap");
		await core().cancelCall(caller, "session-1:31");
		expect(await answering).toMatchObject({ outcome: "waiting", askId });
		await reply(caller, askId, { outcome: "follow_up", question: "Because of what?" });
		expect(
			await core().updateAsk(caller, { askId, message: "Because." }, waiting(1000)),
		).toMatchObject({
			outcome: "replied",
			askId,
			reply: { outcome: "follow_up", question: "Because of what?" },
		});
		// One answer, as the agent made one move: the retry recorded nothing.
		const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });

		if (read.status !== 200) {
			throw new Error(String(read.status));
		}

		expect(read.body.thread.map((entry) => entry.author)).toEqual(["human", "agent", "human"]);
	}, 20_000);

	it("records an answer the same as the last as a new move once the person's reply to the last reached the agent", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().requestReview(caller, tagline, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const answering = core().updateAsk(caller, { askId, message: "Because." }, waiting());
		await theirTurn(caller, askId, 2);
		await reply(caller, askId, { outcome: "follow_up", question: "Really?" });
		expect(await answering).toMatchObject({ outcome: "replied", askId });
		// The agent had their second question, so the same words again answer it.
		expect(await core().updateAsk(caller, { askId, message: "Because." })).toMatchObject({
			outcome: "started",
			askId,
			turn: 4,
		});
		const read = await core().Asks_read(caller, { id: askId, owner: caller.actor.id });

		if (read.status !== 200) {
			throw new Error(String(read.status));
		}

		expect(read.body.thread.map((entry) => entry.author)).toEqual([
			"human",
			"agent",
			"human",
			"agent",
		]);
	});
});
