import { bytesOf, MAX_ASK_BYTES } from "@loopbacktools/contract";
import type {
	Anchor,
	Ask,
	Block,
	Reply,
	ReviewInput,
	TurnAnchor,
	UpdateAskInput,
} from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import type { AskOutcome, Caller, Wait } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { issuedUpload } from "./answered.ts";
import { drain, personStub } from "./stores.ts";

/**
 * Reviews that go round after round, through the binding as an edge reaches the core: the person
 * requests changes with notes on what the review shows, the agent sends the next round with
 * `update_ask` and a move on every note, and only what is new comes back each round. The person's
 * side answers through the same binding, as the inbox's edge would. See docs/agent-tools.md,
 * "Content blocks", "Notes" and "What the agent sees".
 */

const callerIn = (space: string): Caller => callerFor("owner", space);

/** What an agent is told of an ask as it reads it. */
const shownTo = async (caller: Caller, askId: string): Promise<string> => {
	const shown = await core().readAsk(caller, { askId });

	if (shown.outcome !== "read") {
		throw new Error(JSON.stringify(shown));
	}

	return shown.message;
};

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

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

/** An upload of this type, stored in the caller's space. */
const uploaded = async (caller: Caller, type: "image/png" | "video/mp4") => {
	const issued = issuedUpload(await core().createUpload(caller, type));

	if (issued.outcome !== "issued") {
		throw new Error(issued.outcome);
	}

	const stored = await core().Uploads_store(caller, {
		storeRef: issued.storeRef,
		token: issued.token,
		"Content-Type": type,
		length: 3,
		body: bytes(1, 2, 3),
	});

	if (stored.status !== 201) {
		throw new Error(JSON.stringify(stored));
	}

	return issued.uploadId;
};

const reply = async (caller: Caller, askId: string, given: Reply) => {
	const replied = await core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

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

const invalid = (message: string) =>
	({ outcome: "refused", status: 422, code: "content.invalid", message }) as const;

/** A review opened in a space of its own, followed as a task. */
const reviewed = async (input: ReviewInput, caller = callerIn(crypto.randomUUID())) => {
	const opened = await started(
		core().requestReview(caller, input, undefined, undefined, undefined),
	);

	return { caller, ...opened };
};

describe("a review, round after round", () => {
	it("brings each round's notes as the spec's text, takes each next round with update_ask, and is approved in round 3", async () => {
		const caller = callerIn(crypto.randomUUID());
		const screenshot = await uploaded(caller, "image/png");

		const round1: Array<Block> = [
			{ type: "markdown", text: "Billing is **a flat price of $20** a month, whatever you use." },
			{
				type: "code",
				filename: "src/plan.ts",
				startLine: 40,
				code: 'import { plans } from "./plans";\n\nconst LIMIT = 1_000_000\n',
			},
			{
				type: "image",
				uploadId: screenshot,
				width: 1200,
				height: 800,
				regions: [
					{ id: "3F:1", label: "Pricing card", x: 600, y: 100, width: 500, height: 600 },
					{ id: "3F:12", label: "Pricing card › CTA", x: 700, y: 550, width: 300, height: 100 },
				],
			},
		];

		const { askId, taskId } = await reviewed(
			{ title: "Billing copy", content: round1, project: "loopback" },
			caller,
		);

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			comment: "tighten it overall.",
			notes: [
				{ on: { block: 1, quote: "a flat price of $20" }, text: "make it $25" },
				{ on: { block: 2, lines: { start: 42, end: 42 } }, text: "why a constant?" },
				{ on: { block: 3, point: { x: 0.7, y: 0.75 }, region: "3F:12" }, text: "too orange" },
			],
		});
		// The move is the agent's now: the person waits on the next round.
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_agent", version: 1 });
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			message: [
				`Changes requested: review "Billing copy" (${askId}), round 1. 3 notes:`,
				'n1 on "a flat price of $20": make it $25',
				"n2 on src/plan.ts:42 `const LIMIT = 1_000_000`: why a constant?",
				'n3 on "Pricing card › CTA" (3F:12), image 3 at 70% across, 75% down: too orange',
				"Comment: tighten it overall.",
				`Next: update_ask (askId "${askId}") with the next round, and done or a reply on n1, n2 and n3.`,
			].join("\n"),
		});

		const round2: Array<Block> = [
			{ type: "image", uploadId: screenshot, width: 1200, height: 800 },
			{ type: "markdown", text: "Billing is **$25 a month**, whatever you use." },
		];

		const second = core().updateAsk(
			caller,
			{
				askId,
				content: round2,
				notes: [
					{ id: "n1", done: true },
					{ id: "n2", reply: "Plans read it once, at boot." },
					{ id: "n3", done: true },
				],
			},
			waiting(),
		);

		await theirTurn(caller, askId, 2);
		const round2Ask = await read(caller, askId);
		expect(round2Ask).toMatchObject({
			status: "awaiting_human",
			version: 2,
			prompt: { content: round2 },
		});
		expect(round2Ask.thread[1]).toEqual({
			author: "agent",
			notes: [
				{ id: "n1", done: true },
				{ id: "n2", reply: "Plans read it once, at boot." },
				{ id: "n3", done: true },
			],
			replaced: {
				kind: "review",
				version: 1,
				prompt: { title: "Billing copy", content: round1 },
			},
			at: expect.any(String),
		});

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 2,
			notes: [{ on: { block: 1, point: { x: 0.32, y: 0.6 } }, text: "this gap" }],
			replies: [{ note: "n2", text: "fine, keep it.", resolved: true }],
		});
		expect(await second).toMatchObject({
			outcome: "replied",
			askId,
			message: [
				`Changes requested: review "Billing copy" (${askId}), round 2. 1 new note, 1 reply:`,
				"n2, on your reply: fine, keep it.",
				"n4 on image 1 at 32% across, 60% down: this gap",
				`Next: update_ask (askId "${askId}"), with done or a reply on n4.`,
			].join("\n"),
		});

		const round3: Array<Block> = [
			{ type: "image", uploadId: screenshot, width: 1200, height: 760 },
			{ type: "markdown", text: "Billing is **$25 a month**, whatever you use." },
		];

		const third = core().updateAsk(
			caller,
			{ askId, content: round3, notes: [{ id: "n4", done: true }] },
			waiting(),
		);

		await theirTurn(caller, askId, 4);
		await reply(caller, askId, { outcome: "approved", version: 3 });
		expect(await third).toMatchObject({
			outcome: "replied",
			message: `Approved: review "Billing copy" (${askId}), round 3.`,
		});
		expect(await read(caller, askId)).toMatchObject({ status: "closed", version: 3 });
	});

	it("names a spot inside two nested regions by the smaller", async () => {
		const caller = callerIn(crypto.randomUUID());
		const shot = await uploaded(caller, "image/png");

		const { askId, taskId } = await reviewed(
			{
				title: "Pricing card",
				content: [
					{
						type: "image",
						uploadId: shot,
						width: 1000,
						height: 1000,
						regions: [
							{ id: "card", label: "Pricing card", x: 0, y: 0, width: 1000, height: 1000 },
							{ id: "cta", label: "Pricing card › CTA", x: 100, y: 100, width: 200, height: 200 },
						],
					},
				],
				project: "loopback",
			},
			caller,
		);

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, point: { x: 0.15, y: 0.15 } }, text: "too orange" }],
		});
		expect(await core().followTask(caller, taskId)).toMatchObject({
			message: [
				`Changes requested: review "Pricing card" (${askId}), round 1. 1 note:`,
				'n1 on "Pricing card › CTA" (cta), image 1 at 15% across, 15% down: too orange',
				`Next: update_ask (askId "${askId}"), with done or a reply on n1.`,
			].join("\n"),
		});
	});

	it("refuses a move on its own turn that leaves a note they wrote unmoved", async () => {
		const { caller, askId } = await reviewed({
			title: "Tagline",
			content: [{ type: "markdown", text: "Ask **anything**, from anywhere." }],
			project: "loopback",
		});

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [
				{ on: { block: 1, quote: "Ask anything" }, text: "warmer" },
				{ on: { block: 1, quote: "from anywhere" }, text: "true?" },
				{ on: { block: 1 }, text: "shorter" },
			],
		});

		const partly: UpdateAskInput = {
			askId,
			content: [{ type: "markdown", text: "Ask us anything." }],
			notes: [{ id: "n1", done: true }],
		};

		expect(await core().updateAsk(caller, partly, undefined)).toEqual(
			invalid("Move on every note they wrote: n2 and n3 are missing."),
		);
		expect(
			await core().updateAsk(
				caller,
				{
					...partly,
					notes: [
						{ id: "n1", done: true },
						{ id: "n9", done: true },
					],
				},
				undefined,
			),
		).toEqual(invalid('This review has no note "n9".'));
		expect(
			await core().updateAsk(
				caller,
				{ ...partly, notes: [{ id: "n1", done: true, reply: "Done." }] },
				undefined,
			),
		).toEqual(invalid("Move on n1 with done or a reply: one of the two."));
		// Nothing was made of any of them.
		expect((await read(caller, askId)).thread).toHaveLength(1);

		const whole = await core().updateAsk(
			caller,
			{
				...partly,
				notes: [
					{ id: "n1", done: true },
					{ id: "n2", reply: "It is: it runs on the edge." },
					{ id: "n3", done: true },
				],
			},
			undefined,
		);

		expect(whole).toMatchObject({ outcome: "started", askId, turn: 2 });
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", version: 2 });
	});

	it("rejoins a retried move on its notes, moving on none of them twice", async () => {
		const { caller, askId } = await reviewed({
			title: "Tagline",
			content: [{ type: "markdown", text: "Ask anything." }],
			project: "loopback",
		});

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, quote: "anything" }, text: "warmer" }],
		});

		const move: UpdateAskInput = {
			askId,
			content: [{ type: "markdown", text: "Ask us anything." }],
			notes: [{ id: "n1", reply: "Warmer how?" }],
		};

		const first = await core().updateAsk(caller, move, undefined);
		const again = await core().updateAsk(caller, move, undefined);
		expect(again).toEqual(first);
		expect((await read(caller, askId)).thread).toHaveLength(2);
	});

	it("brings notes left with an approval, owing nothing", async () => {
		const { caller, askId, taskId } = await reviewed({
			title: "Tagline",
			content: [{ type: "markdown", text: "Ask anything, from anywhere." }],
			project: "loopback",
		});

		await reply(caller, askId, {
			outcome: "approved",
			version: 1,
			comment: "Ship it.",
			notes: [{ on: { block: 1, quote: "from anywhere" }, text: "drop this next time" }],
		});
		expect(await core().followTask(caller, taskId)).toMatchObject({
			message: [
				`Approved: review "Tagline" (${askId}), round 1. 1 note:`,
				'n1 on "from anywhere": drop this next time',
				"Comment: Ship it.",
			].join("\n"),
		});
		expect(await read(caller, askId)).toMatchObject({ status: "closed" });
	});

	it("brings replies sent with an approval on the notes they answer, owing nothing", async () => {
		const { caller, askId } = await reviewed({
			title: "Tagline",
			content: [{ type: "markdown", text: "Ask anything, from anywhere." }],
			project: "loopback",
		});

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [
				{ on: { block: 1, quote: "anything" }, text: "warmer" },
				{ on: { block: 1, quote: "from anywhere" }, text: "needed?" },
			],
		});

		const moved = await started(
			core().updateAsk(
				caller,
				{
					askId,
					notes: [
						{ id: "n1", reply: "Warmer how?" },
						{ id: "n2", done: true },
					],
				},
				undefined,
			),
		);

		await reply(caller, askId, {
			outcome: "approved",
			version: 1,
			replies: [
				{ note: "n1", text: "Leave it, then." },
				{ note: "n2", text: "Thanks." },
			],
		});

		expect(await core().followTask(caller, moved.taskId)).toMatchObject({
			message: [
				`Approved: review "Tagline" (${askId}), round 1. 2 replies:`,
				"n1, on your reply: Leave it, then.",
				"n2: Thanks.",
			].join("\n"),
		});

		// And read back later, as the notes stand.
		expect(await shownTo(caller, askId)).toContain(
			[
				"They approved version 1, with replies on n1 and n2.",
				"",
				"Notes:",
				'n1 on "anything": warmer. You: Warmer how? They: Leave it, then.',
				'n2 on "from anywhere": needed? They: Thanks.',
			].join("\n"),
		);

		expect(await read(caller, askId)).toMatchObject({ status: "closed" });
	});

	it("refuses an approval replying on a note the review hasn't, and leaves it open", async () => {
		const { caller, askId } = await reviewed({
			title: "Tagline",
			content: [{ type: "markdown", text: "Ask anything." }],
			project: "loopback",
		});

		expect(
			await core().Asks_reply(caller, {
				id: askId,
				owner: "owner",
				reply: { outcome: "approved", version: 1, replies: [{ note: "n9", text: "?" }] },
			}),
		).toEqual({ status: 422, body: { code: "reply.invalid", message: 'No note "n9".' } });

		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human" });
	});

	it("says what a move on notes alone did, on the person's move", async () => {
		const { caller, askId } = await reviewed({
			title: "Tagline",
			content: [{ type: "markdown", text: "Ask anything." }],
			project: "loopback",
		});

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, quote: "anything" }, text: "warmer" }],
		});
		await core().updateAsk(
			caller,
			{ askId, notes: [{ id: "n1", reply: "Warmer how?" }] },
			undefined,
		);
		expect(
			await core().updateAsk(caller, { askId, notes: [{ id: "n1", done: true }] }, undefined),
		).toEqual({
			outcome: "done",
			askId,
			kind: "review",
			message: `Moved on note n1 of review "Tagline" (${askId}). Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});
		expect(
			await core().updateAsk(
				caller,
				{ askId, notes: [{ id: "n1", reply: "One more thing." }] },
				undefined,
			),
		).toEqual(invalid("Note n1 is done already."));
	});
});

/** The person's request for changes with one note, on `on`, as the inbox sends it. */
const noting = (caller: Caller, askId: string, on: Anchor | TurnAnchor) =>
	core().Asks_reply(caller, {
		id: askId,
		owner: "owner",
		reply: { outcome: "changes_requested", version: 1, notes: [{ on, text: "why 2?" }] },
	});

describe("the person's reply on a review", () => {
	const tagline: ReviewInput = {
		title: "Tagline",
		content: [
			{ type: "markdown", text: "Read [the *pricing* page](https://example.com/p) first." },
		],
		project: "loopback",
	};

	it("takes a note on the title or the summary, whole or by a quote of it, and says which", async () => {
		const { caller, askId, taskId } = await reviewed({
			...tagline,
			summary: "Nothing on the page moves.",
		});

		expect(await noting(caller, askId, { block: "summary", quote: "a button" })).toEqual(
			refused("The quote isn't in the summary."),
		);

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [
				{ on: { block: "title" }, text: "say whose" },
				{ on: { block: "title", quote: "Tag" }, text: "or Strapline?" },
				{ on: { block: "summary" }, text: "true?" },
				{ on: { block: "summary", quote: "the page" }, text: "which?" },
			],
		});

		const heard = await core().followTask(caller, taskId);

		expect(heard).toHaveProperty(
			"message",
			expect.stringContaining(
				[
					"n1 on the title: say whose",
					'n2 on the title, "Tag": or Strapline?',
					"n3 on the summary: true?",
					'n4 on the summary, "the page": which?',
				].join("\n"),
			),
		);
	});

	it("takes a note on the agent's message, whole or by a quote of it, and says which message", async () => {
		const { caller, askId } = await reviewed(tagline);
		await reply(caller, askId, { outcome: "follow_up", question: "Why first?" });

		const moved = await started(
			core().updateAsk(
				caller,
				{ askId, message: "People who read the **pricing** page first\nask less." },
				undefined,
			),
		);

		expect(await noting(caller, askId, { turn: 1 })).toEqual(
			refused("Turn 1 of this thread is no message of the agent's."),
		);

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [
				{ on: { turn: 2 }, text: "says who?" },
				{ on: { turn: 2, quote: "the pricing page" }, text: "which?" },
			],
		});

		const named = '"People who read the **pricing** page first ask less."';

		expect(await core().followTask(caller, moved.taskId)).toHaveProperty(
			"message",
			expect.stringContaining(
				[
					`n1 on your message ${named}: says who?`,
					`n2 on your message ${named}, "the pricing page": which?`,
				].join("\n"),
			),
		);

		expect(await shownTo(caller, askId)).toContain(
			`n1 on your message ${named}: says who? Your move.`,
		);
	});

	it("refuses a note on the summary of a review with none", async () => {
		const { caller, askId } = await reviewed(tagline);

		expect(await noting(caller, askId, { block: "summary" })).toEqual(
			refused("This review has no summary."),
		);
	});

	it("takes a note on linked and emphasised words, as they read", async () => {
		const { caller, askId } = await reviewed(tagline);

		const ask = await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, quote: "the pricing page first" }, text: "which page?" }],
		});

		expect(ask.status).toBe("awaiting_agent");
	});

	it("refuses a note whose quote isn't in its block, or on a block the review doesn't have", async () => {
		const { caller, askId } = await reviewed(tagline);

		for (const [on, reason] of [
			[{ block: 1, quote: "no such words" }, "The quote isn't in block 1."],
			[{ block: 2 }, "This review has no block 2."],
		] as const) {
			expect(
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				await core().Asks_reply(caller, {
					id: askId,
					owner: "owner",
					reply: { outcome: "changes_requested", version: 1, notes: [{ on, text: "hm" }] },
				}),
			).toEqual({ status: 422, body: { code: "reply.invalid", message: reason } });
		}
	});

	it("refuses a spot naming a region other than the smallest holding it, as the agent would act on it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const shot = await uploaded(caller, "image/png");

		const { askId } = await reviewed(
			{
				title: "Pricing card",
				content: [
					{
						type: "image",
						uploadId: shot,
						width: 1000,
						height: 1000,
						regions: [
							{ id: "card", label: "Pricing card", x: 0, y: 0, width: 1000, height: 1000 },
							{ id: "cta", label: "Pricing card › CTA", x: 100, y: 100, width: 200, height: 200 },
						],
					},
				],
				project: "loopback",
			},
			caller,
		);

		const on = { block: 1, point: { x: 0.15, y: 0.15 } };
		expect(
			await core().Asks_reply(caller, {
				id: askId,
				owner: "owner",
				reply: {
					outcome: "changes_requested",
					version: 1,
					notes: [{ on: { ...on, region: "card" }, text: "too orange" }],
				},
			}),
		).toEqual({
			status: 422,
			body: {
				code: "reply.invalid",
				message: 'The spot is in region "cta" of block 1, the smallest that holds it, not "card".',
			},
		});
		expect(
			await reply(caller, askId, {
				outcome: "changes_requested",
				version: 1,
				notes: [{ on: { ...on, region: "cta" }, text: "too orange" }],
			}),
		).toMatchObject({ status: "awaiting_agent" });
	});

	it("refuses a request for changes that says nothing, and a reply on a note it doesn't have", async () => {
		const { caller, askId } = await reviewed(tagline);
		expect(
			await core().Asks_reply(caller, {
				id: askId,
				owner: "owner",
				reply: { outcome: "changes_requested", version: 1 },
			}),
		).toEqual({
			status: 422,
			body: {
				code: "reply.invalid",
				message:
					"Say what to change: a comment, a note, a reply on a note, or an edit to a diagram.",
			},
		});
		expect(
			await core().Asks_reply(caller, {
				id: askId,
				owner: "owner",
				reply: { outcome: "changes_requested", version: 1, replies: [{ note: "n1", text: "?" }] },
			}),
		).toEqual({ status: 422, body: { code: "reply.invalid", message: 'No note "n1".' } });
	});

	describe("on a diff of several files", () => {
		const twoFiles: ReviewInput = {
			title: "Retry settings",
			content: [
				{
					type: "diff",
					diff: [
						"diff --git a/src/a.ts b/src/a.ts",
						"--- a/src/a.ts",
						"+++ b/src/a.ts",
						"@@ -1,2 +1,2 @@",
						" const a = 1;",
						"-const b = 2;",
						"+const b = 3;",
						"diff --git a/src/b.ts b/src/b.ts",
						"--- a/src/b.ts",
						"+++ b/src/b.ts",
						"@@ -1,2 +1,3 @@",
						" export const retry = 3;",
						"+export const backoff = 2;",
						" export const limit = 5;",
					].join("\n"),
				},
			],
			project: "loopback",
		};

		it("keeps a note naming a file of a two-file diff with its file, and tells the agent that file's line", async () => {
			const { caller, askId, taskId } = await reviewed(twoFiles);
			const on = { block: 1, lines: { start: 2, end: 2, file: "src/b.ts" } };
			expect(await noting(caller, askId, on)).toMatchObject({ status: 200 });
			expect((await read(caller, askId)).thread).toMatchObject([
				{ author: "human", reply: { notes: [{ on, text: "why 2?" }] } },
			]);
			expect(await core().followTask(caller, taskId)).toMatchObject({
				status: "completed",
				message: [
					`Changes requested: review "Retry settings" (${askId}), round 1. 1 note:`,
					"n1 on src/b.ts:2 `export const backoff = 2;`: why 2?",
					`Next: update_ask (askId "${askId}"), with done or a reply on n1.`,
				].join("\n"),
			});
		});

		it("refuses a note naming no file of the diff, or a line its file doesn't have", async () => {
			const { caller, askId } = await reviewed(twoFiles);

			for (const [lines, reason] of [
				[{ start: 1, end: 1, file: "src/c.ts" }, 'Block 1 has no file "src/c.ts".'],
				[{ start: 3, end: 3, file: "src/a.ts" }, "src/a.ts in block 1 has no new line 3."],
			] as const) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				expect(await noting(caller, askId, { block: 1, lines })).toEqual({
					status: 422,
					body: { code: "reply.invalid", message: reason },
				});
			}

			expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", thread: [] });
		});

		it("refuses a note naming a file on a code block's lines", async () => {
			const { caller, askId } = await reviewed({
				title: "Retry settings",
				content: [{ type: "code", code: "const a = 1;\nconst b = 2;", filename: "src/a.ts" }],
				project: "loopback",
			});

			expect(
				await noting(caller, askId, { block: 1, lines: { start: 1, end: 1, file: "src/a.ts" } }),
			).toEqual({
				status: 422,
				body: {
					code: "reply.invalid",
					message: "A file is for a diff's lines, and block 1 is code.",
				},
			});
		});
	});

	it("refuses a verdict on a round the agent has since replaced with 409 ask.changed", async () => {
		const { caller, askId } = await reviewed(tagline);
		await core().updateAsk(
			caller,
			{ askId, content: [{ type: "markdown", text: "Ask us anything." }] },
			undefined,
		);

		const stale = await core().Asks_reply(caller, {
			id: askId,
			owner: "owner",
			reply: { outcome: "approved", version: 1 },
		});

		expect(stale).toMatchObject({ status: 409, body: { code: "ask.changed" } });
		expect(await reply(caller, askId, { outcome: "approved", version: 2 })).toMatchObject({
			status: "closed",
		});
	});
});

/** A reply refused as one that doesn't fit the ask, with why. */
const refused = (message: string) => ({ status: 422, body: { code: "reply.invalid", message } });

describe("a question back with notes", () => {
	const tagline: ReviewInput = {
		title: "Tagline",
		content: [{ type: "markdown", text: "Ask anything, from anywhere." }],
		project: "loopback",
	};

	it("is refused when it says nothing, names no version with its notes, or doesn't fit the review", async () => {
		const { caller, askId } = await reviewed(tagline);
		const note = { on: { block: 1, quote: "from anywhere" }, text: "true?" };

		const asked = (given: Reply) =>
			core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

		expect(await asked({ outcome: "follow_up" })).toEqual(
			refused("Say what to ask: words, a note, a reply on a note, or an edit to a diagram."),
		);
		expect(await asked({ outcome: "follow_up", question: "   ", notes: [], replies: [] })).toEqual(
			refused("Say what to ask: words, a note, a reply on a note, or an edit to a diagram."),
		);
		expect(await asked({ outcome: "follow_up", notes: [note] })).toEqual(
			refused("Name the version the notes are on."),
		);
		expect(
			await asked({ outcome: "follow_up", version: 1, notes: [{ on: { block: 2 }, text: "?" }] }),
		).toEqual(refused("This review has no block 2."));
		expect(
			await asked({ outcome: "follow_up", version: 1, notes: [{ on: { block: 1 }, text: " " }] }),
		).toEqual(refused("Write something in each note."));
		expect(
			await asked({ outcome: "follow_up", version: 1, replies: [{ note: "n1", text: "?" }] }),
		).toEqual(refused('No note "n1".'));
		// Nothing was made of any of them.
		expect((await read(caller, askId)).thread).toHaveLength(0);
	});

	it("is refused with 409 ask.changed on a round the agent has since replaced", async () => {
		const { caller, askId } = await reviewed(tagline);
		await core().updateAsk(
			caller,
			{ askId, content: [{ type: "markdown", text: "Ask us anything, from anywhere." }] },
			undefined,
		);

		const stale = await core().Asks_reply(caller, {
			id: askId,
			owner: "owner",
			reply: {
				outcome: "follow_up",
				question: "Why?",
				version: 1,
				notes: [{ on: { block: 1, quote: "from anywhere" }, text: "true?" }],
			},
		});

		expect(stale).toMatchObject({ status: 409, body: { code: "ask.changed" } });
	});

	it("takes notes on what any other kind of ask shows, refuses one on a part it doesn't, and one with no words", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await started(
			core().askQuestion(
				caller,
				{
					questions: [{ question: "Which colour?" }],
					context: "The colours we use already.",
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		);

		const asked = (given: Reply) =>
			core().Asks_reply(caller, { id: opened.askId, owner: "owner", reply: given });

		const noted = (on: Anchor) =>
			asked({ outcome: "follow_up", question: "Why?", version: 1, notes: [{ on, text: "This." }] });

		expect(await noted({ block: 1 })).toEqual(refused("This question has no block 1."));
		expect(await noted({ block: "title" })).toEqual(refused("This question has no title."));
		expect(await noted({ block: "summary" })).toEqual(refused("This question has no summary."));
		expect(await noted({ block: "body" })).toEqual(refused("This question has no body."));
		expect(await noted({ block: "context", quote: "we use" })).toMatchObject({ status: 200 });

		const action = await started(
			core().requestAction(
				caller,
				{ title: "Add the key", project: "loopback" },
				undefined,
				undefined,
				undefined,
			),
		);

		const toAction = (given: Reply) =>
			core().Asks_reply(caller, { id: action.askId, owner: "owner", reply: given });

		expect(
			await toAction({
				outcome: "follow_up",
				version: 1,
				notes: [{ on: { block: "title" }, text: "Which key?" }],
			}),
		).toEqual(
			refused("Notes are for questions, reviews and updates, and this thread is an action."),
		);
		expect(await toAction({ outcome: "follow_up" })).toEqual(
			refused("Say what to ask: words, a note, a reply on a note, or an edit to a diagram."),
		);
		expect(await toAction({ outcome: "follow_up", question: "Which key?" })).toMatchObject({
			status: 200,
		});
	});

	it("owes the agent a move on every note, and its answer in message to what they asked in words", async () => {
		const { caller, askId, taskId } = await reviewed(tagline);

		await reply(caller, askId, {
			outcome: "follow_up",
			question: "Which first?",
			version: 1,
			notes: [
				{ on: { block: 1, quote: "Ask anything" }, text: "warmer" },
				{ on: { block: 1, quote: "from anywhere" }, text: "true?" },
			],
		});
		expect(await core().followTask(caller, taskId)).toMatchObject({
			message: [
				`They asked back on review "Tagline" (${askId}), round 1. 2 notes:`,
				'n1 on "Ask anything": warmer',
				'n2 on "from anywhere": true?',
				"Question: Which first?",
				`Next: update_ask (askId "${askId}") with your answer in message, and done or a reply on n1 and n2. You can change the content in the same call.`,
			].join("\n"),
		});

		const moves = [
			{ id: "n1", reply: "Warmer how?" },
			{ id: "n2", reply: "It is: it runs on the edge." },
		];

		expect(await core().updateAsk(caller, { askId, message: "Warmth first." }, undefined)).toEqual(
			invalid("Move on every note they wrote: n1 and n2 are missing."),
		);
		expect(await core().updateAsk(caller, { askId, notes: moves }, undefined)).toEqual(
			invalid("Answer what they asked in message."),
		);
		expect(
			await core().updateAsk(caller, { askId, message: "Warmth first.", notes: moves }, undefined),
		).toMatchObject({ outcome: "started", askId, turn: 2 });
	});

	it("is answered by the moves on its notes alone when it asks nothing in words, and carries replies on notes", async () => {
		const { caller, askId, taskId } = await reviewed(tagline);

		await reply(caller, askId, {
			outcome: "follow_up",
			version: 1,
			notes: [{ on: { block: 1, quote: "from anywhere" }, text: "true?" }],
		});
		expect(await core().followTask(caller, taskId)).toMatchObject({
			message: [
				`They asked back on review "Tagline" (${askId}), round 1. 1 note:`,
				'n1 on "from anywhere": true?',
				`Next: update_ask (askId "${askId}") with done or a reply on n1. You can change the content in the same call.`,
			].join("\n"),
		});

		const moved = await started(
			core().updateAsk(
				caller,
				{ askId, notes: [{ id: "n1", reply: "It runs on the edge." }] },
				undefined,
			),
		);

		await theirTurn(caller, askId, 2);
		await reply(caller, askId, {
			outcome: "follow_up",
			version: 1,
			replies: [{ note: "n1", text: "Everywhere, though?" }],
		});
		expect(await core().followTask(caller, moved.taskId)).toMatchObject({
			message: [
				`They asked back on review "Tagline" (${askId}), round 1. 1 reply:`,
				"n1, on your reply: Everywhere, though?",
				`Next: update_ask (askId "${askId}") with done or a reply on n1. You can change the content in the same call.`,
			].join("\n"),
		});

		const shown = await core().readAsk(caller, { askId });

		if (shown.outcome !== "read") {
			throw new Error(JSON.stringify(shown));
		}

		expect(shown.message).toContain("They asked back on version 1, with note n1.");
		expect(shown.message).toContain("They asked back on version 1, with a reply on n1.");
		expect(shown.message).toContain(
			'n1 on "from anywhere": true? You: It runs on the edge. They: Everywhere, though? Your move.',
		);
		expect(shown.message).toMatch(
			new RegExp(`Next: update_ask \\(askId "${askId}"\\) with done or a reply on n1\\.$`),
		);
	});
});

const image = (
	uploadId: string,
	regions: NonNullable<Extract<Block, { type: "image" }>["regions"]>,
) => ({ type: "image", uploadId, width: 1200, height: 800, regions }) satisfies Block;

describe("what a review shows", () => {
	it("refuses two regions sharing an id", async () => {
		const caller = callerIn(crypto.randomUUID());
		const shot = await uploaded(caller, "image/png");
		const twice = { id: "3F:12", label: "CTA", x: 0, y: 0, width: 10, height: 10 };
		expect(
			await core().requestReview(
				caller,
				{
					title: "Card",
					content: [image(shot, [twice, { ...twice, label: "CTA again" }])],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid('Block 1 has two regions with the id "3F:12". Give each its own.'));
	});

	it("refuses a region reaching past the image's width", async () => {
		const caller = callerIn(crypto.randomUUID());
		const shot = await uploaded(caller, "image/png");
		expect(
			await core().requestReview(
				caller,
				{
					title: "Card",
					content: [
						image(shot, [{ id: "cta", label: "CTA", x: 1100, y: 0, width: 101, height: 10 }]),
					],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid('Region "cta" of block 1 reaches past the image\'s width, 1200.'));
	});

	it("refuses an image block naming a video, and a video block naming an image", async () => {
		const caller = callerIn(crypto.randomUUID());
		const clip = await uploaded(caller, "video/mp4");
		const shot = await uploaded(caller, "image/png");
		expect(
			await core().requestReview(
				caller,
				{
					title: "Clip",
					content: [{ type: "image", uploadId: clip }],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid(`"${clip}" is a video: show it in a video block.`));
		expect(
			await core().requestReview(
				caller,
				{
					title: "Shot",
					content: [{ type: "video", uploadId: shot }],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid(`"${shot}" is an image: show it in an image block.`));

		const shown = await core().requestReview(
			caller,
			{
				title: "Both",
				content: [
					{ type: "video", uploadId: clip, caption: "The checkout, start to end" },
					{ type: "diagram", syntax: "mermaid", source: "flowchart LR\n  App --> Stripe" },
				],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		expect(shown).toMatchObject({ outcome: "started", kind: "review" });
	});

	it("refuses an image naming the width of its regions without their height", async () => {
		const caller = callerIn(crypto.randomUUID());
		const shot = await uploaded(caller, "image/png");
		expect(
			await core().requestReview(
				caller,
				{
					title: "Card",
					content: [{ type: "image", uploadId: shot, width: 1200 }],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid("Block 1 gives its width without its height: give both, or neither."));
	});

	it("refuses regions on an image that gives neither the width nor the height they're measured in", async () => {
		const caller = callerIn(crypto.randomUUID());
		const shot = await uploaded(caller, "image/png");
		const cta = { id: "cta", label: "CTA", x: 0, y: 0, width: 10, height: 10 };

		const reason =
			"Block 2 gives regions without the width and height they're measured in: give both.";

		const content = [
			{ type: "markdown", text: "The card." },
			{ type: "image", uploadId: shot, regions: [cta] },
		] satisfies Array<Block>;

		expect(
			await core().requestReview(
				caller,
				{ title: "Card", content, project: "loopback" },
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid(reason));
		expect(
			await core().sendUpdate(
				caller,
				{ title: "Card", content, project: "loopback" },
				undefined,
				undefined,
				undefined,
			),
		).toEqual(invalid(reason));
		// No regions need no width or height.
		expect(
			await core().requestReview(
				caller,
				{
					title: "Card",
					content: [{ type: "image", uploadId: shot, regions: [] }],
					project: "loopback",
				},
				undefined,
				undefined,
				undefined,
			),
		).toMatchObject({ outcome: "started", kind: "review" });
	});
});

/** Board 1's source, as the agent sends it (spec 5.3). */
const BOARD = `flowchart LR
  stripe["Stripe<br>Outside"]
  webhooks["webhooks<br>Worker"]
  ledger[("LEDGER<br>D1 database")]
  retries["RETRIES<br>Queue · 2s → 64s"]
  retrier["retrier<br>Worker"]
  dead_letters["DEAD_LETTERS<br>R2 bucket"]
  stripe -->|POST| webhooks
  webhooks -->|apply| ledger
  webhooks -->|on failure| retries
  retries --> retrier
  retrier -.->|retry apply| ledger
  retrier -->|after 6 attempts| dead_letters
`;

/** Board 1 with a box and an arrow added: two edits. */
const EDITED = BOARD.replace(
	"  stripe -->|POST| webhooks\n",
	'  alert_on_call["Alert on-call<br>Slack #billing-ops"]\n  stripe -->|POST| webhooks\n',
).concat("  dead_letters --> alert_on_call\n");

const board: ReviewInput = {
	title: "Webhook retries: proposed architecture",
	content: [{ type: "diagram", syntax: "mermaid", source: BOARD }],
	project: "billing-api",
};

/** A request for changes with board 1 edited, its source padded with `pad` bytes of comment. */
const paddedBy = (pad: number): Reply => ({
	outcome: "changes_requested",
	version: 1,
	diagrams: [{ block: 1, source: `${EDITED}%% ${"x".repeat(pad)}\n` }],
});

/** That request, padded until `bytesOf` it is `size`. */
const sizedTo = (size: number): Reply => paddedBy(size - bytesOf(paddedBy(0)));

/** Runs the caller's store's relay until it has sent everything it holds. */
const relayedFrom = (caller: Caller) => drain(personStub(caller.space, caller.actor.id), "relay");

/** The thread of ada's ask, as she reads it. */
const threadOf = async (ada: Caller, askId: string) => {
	const found = await core().Asks_read(ada, { id: askId, owner: "ada" });

	if (found.status !== 200) {
		throw new Error(JSON.stringify(found));
	}

	return found.body.thread;
};

/** bo's reply to ada's ask. */
const asBo = (bo: Caller, askId: string, given: Reply) =>
	core().Asks_reply(bo, { id: askId, owner: "ada", reply: given });

/** A review of board 1 in a workspace of ada's, shared with bo's group, who may decide or not. */
const shared = async (canDecide: boolean) => {
	const space = crypto.randomUUID();
	const ada = callerFor("ada", space);
	const bo = callerFor("bo", space);
	const group = await core().Groups_create(ada, { name: "g1" });

	if (group.status !== 201) {
		throw new Error(JSON.stringify(group.body));
	}

	await core().Groups_setMembers(ada, { id: group.body.id, members: ["bo"] });
	const opened = await started(core().requestReview(ada, board, undefined, undefined, undefined));

	const set = await core().Asks_setAudience(ada, {
		id: opened.askId,
		owner: "ada",
		workspace: false,
		groups: [group.body.id],
		canDecide,
	});

	if (set.status !== 200) {
		throw new Error(JSON.stringify(set.body));
	}

	await relayedFrom(ada);

	return { ada, bo, askId: opened.askId };
};

describe("a person's edited diagrams on their reply", () => {
	it("refuses an ask-back-only sharee's question back with diagrams, 403, and takes one without", async () => {
		const { ada, bo, askId } = await shared(false);

		const withDiagram: Reply = {
			outcome: "follow_up",
			question: "What about paging?",
			version: 1,
			diagrams: [{ block: 1, source: EDITED }],
		};

		expect(await asBo(bo, askId, withDiagram)).toMatchObject({
			status: 403,
			body: {
				code: "ask.denied",
				message: "Only the asker, or someone they let decide, can answer this thread.",
			},
		});
		expect(await threadOf(ada, askId)).toHaveLength(0);
		expect(
			await asBo(bo, askId, { outcome: "follow_up", question: "What about paging?" }),
		).toMatchObject({ status: 200 });
	});

	it("takes a decide-sharee's question back with diagrams, and keeps them in the thread", async () => {
		const { ada, bo, askId } = await shared(true);
		const diagrams = [{ block: 1, source: EDITED }];

		expect(
			await asBo(bo, askId, {
				outcome: "follow_up",
				question: "What about paging?",
				version: 1,
				diagrams,
			}),
		).toMatchObject({ status: 200 });
		expect(await threadOf(ada, askId)).toMatchObject([
			{ author: "human", reply: { outcome: "follow_up", diagrams } },
		]);
	});

	it("refuses an action's reply with diagrams as the review's words say, and one with notes too for its notes", async () => {
		const caller = callerIn(crypto.randomUUID());

		const action = await started(
			core().requestAction(
				caller,
				{ title: "Rotate the keys", project: "billing-api" },
				undefined,
				undefined,
				undefined,
			),
		);

		const asked = (given: Reply) =>
			core().Asks_reply(caller, { id: action.askId, owner: "owner", reply: given });

		const withDiagram: Reply = {
			outcome: "follow_up",
			question: "Which keys?",
			version: 1,
			diagrams: [{ block: 1, source: EDITED }],
		};

		expect(await asked(withDiagram)).toEqual(
			refused("Diagrams are edited on a review or an update."),
		);
		// Notes are refused before diagrams: an action takes neither, and its notes are said first.
		expect(
			await asked({ ...withDiagram, notes: [{ on: { block: "title" }, text: "Which ones?" }] }),
		).toEqual(
			refused("Notes are for questions, reviews and updates, and this thread is an action."),
		);
		expect((await read(caller, action.askId)).thread).toHaveLength(0);
	});

	it("asks a question back with diagrams to name its version, and with notes alone leaves the words", async () => {
		const { caller, askId } = await reviewed(board);

		const asked = (given: Reply) =>
			core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

		expect(
			await asked({
				outcome: "follow_up",
				question: "Why?",
				diagrams: [{ block: 1, source: EDITED }],
			}),
		).toEqual(refused("Name the version the notes and diagrams are on."));
		expect(
			await asked({
				outcome: "follow_up",
				notes: [{ on: { block: 1, region: "stripe" }, text: "why?" }],
			}),
		).toEqual(refused("Name the version the notes are on."));
		// A diagram the agent sent, unchanged, is refused as it is on a verdict.
		expect(
			await asked({
				outcome: "follow_up",
				question: "Why?",
				version: 1,
				diagrams: [{ block: 1, source: BOARD }],
			}),
		).toEqual(refused("Diagram 1 is as the agent sent it: leave it out."));
		expect((await read(caller, askId)).thread).toHaveLength(0);
	});

	it("takes a changes_requested whose reply is exactly 262,144 bytes, and refuses one of 262,145", async () => {
		const { caller, askId } = await reviewed(board);

		expect(bytesOf(sizedTo(MAX_ASK_BYTES + 1))).toBe(262_145);
		expect(bytesOf(sizedTo(MAX_ASK_BYTES))).toBe(262_144);
		expect(
			await core().Asks_reply(caller, {
				id: askId,
				owner: "owner",
				reply: sizedTo(MAX_ASK_BYTES + 1),
			}),
		).toMatchObject({ status: 422, body: { code: "reply.too_large" } });
		expect((await read(caller, askId)).thread).toHaveLength(0);
		expect(
			await core().Asks_reply(caller, { id: askId, owner: "owner", reply: sizedTo(MAX_ASK_BYTES) }),
		).toMatchObject({ status: 200 });
	});
});

describe("an update's diagrams a person edited, on their read", () => {
	it("takes a read with an edited diagram, and the agent reads the source they left", async () => {
		const caller = callerIn(crypto.randomUUID());

		const sent = await core().sendUpdate(
			caller,
			{
				title: "Webhook retries",
				content: [{ type: "diagram", syntax: "mermaid", source: BOARD }],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (sent.outcome !== "started" && sent.outcome !== "done" && sent.outcome !== "waiting") {
			throw new Error(JSON.stringify(sent));
		}

		await reply(caller, sent.askId, {
			outcome: "read",
			version: 1,
			diagrams: [{ block: 1, source: EDITED }],
		});

		const told = await core().readAsk(caller, { askId: sent.askId });
		expect(told.outcome === "read" && told.ask.thread.at(-1)).toMatchObject({
			reply: { outcome: "read", diagrams: [{ block: 1, source: EDITED }] },
		});
		expect(
			await core().Asks_reply(caller, {
				id: sent.askId,
				owner: "owner",
				reply: { outcome: "read", version: 1, diagrams: [{ block: 2, source: EDITED }] },
			}),
		).toMatchObject({ status: 409 });
	});
});
