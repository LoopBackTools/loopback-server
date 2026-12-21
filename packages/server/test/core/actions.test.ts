import type { ActionInput, Ask, Reply } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { AGENT_OPERATIONS } from "../../src/edge/agent.ts";
import type { AgentCaller } from "../../src/edge/agent.ts";
import type { AskOutcome, Caller, Wait } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { ok } from "./answered.ts";
import { Effect } from "effect";

/**
 * Actions: something only the person can do, outside the inbox, through the binding as an edge
 * reaches the core. They mark it done, with a note if they have something to say, and it closes; or
 * they say they can't and why, and the move is the agent's: another way with `update_ask`, or
 * `close_ask`. See docs/agent-tools.md, "Threads, turns and rounds" and "What the agent sees".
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

const stripeKey: ActionInput = {
	title: "Add STRIPE_KEY to the Loopback vault",
	steps: "In your password manager, open the Loopback vault and add an item named `STRIPE_KEY`.",
	project: "loopback",
};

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

/** An outcome that must be a started task: the ask opened, or the move made, without a wait. */
const started = async (outcome: Promise<AskOutcome>) => {
	const settled = await outcome;

	if (settled.outcome !== "started") {
		throw new Error(JSON.stringify(settled));
	}

	return settled;
};

/** An action asked for in a space of its own, followed as a task. */
const requested = async (
	input: ActionInput = stripeKey,
	caller = callerIn(crypto.randomUUID()),
) => {
	const opened = await started(
		core().requestAction(caller, input, undefined, undefined, undefined),
	);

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

/** Every ask in the caller's space, open or recently closed, by id. */
const asksIn = async (caller: Caller) => {
	const { body } = ok(await core().Snapshots_read(caller, {}));

	return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
};

const invalid = (message: string) =>
	({ outcome: "refused", status: 422, code: "content.invalid", message }) as const;

describe("an action", () => {
	it("opens as version 1 of what to do and how, for the person to do", async () => {
		const { caller, askId, kind } = await requested({ ...stripeKey, blocking: "Billing" });
		expect(kind).toBe("action");
		expect(await read(caller, askId)).toMatchObject({
			kind: "action",
			status: "awaiting_human",
			version: 1,
			blocking: "Billing",
			project: "loopback",
			prompt: { title: stripeKey.title, steps: stripeKey.steps },
			thread: [],
		});
	});

	it("done with a note closes, and reads as the spec's line", async () => {
		const { caller, askId, taskId } = await requested();

		const closed = await reply(caller, askId, {
			outcome: "done",
			version: 1,
			note: "item Stripe test",
		});

		expect(closed).toMatchObject({ status: "closed", closedAt: expect.any(String) });
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			reply: { outcome: "done", version: 1, note: "item Stripe test" },
			message: `Done: action "Add STRIPE_KEY to the Loopback vault" (${askId}). They wrote: "item Stripe test".`,
		});
	});

	it("done without a note, or with only spaces, says done and nothing else", async () => {
		for (const note of [undefined, "  "]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const { caller, askId, taskId } = await requested();
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await reply(
				caller,
				askId,
				note === undefined
					? { outcome: "done", version: 1 }
					: { outcome: "done", version: 1, note },
			);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await core().followTask(caller, taskId), String(note)).toMatchObject({
				status: "completed",
				message: `Done: action "Add STRIPE_KEY to the Loopback vault" (${askId}).`,
			});
		}
	});

	it("brings done to a call that waits for it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = core().requestAction(caller, stripeKey, "claude-code 2.1.0", waiting(), undefined);
		let askId: string | undefined;

		for (let tries = 0; tries < 50 && askId === undefined; tries++) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			askId = (await asksIn(caller))[0];

			if (askId === undefined) {
				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await pause(100);
			}
		}

		if (askId === undefined) {
			throw new Error("No action opened.");
		}

		await reply(caller, askId, { outcome: "done", version: 1, note: "item Stripe test" });
		expect(await call).toEqual({
			outcome: "replied",
			askId,
			kind: "action",
			client: "claude-code 2.1.0",
			reply: { outcome: "done", version: 1, note: "item Stripe test" },
			message: `Done: action "Add STRIPE_KEY to the Loopback vault" (${askId}). They wrote: "item Stripe test".`,
		});
	});

	it("can't reads the spec's two lines and leaves the agent's move", async () => {
		const { caller, askId, taskId } = await requested();
		await reply(caller, askId, {
			outcome: "cant_do",
			version: 1,
			reason: "no access to that vault",
		});
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_agent", version: 1 });
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			reply: { outcome: "cant_do", version: 1, reason: "no access to that vault" },
			message: [
				`Can't: action "Add STRIPE_KEY to the Loopback vault" (${askId}). They wrote: "no access to that vault".`,
				`Next: update_ask (askId "${askId}") with another way, or close_ask.`,
			].join("\n"),
		});
		// It's the agent's move: the person waits on it, except to dismiss the action.
		expect(await answer(caller, askId, { outcome: "done", version: 1 })).toMatchObject({
			status: 409,
			body: { code: "ask.agent_turn" },
		});
	});

	it("takes new steps with update_ask after a can't, handing it back as version 2", async () => {
		const { caller, askId, taskId } = await requested();
		await reply(caller, askId, {
			outcome: "cant_do",
			version: 1,
			reason: "no access to that vault",
		});
		await core().followTask(caller, taskId);

		const steps = "Add it to the Personal vault instead, and share the item with me.";

		const next = core().updateAsk(
			caller,
			{ askId, steps, message: "The Personal vault works as well." },
			waiting(),
		);

		await theirTurn(caller, askId, 2);
		const ask = await read(caller, askId);
		expect(ask).toMatchObject({
			kind: "action",
			status: "awaiting_human",
			version: 2,
			prompt: { title: stripeKey.title, steps },
		});
		expect(ask.thread[1]).toEqual({
			author: "agent",
			message: "The Personal vault works as well.",
			replaced: {
				kind: "action",
				version: 1,
				prompt: { title: stripeKey.title, steps: stripeKey.steps },
			},
			at: expect.any(String),
		});

		// Done on the steps they no longer see is refused; done on version 2 reaches the move's wait.
		expect(await answer(caller, askId, { outcome: "done", version: 1 })).toMatchObject({
			status: 409,
			body: { code: "ask.changed" },
		});
		await reply(caller, askId, { outcome: "done", version: 2, note: "shared it" });
		expect(await next).toMatchObject({
			outcome: "replied",
			askId,
			kind: "action",
			reply: { outcome: "done", version: 2, note: "shared it" },
			message: `Done: action "Add STRIPE_KEY to the Loopback vault" (${askId}). They wrote: "shared it".`,
		});
	});

	it("takes a new title alone after a can't, and a message alone", async () => {
		const retitled = await requested();
		await reply(retitled.caller, retitled.askId, { outcome: "cant_do", version: 1, reason: "No." });
		const title = "Add STRIPE_KEY to the Personal vault";

		const moved = await started(
			core().updateAsk(retitled.caller, { askId: retitled.askId, title }, undefined),
		);

		expect(moved.taskId).toBe(`${retitled.askId}:2`);
		expect(await read(retitled.caller, retitled.askId)).toMatchObject({
			status: "awaiting_human",
			version: 2,
			prompt: { title, steps: stripeKey.steps },
		});

		const told = await requested();
		await reply(told.caller, told.askId, { outcome: "cant_do", version: 1, reason: "No." });
		await started(
			core().updateAsk(told.caller, { askId: told.askId, message: "Try once more?" }, undefined),
		);
		expect(await read(told.caller, told.askId)).toMatchObject({
			status: "awaiting_human",
			version: 1,
		});
	});

	it("refuses a move after a can't that gives no other way", async () => {
		const { caller, askId } = await requested();
		await reply(caller, askId, { outcome: "cant_do", version: 1, reason: "No access." });
		expect(
			await core().updateAsk(caller, { askId, blocking: "Billing, still" }, undefined),
		).toEqual(invalid("Give them another way: new steps or a new title, or say it in message."));
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_agent", version: 1 });
	});

	it("is changed on the person's move without handing anything back", async () => {
		const { caller, askId } = await requested();
		const steps = "Open the vault from the menu bar.";
		expect(await core().updateAsk(caller, { askId, steps }, waiting(600_000))).toEqual({
			outcome: "done",
			askId,
			kind: "action",
			message: `Changed action "Add STRIPE_KEY to the Loopback vault" (${askId}), now version 2. Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});
		expect(await read(caller, askId)).toMatchObject({
			status: "awaiting_human",
			version: 2,
			prompt: { steps },
		});
	});

	it("is closed by the agent after a can't", async () => {
		const { caller, askId } = await requested();
		await reply(caller, askId, { outcome: "cant_do", version: 1, reason: "No access." });
		expect(await core().closeAsk(caller, { askId, reason: "I'll use test keys." })).toEqual({
			outcome: "done",
			askId,
			kind: "action",
			message: `Closed action "Add STRIPE_KEY to the Loopback vault" (${askId}).`,
		});
		expect(await read(caller, askId)).toMatchObject({ status: "closed" });
	});

	it("tells the agent what they asked back, and that it may change the steps", async () => {
		const { caller, askId, taskId } = await requested();
		await reply(caller, askId, { outcome: "follow_up", question: "Which vault?" });
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			message: [
				`They asked back on action "Add STRIPE_KEY to the Loopback vault" (${askId}): Which vault?`,
				`Next: update_ask (askId "${askId}") with your answer in message. You can change the steps in the same call.`,
			].join("\n"),
		});
	});

	it("refuses a field for another kind of ask, naming the kinds it is for", async () => {
		const { caller, askId } = await requested();
		expect(
			await core().updateAsk(
				caller,
				{ askId, content: [{ type: "markdown", text: "Here." }] },
				undefined,
			),
		).toEqual(invalid('"content" is for reviews and updates, and this ask is an action.'));
		expect(await core().updateAsk(caller, { askId, context: "More." }, undefined)).toEqual(
			invalid('"context" is for questions, and this ask is an action.'),
		);
	});
});

describe("the person's reply on an action", () => {
	it("refuses approved on an action with 422, and done on another kind", async () => {
		const { caller, askId } = await requested();
		expect(await answer(caller, askId, { outcome: "approved", version: 1 })).toEqual({
			status: 422,
			body: {
				code: "reply.invalid",
				message: '"approved" is a reply to a review, and this thread is an action.',
			},
		});
		expect(
			await answer(caller, askId, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Yes" }],
			}),
		).toEqual({
			status: 422,
			body: {
				code: "reply.invalid",
				message: '"answered" is a reply to a question, and this thread is an action.',
			},
		});

		const question = await started(
			core().askQuestion(
				caller,
				{ questions: [{ question: "Ship it?" }], project: "loopback" },
				undefined,
				undefined,
				undefined,
			),
		);

		for (const given of [
			{ outcome: "done", version: 1 },
			{ outcome: "cant_do", version: 1, reason: "No." },
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await answer(caller, question.askId, given), given.outcome).toEqual({
				status: 422,
				body: {
					code: "reply.invalid",
					message: `"${given.outcome}" is a reply to an action, and this thread is a question.`,
				},
			});
		}
	});

	it("refuses a can't that doesn't say why", async () => {
		const { caller, askId } = await requested();
		expect(await answer(caller, askId, { outcome: "cant_do", version: 1, reason: " " })).toEqual({
			status: 422,
			body: { code: "reply.invalid", message: "Say why they can't." },
		});
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human" });
	});

	it("may dismiss it on the agent's move", async () => {
		const { caller, askId } = await requested();
		await reply(caller, askId, { outcome: "cant_do", version: 1, reason: "No access." });
		expect(await reply(caller, askId, { outcome: "dismissed" })).toMatchObject({
			status: "closed",
		});
	});
});

/** An edge's agent call over the binding, refused new asks, as a deployment past its limit is. */
const refusedNewAsks = (caller: Caller): AgentCaller => ({
	surface: "mcp",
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
	feedback: undefined,
	run: Effect.runPromise,
	wait: () => waiting(300),
	failed: (error) => {
		throw error;
	},
	unsaid: () => {},
	refuse: (said) => {
		throw new Error(said.message);
	},
	refuseNewAsk: () => {
		throw new Error("Subscribe to ask for more.");
	},
});

describe("request_action for a caller refused new asks", () => {
	it("opens nothing, and is answered with the refusal", async () => {
		const caller = callerIn(crypto.randomUUID());
		await expect(
			AGENT_OPERATIONS.request_action(refusedNewAsks(caller), stripeKey),
		).rejects.toThrow("Subscribe to ask for more.");
		expect(await asksIn(caller)).toEqual([]);
		expect(await core().requestAction(caller, stripeKey, undefined, waiting(), "continue")).toEqual(
			{ outcome: "not_opened" },
		);
		expect(await asksIn(caller)).toEqual([]);
	});

	it("still rejoins the action a call whose wait ran out opened", async () => {
		const caller = callerIn(crypto.randomUUID());
		const left = await core().requestAction(caller, stripeKey, undefined, waiting(300), undefined);

		if (left.outcome !== "waiting") {
			throw new Error(JSON.stringify(left));
		}

		expect(left.message).toBe(
			[
				`No reply yet: action "Add STRIPE_KEY to the Loopback vault" (${left.askId}).`,
				"Next: request_action again with the same arguments, to keep waiting. It rejoins this ask.",
			].join("\n"),
		);
		const again = await AGENT_OPERATIONS.request_action(refusedNewAsks(caller), stripeKey);
		expect(again).toMatchObject({ status: 200, contentType: "text/plain" });
		expect(await asksIn(caller)).toEqual([left.askId]);
	});
});
