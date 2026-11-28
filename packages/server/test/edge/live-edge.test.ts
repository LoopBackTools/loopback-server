import type { QuestionInput, Reply, UpdateAskInput } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { replySchema } from "../../src/edge/generated/schemas.gen.ts";
import type { JsonObject } from "../json.ts";
import { LIVE_EDGE, schemas } from "../edges/live.ts";
import { api, core, json, OWNER } from "./helpers.ts";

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
 * that edge would serve it.
 */
const answerOf = async (path: string, init: RequestInit, status: number, schema: ZodType) => {
	const response = await api(path, init);
	const parsed = schema.safeParse(await response.json());

	return {
		path,
		status: response.status,
		wanted: status,
		refused: parsed.success ? null : parsed.error.issues,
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
