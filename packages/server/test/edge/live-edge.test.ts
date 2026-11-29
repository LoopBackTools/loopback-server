import type { Block, QuestionInput, Reply, UpdateAskInput } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { replySchema } from "../../src/edge/generated/schemas.gen.ts";
import type { JsonObject } from "../json.ts";
import { LIVE_EDGE, schemas } from "../edges/live.ts";
import { api, core, json, OWNER, roomOf } from "./helpers.ts";

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the live edge's button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "edge-test",
};

/**
 * A route's answer, and what the live edge would make of it: the body parsed against the schema that
 * edge's contract publishes for the status the route should give, sealed, so a key the schema doesn't
 * declare refuses the whole answer (`servedBody`, a 500 to its client). `refused` is `null` where
 * that edge would serve it. `text` is the body as the route sent it.
 */
const answerOf = async (path: string, init: RequestInit, status: number, schema: ZodType) => {
	const response = await api(path, init);
	const text = await response.text();
	const parsed = schema.safeParse(JSON.parse(text));

	return {
		path,
		status: response.status,
		wanted: status,
		refused: parsed.success ? null : parsed.error.issues,
		text,
	};
};

describe(`a core's REST answers, as the live edge (${LIVE_EDGE}) serves them`, () => {
	// A deployment may move its cores onto a release ahead of its edge, so for the whole rollout this code's
	// core answers that edge: every answer it gives must hold only what that edge's contract declares.
	it("hold nothing its sealed contract doesn't declare, while an agent waits with no connection open", async () => {
		const opened = await core().askQuestion(OWNER, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		// An older edge's plain check, with no wait: a lease holds the ask, as one every check through
		// the live edge takes during a rollout, so the ask shows an agent waiting with no connection.
		await core().followTask(OWNER, opened.taskId);
		const id = opened.askId;
		const until = new Date(Date.now() + 3_600_000).toISOString();

		const answers = [
			await answerOf("/whoami", {}, 200, schemas.whoamiSchema),
			await answerOf(
				"/events/tickets?feed=own",
				{ method: "POST" },
				201,
				schemas.eventTicketSchema,
			),
			await answerOf("/snapshot", {}, 200, schemas.snapshotSchema),
			await answerOf("/asks?open=true", {}, 200, schemas.askPageSchema),
			await answerOf("/asks?query=button", {}, 200, schemas.askPageSchema),
			await answerOf(`/asks/${id}?owner=owner`, {}, 200, schemas.askSchema),
			await answerOf("/agent/asks?query=button", {}, 200, schemas.agentSearchSchema),
			await answerOf(`/agent/asks/${id}`, {}, 200, schemas.agentReadSchema),
			await answerOf(`/asks/${id}/snooze?owner=owner`, json({ until }), 200, schemas.askSchema),
			await answerOf(
				`/asks/${id}/snooze?owner=owner`,
				{ method: "DELETE" },
				200,
				schemas.askSchema,
			),
			await answerOf("/people", {}, 200, schemas.peopleListSchema),
			await answerOf("/groups", {}, 200, schemas.groupListSchema),
			await answerOf(
				`/asks/${id}/reply?owner=owner`,
				json({ outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] }),
				200,
				schemas.askSchema,
			),
			await answerOf(`/asks/${id}/archive?owner=owner`, { method: "POST" }, 200, schemas.askSchema),
			await answerOf(
				`/asks/${id}/archive?owner=owner`,
				{ method: "DELETE" },
				200,
				schemas.askSchema,
			),
		];

		expect(answers.filter((answer) => answer.status !== answer.wanted)).toEqual([]);
		expect(answers.filter((answer) => answer.refused !== null)).toEqual([]);
	});
});

describe(`a share naming people, as the live edge (${LIVE_EDGE}) takes it`, () => {
	// `Audience.people` shipped in a core ahead of its edge, safe only while no audience could name
	// people before an edge that declares the key was live. The live edge is one now, so a share may
	// name people. `PUT /asks/{id}/audience` takes an `Audience` as its body, and that edge's contract
	// seals it, so a key it doesn't declare is still refused. This is that edge's own schema.
	const body = { workspace: false, groups: [], canDecide: false };

	it("takes a setAudience body that names people", () => {
		expect(schemas.audienceSchema.safeParse({ ...body, people: ["priya"] }).success).toBe(true);
	});

	it("refuses one with a key it doesn't declare, as an unknown key", () => {
		const refused = schemas.audienceSchema.safeParse({ ...body, planted: true });

		expect(refused.success).toBe(false);
		expect(refused.error?.issues.map((issue) => issue.code)).toEqual(["unrecognized_keys"]);
	});
});

/** A note the person leaves, on `on`. */
const note = (on: JsonObject) => ({ on, text: "Why?" });

/** A question's answer, its first question's first choice. */
const answers = [{ question: "1", selected: ["A"] }];

/**
 * A reply with a key an edge before notes doesn't declare, one case for each key: notes and replies on
 * a read or an answer, and a note on an update's body or a question's context.
 */
const NOTE_KEYS: ReadonlyArray<readonly [key: string, body: JsonObject]> = [
	["notes on a read", { outcome: "read", version: 1, notes: [note({ block: 1 })] }],
	["replies on a read", { outcome: "read", version: 1, replies: [{ note: "n1", text: "Still?" }] }],
	["notes on an answer", { outcome: "answered", version: 1, answers, notes: [note({ block: 1 })] }],
	[
		"replies on an answer",
		{ outcome: "answered", version: 1, answers, replies: [{ note: "n1", resolved: true }] },
	],
	[
		"a note on an update's body",
		{ outcome: "follow_up", version: 1, notes: [note({ block: "body", quote: "x" })] },
	],
	[
		"a note on a question's context",
		{ outcome: "follow_up", version: 1, notes: [note({ block: "context" })] },
	],
];

describe(`a reply with notes or replies, as the live edge (${LIVE_EDGE}) takes it`, () => {
	// The live edge parses a reply against its sealed schema before the core hears of it. It declares
	// these keys now, so a reply holding one reaches its core; a key it doesn't declare still doesn't.
	it.each(NOTE_KEYS)("%s: this edge and the live edge both take it", (_, body) => {
		expect(replySchema.safeParse(body).success).toBe(true);
		expect(schemas.replySchema.safeParse(body).success).toBe(true);
	});

	it("refuses one with a key it doesn't declare", () => {
		const body = { outcome: "read", version: 1, planted: true };

		expect(replySchema.safeParse(body).success).toBe(false);
		expect(schemas.replySchema.safeParse(body).success).toBe(false);
	});
});

/** A diagram as the person leaves it, with an arrow they added. */
const diagrams = [
	{ block: 1, source: "flowchart LR\n  stripe --> webhooks\n  webhooks --> alert\n" },
];

/**
 * A reply with a key the live edge's contract doesn't declare, one case for each: the reply without
 * it, and the key it adds. Edited diagrams go with a verdict on a review, or a question back on one.
 */
const NEW_KEYS: ReadonlyArray<readonly [key: string, without: JsonObject, added: JsonObject]> = [
	["diagrams on an approval", { outcome: "approved", version: 1 }, { diagrams }],
	[
		"diagrams on a request for changes",
		{ outcome: "changes_requested", version: 1, comment: "Page someone." },
		{ diagrams },
	],
	[
		"diagrams on a question back",
		{ outcome: "follow_up", version: 1, question: "Is this right?" },
		{ diagrams },
	],
];

describe(`a reply with a key the live edge (${LIVE_EDGE}) doesn't declare`, () => {
	// The live edge parses a reply against its sealed schema before the core hears of it, so a core
	// that takes these never holds one sent through it, and never answers that edge with one.
	it.each(NEW_KEYS)(
		"%s: this edge takes it, the live edge refuses it as an unknown key, and takes the same reply without it",
		(_, without, added) => {
			const body = { ...without, ...added };
			expect(replySchema.safeParse(body).success).toBe(true);
			const refused = schemas.replySchema.safeParse(body);
			expect(refused.success).toBe(false);

			expect(
				refused.error?.issues.map((issue) =>
					issue.code === "unrecognized_keys" ? issue.keys : issue.code,
				),
			).toEqual([Object.keys(added)]);

			expect(replySchema.safeParse(without).success).toBe(true);
			expect(schemas.replySchema.safeParse(without).success).toBe(true);
		},
	);
});

/** The person's reply through the route, as the live edge would pass it on: one its schema takes. */
const passed = async (askId: string, body: Reply) => {
	expect(schemas.replySchema.safeParse(body).success, JSON.stringify(body)).toBe(true);
	const replied = await api(`/asks/${askId}/reply?owner=owner`, json(body));
	expect(replied.status, JSON.stringify(body)).toBe(200);
};

/** The agent's move on an ask, taken. */
const moved = async (input: UpdateAskInput) => {
	const move = await core().updateAsk(OWNER, input);
	expect(move.outcome, JSON.stringify(move)).not.toBe("refused");
};

describe(`notes on an update and a question, as the live edge (${LIVE_EDGE}) passes them`, () => {
	// The live edge declares notes on a block, a title and an agent's message, for a review, and its
	// schema doesn't say which kind of ask a reply is to: a question back with them on an update or a
	// question passes it, and this core takes it. Everything the core answers of those asks after,
	// the agent's moves on the notes among it, must hold only what that edge declares.
	it("leave a core's REST answers holding nothing its sealed contract doesn't declare", async () => {
		const update = await core().sendUpdate(
			OWNER,
			{
				title: `Retries are live ${crypto.randomUUID()}`,
				body: "Capped at 30 seconds.",
				content: [{ type: "markdown", text: "Three customers hit it." }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		const question = await core().askQuestion(
			OWNER,
			{ ...colour, context: `Asked again ${crypto.randomUUID()}.` },
			undefined,
			undefined,
			undefined,
		);

		if (update.outcome !== "started" || question.outcome !== "started") {
			throw new Error(`${update.outcome}, ${question.outcome}`);
		}

		for (const askId of [update.askId, question.askId]) {
			// oxlint-disable-next-line no-await-in-loop -- each ask's thread is made turn after turn
			await passed(askId, { outcome: "follow_up", question: "Who asked?" });
			// oxlint-disable-next-line no-await-in-loop -- each ask's thread is made turn after turn
			await moved({ askId, message: "Three customers, one each." });
		}

		await passed(update.askId, {
			outcome: "follow_up",
			version: 1,
			notes: [
				{ on: { block: 1, quote: "Three customers" }, text: "Which three?" },
				{ on: { block: "title" }, text: "Live where?" },
				{ on: { turn: 2, quote: "one each" }, text: "Same plan?" },
			],
		});

		await passed(question.askId, {
			outcome: "follow_up",
			version: 1,
			notes: [{ on: { turn: 2 }, text: "Which colour do they use?" }],
		});

		await moved({
			askId: update.askId,
			notes: [
				{ id: "n1", done: true },
				{ id: "n2", reply: "Everywhere." },
				{ id: "n3", done: true },
			],
		});

		await moved({ askId: question.askId, notes: [{ id: "n1", reply: "Red, mostly." }] });

		const answered = [
			await answerOf(`/asks/${update.askId}?owner=owner`, {}, 200, schemas.askSchema),
			await answerOf(`/asks/${question.askId}?owner=owner`, {}, 200, schemas.askSchema),
			await answerOf("/snapshot", {}, 200, schemas.snapshotSchema),
			await answerOf("/asks?open=true", {}, 200, schemas.askPageSchema),
		];

		expect(answered.filter((answer) => answer.status !== answer.wanted)).toEqual([]);
		expect(answered.filter((answer) => answer.refused !== null)).toEqual([]);
	});
});

/** A review of one Mermaid diagram, titled `title`, opened through the core, its agent following no call. */
const reviewOf = async (source: string, title = "Webhook retries") => {
	const review = await core().requestReview(
		OWNER,
		{
			title,
			content: [{ type: "diagram", syntax: "mermaid", source }],
			project: "edge-test",
		},
		undefined,
		undefined,
		undefined,
	);

	if (review.outcome !== "started") {
		throw new Error(review.outcome);
	}

	return review.askId;
};

/** A diagram block of `source`. */
const diagram = (source: string): Block => ({ type: "diagram", syntax: "mermaid", source });

/** The keys an answer holds that the live edge's contract doesn't declare anywhere: edits and rooms. */
const unsealed = (answer: { readonly text: string }) =>
	["diagrams", "working"].filter((key) => answer.text.includes(`"${key}":`));

describe(`a review's diagrams, as the live edge (${LIVE_EDGE}) passes the replies on them`, () => {
	// The live edge refuses `diagrams` on a reply before its core hears of it, and has no route to a
	// thread's room, so through it no room is made and no edit is sent: a core that takes edited
	// diagrams and reads what a room holds never answers that edge with either.
	it("leave a core's REST answers holding no diagrams and no working, nothing its sealed contract doesn't declare", async () => {
		const source = "flowchart LR\n  stripe --> webhooks\n";
		const marker = `retries${crypto.randomUUID().replaceAll("-", "")}`;
		const askId = await reviewOf(source, `Webhook ${marker}`);

		await passed(askId, {
			outcome: "follow_up",
			version: 1,
			notes: [{ on: { block: 1, region: "webhooks" }, text: "Why here?" }],
		});

		await moved({ askId, notes: [{ id: "n1", reply: "It takes every retry." }] });

		await passed(askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, lines: { start: 2, end: 2 } }, text: "Page someone." }],
		});

		await moved({
			askId,
			content: [diagram(`${source}  webhooks --> alert\n`)],
			notes: [
				{ id: "n1", done: true },
				{ id: "n2", done: true },
			],
		});

		// The person's move on a review with a diagram: read_ask asks its store what its room holds.
		const theirs = [
			await answerOf(`/asks/${askId}?owner=owner`, {}, 200, schemas.askSchema),
			await answerOf("/snapshot", {}, 200, schemas.snapshotSchema),
			await answerOf("/asks?open=true", {}, 200, schemas.askPageSchema),
			await answerOf(`/agent/asks/${askId}`, {}, 200, schemas.agentReadSchema),
		];

		await passed(askId, { outcome: "approved", version: 2, comment: "Ship it." });

		const closed = [
			await answerOf(`/asks/${askId}?owner=owner`, {}, 200, schemas.askSchema),
			await answerOf(`/agent/asks/${askId}`, {}, 200, schemas.agentReadSchema),
			await answerOf(`/asks?query=${marker}`, {}, 200, schemas.askPageSchema),
			await answerOf(`/agent/asks?query=${marker}`, {}, 200, schemas.agentSearchSchema),
		];

		// The searches found it.
		expect(closed.slice(2).map((answer) => answer.text.includes(askId))).toEqual([true, true]);

		const answered = [...theirs, ...closed];
		expect(answered.filter((answer) => answer.status !== answer.wanted)).toEqual([]);
		expect(answered.filter((answer) => answer.refused !== null)).toEqual([]);
		expect(answered.flatMap(unsealed)).toEqual([]);
	});

	it("answer read_ask with what people are editing as a field of its own, never in the thread it reads, so an older edge, which builds its body by name, serves none of it", async () => {
		const source = "flowchart LR\n  stripe --> webhooks\n";
		const askId = await reviewOf(source);

		// A room is opened through this edge alone: what an edit in it leaves, the core reads as working.
		const room = await roomOf(askId);
		const edited = `${source}  webhooks --> alert\n`;
		await room.edit(1, 0, source, edited);
		const read = await core().readAsk(OWNER, { askId });

		if (read.outcome !== "read") {
			throw new Error(read.outcome);
		}

		expect(read.working).toEqual([{ block: 1, rev: 1, source: edited }]);

		// The live edge answers read_ask over HTTP with `{ ask: read.ask, message: read.message }`,
		// built by name (its `edge/agent.ts`, read at that edge's commit), which its contract takes.
		expect(
			schemas.agentReadSchema.safeParse({ ask: read.ask, message: read.message }).success,
		).toBe(true);

		// This edge's body, with `working` beside them, is one the live edge's sealed contract refuses.
		const whole = schemas.agentReadSchema.safeParse({
			ask: read.ask,
			working: read.working,
			message: read.message,
		});

		expect(whole.success).toBe(false);

		expect(
			whole.error?.issues.map((issue) =>
				issue.code === "unrecognized_keys" ? issue.keys : issue.code,
			),
		).toEqual([["working"]]);

		room.close();
	});
});
