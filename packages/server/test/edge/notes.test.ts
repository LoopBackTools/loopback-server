import { describe, expect, it } from "vitest";
import { Predicate } from "effect";
import type { JsonObject } from "../json.ts";
import { api, callTool, core, json, opened, OWNER, refusedIn, rpc, textOf } from "./helpers.ts";
import type { Answer } from "./helpers.ts";

/**
 * Notes on what any thread shows, through the edge's real routes: an update's title, body and blocks,
 * a question's context, and the agent's messages, as on a review. They go with the person's next
 * reply. A read or an answer closes the ask with every note done, as an approval does, and the agent
 * hears them; a question back hands them to the agent, which moves on each with `update_ask`. See
 * docs/agent-tools.md, "Notes".
 */

const note = (on: JsonObject, text = "Why 30 seconds?") => ({ on, text });

/** Where the person replies to an ask, as the inbox does. */
const replyTo = (askId: string) => `/asks/${askId}/reply?owner=owner`;

/** The task a tool call that declares Tasks was answered with. */
const taskOf = (answer: Answer): string => {
	expect(answer.error).toBeUndefined();
	expect(answer.result).toMatchObject({ resultType: "task", status: "working" });
	const taskId = answer.result?.["taskId"];

	if (!Predicate.isString(taskId)) {
		throw new Error(JSON.stringify(answer));
	}

	return taskId;
};

/** The ask a task follows: the part of its id after the tool's name. */
const askOf = (taskId: string): string => taskId.split(":")[1] ?? "";

/** What a task says once the person's reply completed it. */
const completed = async (taskId: string): Promise<string> => {
	const got = await rpc("tasks/get", { taskId });
	expect(got.result).toMatchObject({ status: "completed" });
	const result = got.result?.["result"];

	return Predicate.isObject(result) && !Array.isArray(result)
		? textOf({ content: result["content"] })
		: "";
};

/** An update sent over HTTP, as an agent without Tasks sends one, open on the person's move. */
const sent = async (title: string) => {
	const response = await api(
		"/agent/updates",
		json(
			{
				title,
				body: "Retries back off, capped at 30 seconds.",
				content: [{ type: "markdown", text: "Three customers hit it." }],
				project: "edge-test",
			},
			"PUT",
		),
	);

	expect(response.status).toBe(200);

	return opened((open) => open.kind === "update" && open.prompt.title === title);
};

/**
 * A question the person may answer with a choice, giving background in its context: a new one each
 * time, as the same question asked again rejoins the first.
 */
const region = () => ({
	questions: [
		{ question: "Which region?", options: [{ label: "Frankfurt" }, { label: "Dublin" }] },
	],
	context: `Close to the people who sign in, ${crypto.randomUUID()}.`,
	project: "edge-test",
});

describe("notes on an update or a question", () => {
	it("close an update read with notes on its body, a block, its title and the agent's message, which its agent hears", async () => {
		const title = `Retries are live ${crypto.randomUUID()}`;

		const told = taskOf(
			await callTool("send_update", {
				title,
				body: "Retries back off, capped at 30 seconds.",
				content: [{ type: "markdown", text: "Three customers hit it." }],
				project: "edge-test",
			}),
		);

		const askId = askOf(told);
		const asked = await api(replyTo(askId), json({ outcome: "follow_up", question: "Who?" }));
		expect(asked.status).toBe(200);

		const answered = taskOf(
			await callTool("update_ask", { askId, message: "Three customers, one each." }),
		);

		const read = await api(
			replyTo(askId),
			json({
				outcome: "read",
				version: 1,
				notes: [
					note({ block: "body", quote: "30 seconds" }, "Why 30?"),
					note({ block: 1 }, "Which three?"),
					note({ block: "title" }, "Live where?"),
					note({ turn: 2, quote: "one each" }, "Same plan?"),
				],
			}),
		);

		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ kind: "update", status: "closed" });
		expect(await completed(answered)).toBe(
			[
				`Read: update "${title}" (${askId}). 4 notes:`,
				'n1 on the body, "30 seconds": Why 30?',
				"n2 on markdown 1: Which three?",
				"n3 on the title: Live where?",
				'n4 on your message "Three customers, one each.", "one each": Same plan?',
			].join("\n"),
		);
	});

	it("close a question answered with a note on its context, which its agent hears with the answer", async () => {
		const asked = taskOf(await callTool("ask_question", region()));
		const askId = askOf(asked);

		const answer = await api(
			replyTo(askId),
			json({
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Frankfurt"] }],
				notes: [note({ block: "context", quote: "the people" }, "Which people?")],
			}),
		);

		expect(answer.status).toBe(200);
		expect(await answer.json()).toMatchObject({ kind: "question", status: "closed" });
		expect(await completed(asked)).toBe(
			[
				`Answered: question "Which region?" (${askId}). 1 note:`,
				'n1 on the context, "the people": Which people?',
				'Question 1: "Frankfurt"',
			].join("\n"),
		);
	});

	it("go to the agent with a question back on an update, which owes a move on each, takes them, and is read with a reply on one", async () => {
		const title = `Retries are live ${crypto.randomUUID()}`;
		const askId = (await sent(title)).id;

		const asked = await api(
			replyTo(askId),
			json({
				outcome: "follow_up",
				version: 1,
				notes: [
					note({ block: "body", quote: "30 seconds" }, "Why 30?"),
					note({ block: 1 }, "Which three?"),
				],
			}),
		);

		expect(asked.status).toBe(200);
		expect(await asked.json()).toMatchObject({ kind: "update", status: "awaiting_agent" });

		const short = await callTool("update_ask", {
			askId,
			notes: [{ id: "n1", reply: "The provider's limit." }],
		});

		expect(refusedIn(short.result)).toMatchObject({
			message: "Move on every note they wrote: n2 is missing.",
		});

		const moved = taskOf(
			await callTool("update_ask", {
				askId,
				notes: [
					{ id: "n1", reply: "The provider's limit." },
					{ id: "n2", done: true },
				],
			}),
		);

		const shown = await api(`/asks/${askId}?owner=owner`);
		expect(await shown.json()).toMatchObject({
			status: "awaiting_human",
			thread: [
				{ author: "human" },
				{
					author: "agent",
					notes: [
						{ id: "n1", reply: "The provider's limit." },
						{ id: "n2", done: true },
					],
				},
			],
		});

		const read = await api(
			replyTo(askId),
			json({ outcome: "read", version: 1, replies: [{ note: "n1", text: "Fair." }] }),
		);

		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ kind: "update", status: "closed" });
		expect(await completed(moved)).toBe(
			[`Read: update "${title}" (${askId}). 1 reply:`, "n1, on your reply: Fair."].join("\n"),
		);
	});

	it("go to the agent with a question back on a question's context, which it hears, and takes its move on the note", async () => {
		const asked = taskOf(await callTool("ask_question", region()));
		const askId = askOf(asked);

		const back = await api(
			replyTo(askId),
			json({
				outcome: "follow_up",
				version: 1,
				notes: [note({ block: "context" }, "Whose sign-ins?")],
			}),
		);

		expect(back.status).toBe(200);
		expect(await back.json()).toMatchObject({ kind: "question", status: "awaiting_agent" });
		expect(await completed(asked)).toBe(
			[
				`They asked back on question "Which region?" (${askId}), version 1. 1 note:`,
				"n1 on the context: Whose sign-ins?",
				`Next: update_ask (askId "${askId}") with done or a reply on n1. You can change the options in the same call.`,
			].join("\n"),
		);

		taskOf(
			await callTool("update_ask", {
				askId,
				notes: [{ id: "n1", reply: "Everyone's: staff and customers." }],
			}),
		);

		const shown = await api(`/asks/${askId}?owner=owner`);
		expect(await shown.json()).toMatchObject({
			status: "awaiting_human",
			thread: [
				{ author: "human" },
				{ author: "agent", notes: [{ id: "n1", reply: "Everyone's: staff and customers." }] },
			],
		});
	});

	it("are refused on a part of an update it doesn't show, and the read without them goes", async () => {
		const update = await sent(`Retries are live ${crypto.randomUUID()}`);

		for (const [on, message] of [
			[{ block: "context" }, "This update has no context."],
			[{ block: "summary" }, "This update has no summary."],
			[{ block: 2 }, "This update has no block 2."],
			[{ block: "body", quote: "40 seconds" }, "The quote isn't in the body."],
			[{ block: "body", lines: { start: 1, end: 1 } }, "The body takes a quote or nothing."],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one read after another, each refused before the next
			const read = await api(
				replyTo(update.id),
				json({ outcome: "read", version: 1, notes: [note(on)] }),
			);

			expect(read.status, JSON.stringify(on)).toBe(422);
			// oxlint-disable-next-line no-await-in-loop -- reads the answer just given
			expect(await read.json()).toEqual({ code: "reply.invalid", message });
		}

		const read = await api(replyTo(update.id), json({ outcome: "read", version: 1 }));
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ kind: "update", status: "closed" });
	});

	it("are refused on a part of a question it doesn't show, which is all but its context", async () => {
		const asked = await core().askQuestion(OWNER, region(), undefined, undefined, undefined);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const answers = [{ question: "1", selected: ["Dublin"] }];

		for (const [on, message] of [
			[{ block: "body" }, "This question has no body."],
			[{ block: "title" }, "This question has no title."],
			[{ block: 1 }, "This question has no block 1."],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one answer after another, each refused before the next
			const answer = await api(
				replyTo(asked.askId),
				json({ outcome: "answered", version: 1, answers, notes: [note(on)] }),
			);

			expect(answer.status, JSON.stringify(on)).toBe(422);
			// oxlint-disable-next-line no-await-in-loop -- reads the answer just given
			expect(await answer.json()).toEqual({ code: "reply.invalid", message });
		}
	});

	it("are refused on a read of an update no agent follows, as its words are, and the read without them goes", async () => {
		const project = crypto.randomUUID();

		const blocked = await core().permissionDenied(
			OWNER,
			{
				tool: "Bash",
				input: JSON.stringify({ command: `rm -rf ${project}` }),
				reason: "[Destructive or Unwanted Actions]",
				session: crypto.randomUUID(),
				agent: "",
				cwd: `/Users/ada/projects/acme/.worktrees/${project}`,
			},
			undefined,
			undefined,
		);

		if (blocked.outcome !== "done") {
			throw new Error(blocked.outcome);
		}

		for (const extra of [
			{ notes: [note({ block: "title" })] },
			{ replies: [{ note: "n1", text: "Still?" }] },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one read after another, each refused before the next
			const read = await api(
				replyTo(blocked.askId),
				json({ outcome: "read", version: 1, ...extra }),
			);

			expect(read.status, JSON.stringify(extra)).toBe(422);
			// oxlint-disable-next-line no-await-in-loop -- reads the answer just given
			expect(await read.json()).toEqual({
				code: "reply.invalid",
				message: "No agent hears replies on this update.",
			});
		}

		const read = await api(replyTo(blocked.askId), json({ outcome: "read", version: 1 }));
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ kind: "update", status: "closed" });
	});

	it("on an update's body or a question's context fit no review, which has neither", async () => {
		const review = await core().requestReview(
			OWNER,
			{
				title: "Place me",
				summary: "What changed.",
				content: [{ type: "markdown", text: "Prose." }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (review.outcome !== "started") {
			throw new Error(review.outcome);
		}

		for (const [block, message] of [
			["body", "This review has no body."],
			["context", "This review has no context."],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one note's place after another, each refused before the next
			const misfit = await api(
				replyTo(review.askId),
				json({ outcome: "changes_requested", version: 1, notes: [note({ block })] }),
			);

			expect(misfit.status, block).toBe(422);
			// oxlint-disable-next-line no-await-in-loop -- reads the answer just given
			expect(await misfit.json()).toEqual({ code: "reply.invalid", message });
		}
	});
});
