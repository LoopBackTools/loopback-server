import type {
	Ask,
	Question,
	QuestionAnswer,
	QuestionInput,
	Reply,
	ReviewInput,
	UpdateAskInput,
} from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import type { AskOutcome, Caller, Wait } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { ok } from "./answered.ts";

/**
 * An agent's own next move on an ask it opened, through the binding as an edge reaches the core:
 * answering what the person asked back, changing an open ask, and closing one. The person's side
 * answers through the same binding, as the inbox's edge would. See docs/agent-tools.md, "Threads,
 * turns and rounds".
 */

const callerIn = (space: string): Caller => callerFor("owner", space);

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** A wait as a blocking edge passes it, alive every 200 ms. */
const waiting = (budgetMs = 10_000): Wait => ({
	budgetMs,
	keepAliveMs: 200,
	progress: async () => {},
});

const database: Question = {
	question: "Which database should sessions live in?",
	header: "Database",
	options: [{ label: "Postgres" }, { label: "SQLite" }],
	recommended: "Postgres",
};

/** The same question, once the agent learnt D1 is on the table. */
const withD1: Question = {
	...database,
	options: [{ label: "Postgres" }, { label: "SQLite" }, { label: "D1" }],
	recommended: "D1",
};

const sessions: QuestionInput = { questions: [database], project: "loopback" };

const tagline: ReviewInput = {
	title: "Tagline",
	content: [{ type: "markdown", text: "Ask anything." }],
	project: "loopback",
};

const answered = (version: number, ...answers: Array<QuestionAnswer>) =>
	({ outcome: "answered", version, answers }) satisfies Reply;

const reply = async (caller: Caller, askId: string, given: Reply) => {
	const replied = await core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

	if (replied.status !== 200) {
		throw new Error(JSON.stringify(replied));
	}
};

const read = async (caller: Caller, askId: string): Promise<Ask> => {
	const found = await core().Asks_read(caller, { id: askId, owner: "owner" });

	if (found.status !== 200) {
		throw new Error(JSON.stringify(found));
	}

	return found.body;
};

/** An outcome that must be a started task: the ask opened, or the move made, without a wait. */
const started = async (outcome: Promise<AskOutcome>) => {
	const settled = await outcome;

	if (settled.outcome !== "started") {
		throw new Error(JSON.stringify(settled));
	}

	return settled;
};

/** A question asked, and followed as a task, in a space of its own. */
const asked = async (input: QuestionInput = sessions) => {
	const caller = callerIn(crypto.randomUUID());
	const opened = await started(core().askQuestion(caller, input, undefined, undefined, undefined));

	return { caller, ...opened };
};

/** Waits until the agent's move on an ask is recorded, so the person's reply comes after it. */
const theirTurn = async (caller: Caller, askId: string, entries: number) => {
	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		if ((await read(caller, askId)).thread.length === entries) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(100);
	}

	throw new Error(`Ask ${askId} never reached ${entries} entries.`);
};

/** The answer to an ask that no longer exists, or no longer takes a move. */
const closedRefusal = {
	outcome: "refused",
	status: 409,
	code: "ask.closed",
	message: "That ask is closed. Open a new ask for anything still to settle.",
} as const;

const invalid = (message: string) =>
	({ outcome: "refused", status: 422, code: "content.invalid", message }) as const;

describe("update_ask on the person's move", () => {
	it("changes the options as version 2, leaves the move theirs, and answers at once", async () => {
		const { caller, askId, taskId } = await asked();

		// A wait as long as the test: a call that waited for the person would never answer in time.
		const changed = await core().updateAsk(
			caller,
			{ askId, questions: [withD1] },
			waiting(600_000),
		);

		expect(changed).toEqual({
			outcome: "done",
			askId,
			kind: "question",
			message: `Changed question "Database" (${askId}), now version 2. Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});
		const ask = await read(caller, askId);
		expect(ask).toMatchObject({
			status: "awaiting_human",
			version: 2,
			prompt: { questions: [withD1] },
		});
		// The thread keeps the version the move replaced, so what the person saw is never lost.
		expect(ask.thread).toEqual([
			{
				author: "agent",
				replaced: { kind: "question", version: 1, prompt: { questions: [database] } },
				at: expect.any(String),
			},
		]);

		// Their reply still reaches the task that opened the ask.
		await reply(caller, askId, answered(2, { question: "Database", selected: ["D1"] }));
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			askId,
			message: `Answered: question "Database" (${askId}).\nDatabase: "D1" (your recommendation)`,
		});
	});

	it("is answered inline without a wait too, never as a task", async () => {
		const { caller, askId } = await asked();
		expect(await core().updateAsk(caller, { askId, questions: [withD1] })).toMatchObject({
			outcome: "done",
			askId,
		});
	});

	it("refuses an answer to the version it replaced with 409 ask.changed, then takes one to the new version", async () => {
		const { caller, askId, taskId } = await asked();
		await core().updateAsk(caller, { askId, questions: [withD1] });

		const stale = await core().Asks_reply(caller, {
			id: askId,
			owner: "owner",
			reply: answered(1, { question: "Database", selected: ["Postgres"] }),
		});

		expect(stale).toEqual({
			status: 409,
			body: {
				code: "ask.changed",
				message:
					"This thread changed while you were answering. Read it again and answer what it asks now.",
			},
		});
		// Nothing of the stale answer was kept.
		expect((await read(caller, askId)).thread.map((entry) => entry.author)).toEqual(["agent"]);

		const fresh = await core().Asks_reply(caller, {
			id: askId,
			owner: "owner",
			reply: answered(2, { question: "Database", selected: ["D1"] }),
		});

		expect(fresh).toMatchObject({ status: 200, body: { status: "closed", version: 2 } });
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			reply: answered(2, { question: "Database", selected: ["D1"] }),
		});
	});

	it("keeps a message as the agent's turn, at the same version", async () => {
		const { caller, askId } = await asked();
		expect(
			await core().updateAsk(caller, { askId, message: "Postgres is already running." }),
		).toEqual({
			outcome: "done",
			askId,
			kind: "question",
			message: `Sent your message on question "Database" (${askId}). Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});
		const ask = await read(caller, askId);
		expect(ask).toMatchObject({ status: "awaiting_human", version: 1 });
		expect(ask.thread).toEqual([
			{ author: "agent", message: "Postgres is already running.", at: expect.any(String) },
		]);
	});

	it("clears what blocks with an empty blocking, as a change that makes no new version", async () => {
		const { caller, askId } = await asked({ ...sessions, blocking: "Provisioning the store" });
		expect(await core().updateAsk(caller, { askId, blocking: "" })).toEqual({
			outcome: "done",
			askId,
			kind: "question",
			message: `Changed question "Database" (${askId}). Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});
		const ask = await read(caller, askId);
		expect(ask.version).toBe(1);
		expect(ask).not.toHaveProperty("blocking");
		await core().updateAsk(caller, { askId, blocking: "Deploying the API" });
		expect((await read(caller, askId)).blocking).toBe("Deploying the API");
	});

	it("changes a review's title and content as its next version", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, tagline, undefined, undefined, undefined),
		);

		const content = [{ type: "markdown", text: "Ask anything, from anywhere." }] as const;
		expect(
			await core().updateAsk(caller, {
				askId: opened.askId,
				title: "Tagline, again",
				content: [...content],
			}),
		).toMatchObject({
			outcome: "done",
			message: `Changed review "Tagline, again" (${opened.askId}), now version 2. Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});
		const ask = await read(caller, opened.askId);
		expect(ask).toMatchObject({
			version: 2,
			prompt: { title: "Tagline, again", content },
			thread: [
				{
					author: "agent",
					replaced: {
						kind: "review",
						version: 1,
						prompt: { title: "Tagline", content: tagline.content },
					},
				},
			],
		});
	});
});

describe("update_ask on the agent's move", () => {
	it("after the person asks back, refuses a move without a message, then hands the move back with one and brings their next reply", async () => {
		const { caller, askId, taskId } = await asked();
		await reply(caller, askId, { outcome: "follow_up", question: "What does the replica cost?" });
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			message: [
				`They asked back on question "Database" (${askId}): What does the replica cost?`,
				`Next: update_ask (askId "${askId}") with your answer in message. You can change the options in the same call.`,
			].join("\n"),
		});

		expect(await core().updateAsk(caller, { askId, questions: [withD1] })).toEqual(
			invalid("Answer what they asked in message."),
		);
		expect(await core().updateAsk(caller, { askId, message: " " })).toEqual(
			invalid("Answer what they asked in message."),
		);

		const answering = core().updateAsk(
			caller,
			{ askId, message: "About $20 a month.", questions: [withD1] },
			waiting(),
		);

		await theirTurn(caller, askId, 2);
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", version: 2 });
		await reply(caller, askId, answered(2, { question: "Database", selected: ["D1"] }));
		expect(await answering).toEqual({
			outcome: "replied",
			askId,
			kind: "question",
			reply: answered(2, { question: "Database", selected: ["D1"] }),
			message: `Answered: question "Database" (${askId}).\nDatabase: "D1" (your recommendation)`,
		});
	});

	it("says what to do next after a review was asked about, naming its content", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, tagline, undefined, undefined, undefined),
		);

		await reply(caller, opened.askId, { outcome: "follow_up", question: "Why?" });
		expect(await core().followTask(caller, opened.taskId)).toMatchObject({
			message: [
				`They asked back on review "Tagline" (${opened.askId}): Why?`,
				`Next: update_ask (askId "${opened.askId}") with your answer in message. You can change the content in the same call.`,
			].join("\n"),
		});
	});

	it("follows the reply to a move that hands back as a task on the agent's turn", async () => {
		const { caller, askId } = await asked();
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		expect(await core().updateAsk(caller, { askId, message: "Because." })).toMatchObject({
			outcome: "started",
			askId,
			kind: "question",
			taskId: `${askId}:2`,
			turn: 2,
		});
	});
});

describe("a retried update_ask", () => {
	it("rejoins the move it repeats, after the person replied, and is handed that reply", async () => {
		const { caller, askId } = await asked();
		await reply(caller, askId, { outcome: "follow_up", question: "Which one is cheaper?" });
		const move = { askId, message: "SQLite: it costs nothing." };
		expect(await core().updateAsk(caller, move)).toMatchObject({ outcome: "started", turn: 2 });
		// The person decides, which closes the ask, before the agent hears of it.
		await reply(caller, askId, answered(1, { question: "Database", selected: ["SQLite"] }));
		expect(await core().updateAsk(caller, move, waiting(1000))).toEqual({
			outcome: "replied",
			askId,
			kind: "question",
			reply: answered(1, { question: "Database", selected: ["SQLite"] }),
			message: `Answered: question "Database" (${askId}).\nDatabase: "SQLite"`,
		});
		// One move, as the agent made one: the retry recorded nothing.
		expect((await read(caller, askId)).thread.map((entry) => entry.author)).toEqual([
			"human",
			"agent",
			"human",
		]);
	});

	it("rejoins a change on the person's move, answering as it did, at the version it made", async () => {
		const { caller, askId } = await asked();
		const move = { askId, questions: [withD1] };
		const first = await core().updateAsk(caller, move);
		expect(await core().updateAsk(caller, move)).toEqual(first);
		const ask = await read(caller, askId);
		expect(ask.version).toBe(2);
		expect(ask.thread).toHaveLength(1);
	});

	it("rejoins a hand back the agent retries after changing the ask since, never undoing that change", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, tagline, undefined, undefined, undefined),
		);

		const { askId } = opened;
		await reply(caller, askId, { outcome: "follow_up", question: "Is it short enough?" });

		const handBack = {
			askId,
			message: "Shorter now.",
			content: [{ type: "markdown", text: "Ask." }],
		} satisfies UpdateAskInput;

		// A blocking call hands the move back, as version 2, and its wait runs out.
		expect(await core().updateAsk(caller, handBack, waiting(300))).toMatchObject({
			outcome: "waiting",
			message: expect.stringContaining("Next: update_ask again with the same arguments"),
		});
		// On the person's move, the agent changes the content again: version 3.
		const latest = [{ type: "markdown", text: "Ask anything." }] as const;
		await core().updateAsk(caller, { askId, content: [...latest] });
		// It calls again with the same arguments, as it was told to, and rejoins its hand back.
		expect(await core().updateAsk(caller, handBack)).toMatchObject({
			outcome: "started",
			taskId: `${askId}:2`,
			turn: 2,
		});
		const ask = await read(caller, askId);
		expect(ask).toMatchObject({ version: 3, prompt: { content: latest } });
		expect(ask.thread.map((entry) => (entry.author === "agent" ? entry.message : "human"))).toEqual(
			["human", "Shorter now.", undefined],
		);
		await reply(caller, askId, { outcome: "approved", version: 3 });
		expect(await core().followTask(caller, `${askId}:2`)).toMatchObject({
			status: "completed",
			reply: { outcome: "approved", version: 3 },
		});
	});

	it("rejoins a hand back whose fields a later move left alone, without saying it twice", async () => {
		const { caller, askId } = await asked();
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const handBack = { askId, message: "Because." };
		expect(await core().updateAsk(caller, handBack)).toMatchObject({ turn: 2 });
		await core().updateAsk(caller, { askId, questions: [withD1] });
		expect(await core().updateAsk(caller, handBack)).toMatchObject({
			outcome: "started",
			turn: 2,
		});
		const ask = await read(caller, askId);
		expect(ask.version).toBe(2);
		expect(ask.thread.map((entry) => entry.author)).toEqual(["human", "agent", "agent"]);
	});

	it("is a new move once the person's reply to the last reached the agent", async () => {
		const { caller, askId } = await asked();
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const move = { askId, message: "Because." };
		const first = await started(core().updateAsk(caller, move));
		await reply(caller, askId, { outcome: "follow_up", question: "Really?" });
		expect(await core().followTask(caller, first.taskId)).toMatchObject({ status: "completed" });
		expect(await core().updateAsk(caller, move)).toMatchObject({ outcome: "started", turn: 4 });
		expect((await read(caller, askId)).thread.map((entry) => entry.author)).toEqual([
			"human",
			"agent",
			"human",
			"agent",
		]);
	});
});

describe("close_ask", () => {
	it("closes the ask with the reason in its thread, and a task following it completes with one line", async () => {
		const { caller, askId, taskId } = await asked();
		expect(await core().closeAsk(caller, { askId, reason: "Settled in the code review." })).toEqual(
			{
				outcome: "done",
				askId,
				kind: "question",
				message: `Closed question "Database" (${askId}).`,
			},
		);
		const ask = await read(caller, askId);
		expect(ask).toMatchObject({ status: "closed", closedAt: expect.any(String) });
		expect(ask.thread).toEqual([
			{
				author: "agent",
				closed: "Settled in the code review.",
				origin: "agent",
				at: expect.any(String),
			},
		]);
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			askId,
			reply: null,
			message: "You closed it.",
		});
	});

	it("ends a call waiting on the ask with the same line", async () => {
		const caller = callerIn(crypto.randomUUID());
		const asking = core().askQuestion(caller, sessions, undefined, waiting(), undefined);
		let askId: string | undefined;

		for (let tries = 0; tries < 50 && askId === undefined; tries++) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			askId = ok(await core().Snapshots_read(caller, {})).body.open[0]?.id;

			if (askId === undefined) {
				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await pause(100);
			}
		}

		if (askId === undefined) {
			throw new Error("No ask opened.");
		}

		await core().closeAsk(caller, { askId, reason: "Overtaken." });
		expect(await asking).toEqual({
			outcome: "replied",
			askId,
			kind: "question",
			reply: null,
			message: "You closed it.",
		});
	});

	it("closes an ask on the agent's own move, and a retry with the same reason answers as it did", async () => {
		const { caller, askId } = await asked();
		await reply(caller, askId, { outcome: "follow_up", question: "Why?" });
		const close = { askId, reason: "I settled it another way." };
		const first = await core().closeAsk(caller, close);
		expect(first).toMatchObject({ outcome: "done" });
		expect(await core().closeAsk(caller, close)).toEqual(first);
		expect((await read(caller, askId)).thread.map((entry) => entry.author)).toEqual([
			"human",
			"agent",
		]);
	});
});

describe("on a closed ask", () => {
	it("refuses update_ask and close_ask with 409 ask.closed", async () => {
		const { caller, askId } = await asked();
		await reply(caller, askId, answered(1, { question: "Database", selected: ["Postgres"] }));
		expect(await core().updateAsk(caller, { askId, message: "One more thing." })).toEqual(
			closedRefusal,
		);
		expect(await core().closeAsk(caller, { askId, reason: "Stale." })).toEqual(closedRefusal);

		const agentClosed = await asked();
		await core().closeAsk(agentClosed.caller, { askId: agentClosed.askId, reason: "Stale." });
		expect(
			await core().updateAsk(agentClosed.caller, {
				askId: agentClosed.askId,
				questions: [withD1],
			}),
		).toEqual(closedRefusal);
		expect(
			await core().closeAsk(agentClosed.caller, { askId: agentClosed.askId, reason: "Other." }),
		).toEqual(closedRefusal);
	});

	it("refuses an ask that isn't there with 404", async () => {
		const caller = callerIn(crypto.randomUUID());

		const missing = {
			outcome: "refused",
			status: 404,
			code: "not_found",
			message: 'No ask "missing".',
		};

		expect(await core().updateAsk(caller, { askId: "missing", message: "Hello?" })).toEqual(
			missing,
		);
		expect(await core().closeAsk(caller, { askId: "missing", reason: "Gone." })).toEqual(missing);
	});
});

describe("a move that doesn't fit", () => {
	it("refuses a field for another kind, naming the kinds it is for", async () => {
		const { caller, askId } = await asked();
		expect(
			await core().updateAsk(caller, {
				askId,
				content: [{ type: "markdown", text: "Not a question's." }],
			}),
		).toEqual(invalid('"content" is for reviews and updates, and this ask is a question.'));

		const review = await started(
			core().requestReview(caller, tagline, undefined, undefined, undefined),
		);

		expect(await core().updateAsk(caller, { askId: review.askId, questions: [withD1] })).toEqual(
			invalid('"questions" is for questions, and this ask is a review.'),
		);
		// Nothing was changed by either.
		expect((await read(caller, askId)).version).toBe(1);
		expect((await read(caller, review.askId)).version).toBe(1);
	});

	it("refuses a move on a note the review doesn't have", async () => {
		const caller = callerIn(crypto.randomUUID());

		const review = await started(
			core().requestReview(caller, tagline, undefined, undefined, undefined),
		);

		expect(
			await core().updateAsk(caller, { askId: review.askId, notes: [{ id: "n1", done: true }] }),
		).toEqual(invalid('This review has no note "n1".'));
	});

	it("refuses a move on a note a question or an update doesn't have, naming it, and on an action, which takes none", async () => {
		const { caller, askId } = await asked();
		expect(await core().updateAsk(caller, { askId, notes: [{ id: "n1", done: true }] })).toEqual(
			invalid('This question has no note "n1".'),
		);

		const update = await started(
			core().sendUpdate(
				caller,
				{ title: "Halfway", project: "loopback" },
				undefined,
				undefined,
				undefined,
			),
		);

		expect(
			await core().updateAsk(caller, { askId: update.askId, notes: [{ id: "n1", reply: "So?" }] }),
		).toEqual(invalid('This update has no note "n1".'));

		const action = await started(
			core().requestAction(
				caller,
				{ title: "Add the key", project: "loopback" },
				undefined,
				undefined,
				undefined,
			),
		);

		expect(
			await core().updateAsk(caller, { askId: action.askId, notes: [{ id: "n1", done: true }] }),
		).toEqual(invalid('"notes" is for questions, reviews and updates, and this ask is an action.'));
	});

	it("refuses a move that changes nothing and says nothing", async () => {
		const { caller, askId } = await asked();

		const nothing = invalid(
			"This move changes nothing and says nothing: send what changed, or a message.",
		);

		expect(await core().updateAsk(caller, { askId })).toEqual(nothing);
		expect(await core().updateAsk(caller, { askId, questions: [database] })).toEqual(nothing);
		expect((await read(caller, askId)).thread).toEqual([]);
	});

	it("refuses questions that can't be asked together, as opening them would", async () => {
		const { caller, askId } = await asked();
		expect(
			await core().updateAsk(caller, {
				askId,
				questions: [database, { ...withD1, question: "Which cache?" }],
			}),
		).toEqual(invalid('Questions 1 and 2 share the header "Database". Give each its own.'));
	});
});

/** Board 1 as the agent sends it (spec 5.3). */
const BOARD = [
	"flowchart LR",
	'  stripe["Stripe<br>Outside"]',
	'  webhooks["webhooks<br>Worker"]',
	'  dead_letters["DEAD_LETTERS<br>R2 bucket"]',
	"  stripe -->|POST| webhooks",
	"  webhooks -->|after 6 attempts| dead_letters",
].join("\n");

/** Board 1 as a person edited and laid it out: a box and an arrow added, positions written. */
const EDITED = [
	"---",
	"positions:",
	"  stripe: [0, 170]",
	"  webhooks: [250, 170]",
	"  dead_letters: [750, 350]",
	"  alert_on_call: [500, 350]",
	"---",
	BOARD,
	'  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
	"  dead_letters --> alert_on_call",
	"",
].join("\n");

const AS_LEFT = "Diagram 1 as they left it, with where they put each box under positions:";

const board: ReviewInput = {
	title: "Webhook retries: proposed architecture",
	content: [{ type: "diagram", syntax: "mermaid", source: `${BOARD}\n` }],
	project: "billing-api",
};

/** What an agent reads of an ask with read_ask. */
const shownTo = async (caller: Caller, askId: string): Promise<string> => {
	const shown = await core().readAsk(caller, { askId });

	if (shown.outcome !== "read") {
		throw new Error(JSON.stringify(shown));
	}

	return shown.message;
};

describe("update_ask after the person edited a diagram", () => {
	it("takes the next round as they left it, and stops repeating their sources once it is sent", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, board, undefined, undefined, undefined),
		);

		await reply(caller, opened.askId, {
			outcome: "changes_requested",
			version: 1,
			comment: "Page someone.",
			diagrams: [{ block: 1, source: EDITED }],
		});

		// While the next round is owed, read_ask carries their source to the end.
		const owed = await shownTo(caller, opened.askId);

		expect(owed).toContain(
			"· They asked for changes on round 1, with 2 edits. Comment: Page someone.",
		);
		expect(owed.endsWith(`\n\n${AS_LEFT}\n\`\`\`mermaid\n${EDITED.trimEnd()}\n\`\`\``)).toBe(true);

		const next = [{ type: "diagram", syntax: "mermaid", source: EDITED }] as const;
		expect(
			await core().updateAsk(caller, { askId: opened.askId, content: [...next] }),
		).toMatchObject({
			outcome: "started",
		});

		const moved = await shownTo(caller, opened.askId);

		expect(moved).toContain("diagram 1 (mermaid):");
		expect(moved).not.toContain("as they left it");
		expect(await read(caller, opened.askId)).toMatchObject({
			version: 2,
			prompt: { content: next },
		});
	});

	it("keeps a note from round 1 on a node the next round keeps, still read as a node they added", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, board, undefined, undefined, undefined),
		);

		await reply(caller, opened.askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, region: "alert_on_call" }, text: "Who is paged?" }],
			diagrams: [{ block: 1, source: EDITED }],
		});

		const note = 'n1 on diagram 1, node "alert_on_call", which they added: Who is paged?';
		expect(await shownTo(caller, opened.askId)).toContain(`Open notes:\n${note} Your move.`);

		const next = [{ type: "diagram", syntax: "mermaid", source: EDITED }] as const;
		await core().updateAsk(caller, {
			askId: opened.askId,
			content: [...next],
			notes: [{ id: "n1", reply: "The on-call engineer." }],
		});

		expect(await shownTo(caller, opened.askId)).toContain(
			`Open notes:\n${note} You: The on-call engineer. Their move.`,
		);
	});
});

describe("read_ask once the person edited a diagram", () => {
	it("ends with each diagram as approved, after an approval with edits", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, board, undefined, undefined, undefined),
		);

		await reply(caller, opened.askId, {
			outcome: "approved",
			version: 1,
			diagrams: [{ block: 1, source: EDITED }],
		});

		const shown = await shownTo(caller, opened.askId);

		expect(shown).toContain(": approved with 2 edits.\n");
		expect(shown.split("\n\n").at(-1)).toBe(
			`Diagram 1 as they left it, approved as edited:\n\`\`\`mermaid\n${EDITED.trimEnd()}\n\`\`\``,
		);
	});

	it("counts a note's lines in the source the person left, and refuses a line only the version has", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().requestReview(caller, board, undefined, undefined, undefined),
		);

		await reply(caller, opened.askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, lines: { start: 3, end: 3 } }, text: "Why here?" }],
			diagrams: [{ block: 1, source: EDITED }],
		});

		// Line 3 of the source they left is a positions line; the version's is a box.
		expect(await shownTo(caller, opened.askId)).toContain(
			"Open notes:\nn1 on diagram 1, line 3 `stripe: [0, 170]`: Why here? Your move.",
		);

		// The same review again, in a space of its own, so it is a new ask and not this one rejoined.
		const elsewhere = callerIn(crypto.randomUUID());

		const other = await started(
			core().requestReview(elsewhere, board, undefined, undefined, undefined),
		);

		// Their source lost board 1's last line: it has 5, where the version has 6.
		const trimmed = `${BOARD.split("\n").slice(0, -1).join("\n")}\n`;

		expect(
			await core().Asks_reply(elsewhere, {
				id: other.askId,
				owner: "owner",
				reply: {
					outcome: "changes_requested",
					version: 1,
					notes: [{ on: { block: 1, lines: { start: 6, end: 6 } }, text: "And this?" }],
					diagrams: [{ block: 1, source: trimmed }],
				},
			}),
		).toEqual({
			status: 422,
			body: { code: "reply.invalid", message: "Block 1 has lines 1 to 5." },
		});
	});
});
