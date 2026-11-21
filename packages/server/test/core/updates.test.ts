import type { Ask, Reply, UpdateInput } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { AGENT_OPERATIONS } from "../../src/edge/agent.ts";
import type { AgentCaller } from "../../src/edge/agent.ts";
import type { AskNamed, AskOutcome, Caller, Wait } from "../../src/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { ok } from "./answered.ts";

/**
 * Updates: something the person would want to know that needs no answer, through the binding as an
 * edge reaches the core. `send_update` opens one, and answers a call that waits at once; a call
 * without a wait, a client with Tasks, is answered with a task, which completes with the person's
 * first reply. Nothing comes back unless they ask something about it: asking back hands the update
 * to the agent, which answers in `update_ask`'s message and hands it back. The agent changes it in
 * place with `update_ask` while it's unread; once the person has read it, or dismissed it, it's
 * closed, and news goes in a new update. A retried call rejoins an update only while it's unread,
 * and an update is named to the caller's wait as any opened ask is, so a meter counts it. See
 * docs/agent-tools.md, "The tools" and "Threads, turns and rounds".
 */

const callerIn = (space: string): Caller => callerFor("owner", space);

/** A wait as a blocking edge passes it, alive every 200 ms. */
const waiting = (budgetMs = 10_000): Wait => ({
	budgetMs,
	keepAliveMs: 200,
	progress: async () => {},
});

/** A wait that writes down each ask the core names to it, as a meter's does. */
const naming = () => {
	const named: Array<AskNamed> = [];
	const wait: Wait = { ...waiting(), opened: (ask) => void named.push(ask) };

	return { wait, named };
};

/** The generic refusal of a move on a closed ask. */
const CLOSED = "That ask is closed. Open a new ask for anything still to settle.";

const deployed: UpdateInput = {
	title: "Deployed to staging",
	body: "All checks passed. Production goes out at 3pm.",
	project: "loopback",
};

/** What a closed update's next `update_ask` is told. */
const READ_ALREADY = "They've read that update. Send news in a new send_update.";

const answer = (caller: Caller, askId: string, given: Reply) =>
	core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

const reply = async (caller: Caller, askId: string, given: Reply) => {
	const replied = await answer(caller, askId, given);

	if (replied.status !== 200) {
		throw new Error(JSON.stringify(replied));
	}

	return replied.body;
};

const read = async (caller: Caller, askId: string): Promise<Ask> => {
	const found = await core().Asks_read(caller, { id: askId, owner: "owner" });

	if (found.status !== 200) {
		throw new Error(JSON.stringify(found));
	}

	return found.body;
};

/** An outcome that must be done at once: an update sent, or a move that brings no reply. */
const done = async (outcome: Promise<AskOutcome>) => {
	const settled = await outcome;

	if (settled.outcome !== "done") {
		throw new Error(JSON.stringify(settled));
	}

	return settled;
};

/** An update sent in a space of its own, by a call that waits, as a client without Tasks makes it. */
const sent = async (input: UpdateInput = deployed, caller = callerIn(crypto.randomUUID())) => {
	const outcome = await done(core().sendUpdate(caller, input, undefined, waiting(), undefined));

	return { caller, ...outcome };
};

/** An outcome that must be a started task: the ask opened, or the move made, without a wait. */
const started = async (outcome: Promise<AskOutcome>) => {
	const settled = await outcome;

	if (settled.outcome !== "started") {
		throw new Error(JSON.stringify(settled));
	}

	return settled;
};

/** An update sent in a space of its own, followed as a task, as a client with Tasks sends it. */
const tasked = async (input: UpdateInput = deployed, caller = callerIn(crypto.randomUUID())) => {
	const outcome = await started(core().sendUpdate(caller, input, undefined, undefined, undefined));

	return { caller, ...outcome };
};

/** What a task tells its agent once it completes: the reply's text. */
const completedWith = async (caller: Caller, taskId: string) => {
	const view = await core().followTask(caller, taskId);

	if (view?.status !== "completed") {
		throw new Error(JSON.stringify(view));
	}

	return view.message;
};

/** Every ask in the caller's space, open or recently closed, by id. */
const asksIn = async (caller: Caller) => {
	const { body } = ok(await core().Snapshots_read(caller, {}));

	return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
};

const invalid = (message: string) =>
	({ outcome: "refused", status: 422, code: "content.invalid", message }) as const;

const replyInvalid = (message: string) =>
	({ status: 422, body: { code: "reply.invalid", message } }) as const;

describe("an update", () => {
	it("is sent at once to a call that waits, saying so in one line, and opens as version 1 for the person to read", async () => {
		const caller = callerIn(crypto.randomUUID());
		const content = [{ type: "markdown" as const, text: "- api: green\n- web: green" }];

		const outcome = await core().sendUpdate(
			caller,
			{ ...deployed, content },
			"claude-code 2.1.0",
			waiting(),
			undefined,
		);

		if (outcome.outcome !== "done") {
			throw new Error(JSON.stringify(outcome));
		}

		expect(outcome).toEqual({
			outcome: "done",
			askId: outcome.askId,
			kind: "update",
			client: "claude-code 2.1.0",
			message: `Sent: update "Deployed to staging" (${outcome.askId}).`,
		});
		const ask = await read(caller, outcome.askId);
		expect(ask).toMatchObject({
			kind: "update",
			status: "awaiting_human",
			version: 1,
			waiting: false,
			project: "loopback",
			prompt: { title: deployed.title, body: deployed.body, content },
			thread: [],
		});
		expect(ask).not.toHaveProperty("blocking");
	});

	it("is sent with its title alone", async () => {
		const { caller, askId } = await sent({ title: "Finished the migration", project: "loopback" });
		expect((await read(caller, askId)).prompt).toEqual({ title: "Finished the migration" });
	});

	it("is closed by being read", async () => {
		const { caller, askId } = await sent();
		expect(await reply(caller, askId, { outcome: "read", version: 1 })).toMatchObject({
			status: "closed",
			closedAt: expect.any(String),
			thread: [{ author: "human", reply: { outcome: "read", version: 1 } }],
		});
	});

	it("refuses a read of a version it has changed from with 409 ask.changed, and takes its latest", async () => {
		const { caller, askId } = await sent();
		await done(core().updateAsk(caller, { askId, title: "Deployed to production" }, undefined));
		expect(await answer(caller, askId, { outcome: "read", version: 1 })).toEqual({
			status: 409,
			body: {
				code: "ask.changed",
				message:
					"This ask changed while you were answering. Read it again and answer what it asks now.",
			},
		});
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", version: 2 });
		expect(await reply(caller, askId, { outcome: "read", version: 2 })).toMatchObject({
			status: "closed",
		});
	});

	it("is closed by being dismissed", async () => {
		const { caller, askId } = await sent();
		expect(await reply(caller, askId, { outcome: "dismissed" })).toMatchObject({
			status: "closed",
		});
	});

	it("is changed in place while it's unread: its next version, still the person's to read, answered at once", async () => {
		const { caller, askId } = await sent();
		const title = "Deployed to production";
		const body = "Went out at 3pm. Nothing to do.";
		expect(await core().updateAsk(caller, { askId, title, body }, waiting(600_000))).toEqual({
			outcome: "done",
			askId,
			kind: "update",
			message: `Changed update "Deployed to production" (${askId}), now version 2. Still theirs to read: what they reply reaches the task or call waiting on this update, if there is one.`,
		});
		const ask = await read(caller, askId);
		expect(ask).toMatchObject({
			kind: "update",
			status: "awaiting_human",
			version: 2,
			prompt: { title, body },
		});
		expect(ask.thread).toEqual([
			{
				author: "agent",
				replaced: {
					kind: "update",
					version: 1,
					prompt: { title: deployed.title, body: deployed.body },
				},
				at: expect.any(String),
			},
		]);

		// Its content too, as its third version, keeping the title and body it has.
		const content = [{ type: "markdown" as const, text: "Build 4127." }];
		await done(core().updateAsk(caller, { askId, content }, undefined));
		expect(await read(caller, askId)).toMatchObject({
			status: "awaiting_human",
			version: 3,
			prompt: { title, body, content },
		});
	});

	it("refuses a change once read, telling the agent to send news in a new update", async () => {
		const { caller, askId } = await sent();
		await reply(caller, askId, { outcome: "read", version: 1 });
		expect(await core().updateAsk(caller, { askId, title: "Deployed again" }, undefined)).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message: READ_ALREADY,
		});
		expect(await read(caller, askId)).toMatchObject({
			version: 1,
			prompt: { title: deployed.title },
		});
	});

	it("refuses a change once dismissed, as once read", async () => {
		const { caller, askId } = await sent();
		await reply(caller, askId, { outcome: "dismissed" });
		expect(await core().updateAsk(caller, { askId, body: "More." }, undefined)).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message: READ_ALREADY,
		});
	});

	it("refuses a change to an update the agent closed itself as any closed ask, not as read", async () => {
		const { caller, askId } = await sent();
		await done(core().closeAsk(caller, { askId, reason: "Superseded." }));
		expect(await core().updateAsk(caller, { askId, title: "Deployed again" }, undefined)).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message: CLOSED,
		});
	});

	it("rejoins a retried change made before it was read, answering what the change did", async () => {
		const { caller, askId } = await sent();
		const move = { askId, title: "Deployed to production" };
		const changed = await done(core().updateAsk(caller, move, undefined));
		await reply(caller, askId, { outcome: "read", version: 2 });
		expect(await core().updateAsk(caller, move, undefined)).toEqual(changed);
		expect(await read(caller, askId)).toMatchObject({ status: "closed", version: 2 });
	});

	it("refuses a field for another kind of ask, and an update's fields on another kind", async () => {
		const { caller, askId } = await sent();
		expect(await core().updateAsk(caller, { askId, steps: "Click it." }, undefined)).toEqual(
			invalid('"steps" is for actions, and this ask is an update.'),
		);
		expect(await core().updateAsk(caller, { askId, blocking: "Release" }, undefined)).toEqual(
			invalid('"blocking" is for questions, reviews and actions, and this ask is an update.'),
		);
		expect(await core().updateAsk(caller, { askId, summary: "Hm." }, undefined)).toEqual(
			invalid('"summary" is for reviews, and this ask is an update.'),
		);

		const question = await core().askQuestion(
			caller,
			{ questions: [{ question: "Ship it?" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (question.outcome !== "started") {
			throw new Error(JSON.stringify(question));
		}

		expect(
			await core().updateAsk(caller, { askId: question.askId, body: "More." }, undefined),
		).toEqual(invalid('"body" is for updates, and this ask is a question.'));
	});

	it("is closed by the agent, as any open ask is", async () => {
		const { caller, askId } = await sent();
		expect(await core().closeAsk(caller, { askId, reason: "Superseded." })).toEqual({
			outcome: "done",
			askId,
			kind: "update",
			message: `Closed update "Deployed to staging" (${askId}).`,
		});
		expect(await read(caller, askId)).toMatchObject({ status: "closed" });
	});

	it("rejoins the update a retried call sent, opening no second one", async () => {
		const first = await sent();

		const again = await done(
			core().sendUpdate(first.caller, deployed, undefined, waiting(), undefined),
		);

		expect(again).toEqual({
			outcome: "done",
			askId: first.askId,
			kind: "update",
			message: first.message,
		});
		expect(await asksIn(first.caller)).toEqual([first.askId]);
	});

	it("opens a new update for the same one sent again once the first is read or closed: a repeat is news", async () => {
		const closings = [
			[
				"read",
				(caller: Caller, askId: string) => reply(caller, askId, { outcome: "read", version: 1 }),
			],
			[
				"dismissed",
				(caller: Caller, askId: string) => reply(caller, askId, { outcome: "dismissed" }),
			],
			[
				"closed",
				(caller: Caller, askId: string) => done(core().closeAsk(caller, { askId, reason: "Old." })),
			],
		] as const;

		for (const [how, close] of closings) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const first = await sent();
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await close(first.caller, first.askId);

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const again = await done(
				core().sendUpdate(first.caller, deployed, undefined, waiting(), undefined),
			);

			expect(again.askId, how).not.toBe(first.askId);
			expect(again.message, how).toBe(`Sent: update "Deployed to staging" (${again.askId}).`);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await read(first.caller, again.askId), how).toMatchObject({
				status: "awaiting_human",
				version: 1,
				thread: [],
			});
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await asksIn(first.caller), how).toEqual([first.askId, again.askId].toSorted());
			// The new one is unread, so a retry of that call rejoins it.
			expect(
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				await done(core().sendUpdate(first.caller, deployed, undefined, waiting(), undefined)),
				how,
			).toMatchObject({ askId: again.askId });
		}
	});

	it("refuses content naming an upload the space doesn't hold, opening nothing", async () => {
		const caller = callerIn(crypto.randomUUID());

		const refused = await core().sendUpdate(
			caller,
			{ ...deployed, content: [{ type: "image", uploadId: "missing1" }] },
			undefined,
			undefined,
			undefined,
		);

		expect(refused).toMatchObject({ outcome: "refused", status: 422, code: "content.invalid" });
		expect(await asksIn(caller)).toEqual([]);
	});

	it("refuses an update larger than an ask may be", async () => {
		const caller = callerIn(crypto.randomUUID());

		const refused = await core().sendUpdate(
			caller,
			{ ...deployed, body: "x".repeat(300 * 1024) },
			undefined,
			undefined,
			undefined,
		);

		expect(refused).toMatchObject({ outcome: "refused", status: 422, code: "content.invalid" });
		expect(await asksIn(caller)).toEqual([]);
	});
});

describe("the person's reply on an update", () => {
	it("refuses answered on an update with 422, and every reply but read, a question back or dismissed", async () => {
		const { caller, askId } = await sent();
		expect(
			await answer(caller, askId, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Yes" }],
			}),
		).toEqual(replyInvalid('"answered" is a reply to a question, and this ask is an update.'));
		expect(await answer(caller, askId, { outcome: "approved", version: 1 })).toEqual(
			replyInvalid('"approved" is a reply to a review, and this ask is an update.'),
		);
		expect(await answer(caller, askId, { outcome: "done", version: 1 })).toEqual(
			replyInvalid('"done" is a reply to an action, and this ask is an update.'),
		);
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", thread: [] });
	});

	it("refuses read on any other kind of ask", async () => {
		const caller = callerIn(crypto.randomUUID());

		const question = await core().askQuestion(
			caller,
			{ questions: [{ question: "Ship it?" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (question.outcome !== "started") {
			throw new Error(JSON.stringify(question));
		}

		expect(await answer(caller, question.askId, { outcome: "read", version: 1 })).toEqual(
			replyInvalid('"read" is a reply to an update, and this ask is a question.'),
		);
	});

	it("refuses reading it twice, as any reply on a closed ask", async () => {
		const { caller, askId } = await sent();
		await reply(caller, askId, { outcome: "read", version: 1 });
		expect(await answer(caller, askId, { outcome: "read", version: 1 })).toMatchObject({
			status: 409,
			body: { code: "ask.closed" },
		});
	});
});

describe("asking back on an update", () => {
	const retries: UpdateInput = {
		title: "Webhook retries are live",
		body: "Failed deliveries retry five times, backing off.",
		project: "billing-api",
	};

	it("lets the person ask back on an update, and hands it to the agent", async () => {
		const { caller, askId } = await sent(retries);

		const ask = await reply(caller, askId, {
			outcome: "follow_up",
			question: "From one customer?",
		});

		expect(ask).toMatchObject({
			status: "awaiting_agent",
			thread: [
				{ author: "human", reply: { outcome: "follow_up", question: "From one customer?" } },
			],
		});
		// Theirs to read only once the agent has answered.
		expect(await answer(caller, askId, { outcome: "read", version: 1 })).toMatchObject({
			status: 409,
			body: { code: "ask.agent_turn" },
		});
	});

	it("hands the update back once the agent answers in message, its reply to come on a task", async () => {
		const { caller, askId } = await sent(retries);
		await reply(caller, askId, { outcome: "follow_up", question: "From one customer?" });

		const answered = await started(
			core().updateAsk(caller, { askId, message: "Three customers, one each." }, undefined),
		);

		expect(answered).toMatchObject({ askId, kind: "update", taskId: `${askId}:2`, turn: 2 });
		expect(await read(caller, askId)).toMatchObject({
			status: "awaiting_human",
			version: 1,
			thread: [
				{ author: "human", reply: { outcome: "follow_up" } },
				{ author: "agent", message: "Three customers, one each." },
			],
		});
		// Read once answered, the update closes, and the move's task hears it.
		await reply(caller, askId, { outcome: "read", version: 1 });
		expect(await completedWith(caller, answered.taskId)).toBe(
			`Read: update "Webhook retries are live" (${askId}).`,
		);
	});

	it("takes a new body with the answer, as the update's next version", async () => {
		const { caller, askId } = await sent(retries);
		await reply(caller, askId, { outcome: "follow_up", question: "From one customer?" });
		await started(
			core().updateAsk(
				caller,
				{ askId, message: "Three, as below.", body: "Retries came from three customers." },
				undefined,
			),
		);
		expect(await read(caller, askId)).toMatchObject({
			status: "awaiting_human",
			version: 2,
			prompt: { title: retries.title, body: "Retries came from three customers." },
		});
	});

	it("refuses an answer with no message after they asked back", async () => {
		const { caller, askId } = await sent(retries);
		await reply(caller, askId, { outcome: "follow_up", question: "From one customer?" });
		expect(await core().updateAsk(caller, { askId, body: "x" }, undefined)).toEqual(
			invalid("Answer what they asked in message."),
		);
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_agent", version: 1 });
	});
});

describe("an update followed as a task", () => {
	const retries: UpdateInput = {
		title: "Webhook retries are live",
		body: "Failed deliveries retry five times, backing off.",
		project: "billing-api",
	};

	it("answers a call without a wait, a client with Tasks, with a task that follows the update", async () => {
		const caller = callerIn(crypto.randomUUID());

		const outcome = await core().sendUpdate(
			caller,
			retries,
			"claude-code 2.1.0",
			undefined,
			undefined,
		);

		if (outcome.outcome !== "started") {
			throw new Error(JSON.stringify(outcome));
		}

		expect(outcome).toEqual({
			outcome: "started",
			taskId: `${outcome.askId}:0`,
			askId: outcome.askId,
			kind: "update",
			client: "claude-code 2.1.0",
			turn: 0,
			at: expect.any(String),
		});
		expect(await core().followTask(caller, outcome.taskId)).toMatchObject({
			status: "working",
			message: "Waiting for the person to reply in Loopback.",
		});
		expect(await read(caller, outcome.askId)).toMatchObject({
			status: "awaiting_human",
			waiting: true,
		});
	});

	it("completes when they ask back, with their question and the move owed", async () => {
		const { caller, askId, taskId } = await tasked(retries);
		await reply(caller, askId, { outcome: "follow_up", question: "From one customer?" });
		expect(await completedWith(caller, taskId)).toBe(
			[
				`They asked back on update "Webhook retries are live" (${askId}): From one customer?`,
				`Next: update_ask (askId "${askId}") with your answer in message. You can change the body in the same call.`,
			].join("\n"),
		);
	});

	it.each<readonly [string, Reply | "closed", (askId: string) => string]>([
		[
			"read",
			{ outcome: "read", version: 1 },
			(id) => `Read: update "Webhook retries are live" (${id}).`,
		],
		[
			"dismissed",
			{ outcome: "dismissed" },
			(id) =>
				`Dismissed: update "Webhook retries are live" (${id}). Carry on with your best judgement, or ask differently.`,
		],
		["closed by the agent", "closed", () => "You closed it."],
	])("completes when it's %s, in what any ask's reply says", async (_, ending, said) => {
		const { caller, askId, taskId } = await tasked(retries);

		if (ending === "closed") {
			await done(core().closeAsk(caller, { askId, reason: "Superseded." }));
		} else {
			await reply(caller, askId, ending);
		}

		expect(await completedWith(caller, taskId)).toBe(said(askId));
	});

	it("rejoins an update read since for a retried call whose first answer was lost, completing with the reading", async () => {
		const first = await tasked(retries);
		await reply(first.caller, first.askId, { outcome: "read", version: 1 });

		// The task's id never reached the agent, so it sends the same update again.
		const again = await started(
			core().sendUpdate(first.caller, retries, undefined, undefined, undefined),
		);

		expect(again).toMatchObject({ askId: first.askId, taskId: `${first.askId}:0` });
		expect(await asksIn(first.caller)).toEqual([first.askId]);
		expect(await completedWith(first.caller, again.taskId)).toBe(
			`Read: update "Webhook retries are live" (${first.askId}).`,
		);

		// Once the reading has reached it, the same update again is news.
		const news = await started(
			core().sendUpdate(first.caller, retries, undefined, undefined, undefined),
		);

		expect(news.askId).not.toBe(first.askId);
	});

	it("rejoins an unread update for a retried call, following it from the agent's latest change", async () => {
		const first = await tasked(retries);
		await done(
			core().updateAsk(
				first.caller,
				{ askId: first.askId, body: "Five times, then a day." },
				undefined,
			),
		);

		const again = await started(
			core().sendUpdate(first.caller, retries, undefined, undefined, undefined),
		);

		expect(again).toMatchObject({ askId: first.askId, taskId: `${first.askId}:1`, turn: 1 });
		expect(await asksIn(first.caller)).toEqual([first.askId]);
	});
});

/** An edge's agent call over the binding, through `surface`. */
const agentCaller = (caller: Caller, surface: "mcp" | "http" = "mcp"): AgentCaller => ({
	surface,
	access: {
		workspace: "default",
		space: caller.space,
		actor: caller.actor,
		role: caller.role,
		as: "agent",
	},
	caller,
	core: async () => core(),
	origin: "https://loopback.test",
	inbox: { home: (origin) => origin, url: ({ origin }) => origin },
	wait: waiting(300),
	failed: (error) => {
		throw error;
	},
});

/** The same, refused new asks, as a deployment past its limit is. */
const refusedNewAsks = (caller: Caller): AgentCaller => ({
	...agentCaller(caller),
	refuseNewAsk: () => {
		throw new Error("Subscribe to ask for more.");
	},
});

describe("send_update through the edge", () => {
	it("answers an MCP client with its line alone, and HTTP with the reply's JSON, its reply null", async () => {
		const caller = callerIn(crypto.randomUUID());
		const text = await AGENT_OPERATIONS.send_update(agentCaller(caller, "mcp"), deployed);
		const [askId] = await asksIn(caller);
		expect(text).toEqual({
			status: 200,
			contentType: "text/plain",
			body: `Sent: update "Deployed to staging" (${askId}).`,
		});
		const other = callerIn(crypto.randomUUID());
		const json = await AGENT_OPERATIONS.send_update(agentCaller(other, "http"), deployed);
		const [otherId] = await asksIn(other);
		expect(json).toEqual({
			status: 200,
			contentType: "application/json",
			body: {
				askId: otherId,
				reply: null,
				message: `Sent: update "Deployed to staging" (${otherId}).`,
			},
		});
	});

	it("answers content the space refuses with 422: its message alone to MCP, its problem over HTTP", async () => {
		const caller = callerIn(crypto.randomUUID());
		const unshown = { ...deployed, content: [{ type: "image" as const, uploadId: "missing1" }] };
		const message = 'No uploaded image "missing1". Upload it with create_upload first.';
		expect(await AGENT_OPERATIONS.send_update(agentCaller(caller, "mcp"), unshown)).toEqual({
			status: 422,
			contentType: "text/plain",
			body: message,
		});
		expect(await AGENT_OPERATIONS.send_update(agentCaller(caller, "http"), unshown)).toEqual({
			status: 422,
			contentType: "application/json",
			body: { code: "content.invalid", message },
		});
	});
});

describe("send_update for a caller refused new asks", () => {
	it("opens nothing, and is answered with the refusal", async () => {
		const caller = callerIn(crypto.randomUUID());
		await expect(AGENT_OPERATIONS.send_update(refusedNewAsks(caller), deployed)).rejects.toThrow(
			"Subscribe to ask for more.",
		);
		expect(await asksIn(caller)).toEqual([]);
		expect(await core().sendUpdate(caller, deployed, undefined, undefined, "continue")).toEqual({
			outcome: "not_opened",
		});
		expect(await asksIn(caller)).toEqual([]);
	});

	it("still rejoins the update a retried call sent", async () => {
		const { caller, askId } = await sent();
		expect(await AGENT_OPERATIONS.send_update(refusedNewAsks(caller), deployed)).toEqual({
			status: 200,
			contentType: "text/plain",
			body: `Sent: update "Deployed to staging" (${askId}).`,
		});
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("refuses the same update sent again once the first is read, as a new one", async () => {
		const { caller, askId } = await sent();
		await reply(caller, askId, { outcome: "read", version: 1 });
		await expect(AGENT_OPERATIONS.send_update(refusedNewAsks(caller), deployed)).rejects.toThrow(
			"Subscribe to ask for more.",
		);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("still lets the agent change an update it sent, as update_ask", async () => {
		const { caller, askId } = await sent();
		expect(
			await AGENT_OPERATIONS.update_ask(refusedNewAsks(caller), { askId, body: "Rolled back." }),
		).toEqual({
			status: 200,
			contentType: "text/plain",
			body: `Changed update "Deployed to staging" (${askId}), now version 2. Still theirs to read: what they reply reaches the task or call waiting on this update, if there is one.`,
		});
	});
});

describe("an update named to the caller's wait", () => {
	it("is named once as it opens, and once to a retry that rejoins it, as an opening's ask is", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = naming();

		const sentOne = await done(
			core().sendUpdate(caller, deployed, "claude-code 2.1.0", first.wait, undefined),
		);

		expect(first.named).toEqual([
			{ askId: sentOne.askId, kind: "update", client: "claude-code 2.1.0" },
		]);

		for (const mode of [undefined, "continue"] as const) {
			const retry = naming();

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const rejoined = await done(
				core().sendUpdate(caller, deployed, "claude-code 2.1.0", retry.wait, mode),
			);

			expect(rejoined.askId, String(mode)).toBe(sentOne.askId);
			expect(retry.named, String(mode)).toEqual([
				{ askId: sentOne.askId, kind: "update", client: "claude-code 2.1.0" },
			]);
		}

		expect(await asksIn(caller)).toEqual([sentOne.askId]);
	});

	it("names nothing it didn't open: a call asked only to continue, or refused for its content", async () => {
		const caller = callerIn(crypto.randomUUID());
		const notOpened = naming();
		expect(
			await core().sendUpdate(caller, deployed, undefined, notOpened.wait, "continue"),
		).toEqual({ outcome: "not_opened" });
		const refused = naming();
		expect(
			await core().sendUpdate(
				caller,
				{ ...deployed, content: [{ type: "image", uploadId: "missing1" }] },
				undefined,
				refused.wait,
				undefined,
			),
		).toMatchObject({ outcome: "refused", code: "content.invalid" });
		expect([...notOpened.named, ...refused.named]).toEqual([]);
		expect(await asksIn(caller)).toEqual([]);
	});

	it("is named through the edge's own wait, as a meter wrapping the core hears it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const heard = naming();

		const updateSent = await AGENT_OPERATIONS.send_update(
			{ ...agentCaller(caller), wait: heard.wait },
			deployed,
		);

		const [askId] = await asksIn(caller);
		expect(updateSent).toMatchObject({
			status: 200,
			body: `Sent: update "Deployed to staging" (${askId}).`,
		});
		expect(heard.named).toEqual([{ askId, kind: "update" }]);
	});
});
