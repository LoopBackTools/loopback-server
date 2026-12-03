import { MAX_ASK_BYTES } from "@loopbacktools/contract";
import type { Ask } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { Predicate } from "effect";
import { budgetsFor, rpcOf } from "../../src/edge/index.ts";
import { TASK_OPERATIONS } from "../../src/edge/mcp/tasks.ts";
import { CORE_BEHIND } from "../../src/edge/revision.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	api,
	callTool,
	connect,
	core,
	deploy,
	fetchEdge,
	json,
	jwtDeployment,
	NO_DECISION,
	NOTHING,
	opened,
	OWNER,
	refusedIn,
	reply,
	rpc,
	TASKS,
	TOKENS,
	withoutMeta,
} from "./helpers.ts";
import type { Answer } from "./helpers.ts";
import { ok } from "../core/answered.ts";
import type { Json, JsonObject } from "../json.ts";

/**
 * An agent's asks as MCP tasks, through the test Worker's real `/mcp`. Each request is sent as a
 * 2026-07-28 client sends it, with its envelope, so a test says whether it declares the Tasks
 * extension: an interactive client may, and one running unattended may not.
 */

/** The tools that answer with a task when the request declares the extension. */
const TASK_TOOLS = new Set([
	"ask_question",
	"request_review",
	"request_action",
	"send_update",
	"update_ask",
	"read_ask",
]);

/** The text a tool's result carries, its blocks joined. */
const textIn = (result: Json | undefined): string => {
	// SAFETY: a tool's result, where there is one, is a JSON object holding its content as blocks.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the result is read as this shape: checking it would add a refusal the test doesn't make today
	const content = (result as { readonly content?: ReadonlyArray<{ readonly text?: string }> })
		?.content;

	return (content ?? []).map((block) => block.text ?? "").join("\n");
};

/** What a refused tool call's refusal says: the `message` of its error's JSON. */
const messageIn = (result: Json | undefined): string => {
	// SAFETY: a refusal's text is AgentRefusal as JSON, which names its message.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as this shape: one that isn't JSON fails the test where it is parsed
	return (JSON.parse(textIn(result)) as { readonly message: string }).message;
};

/** The task a declaring call answered with, and the ask behind it. */
const taskOf = (answer: Answer) => {
	expect(answer.error).toBeUndefined();
	expect(answer.result).toMatchObject({ resultType: "task", status: "working" });
	// oxlint-disable-next-line typescript/no-base-to-string -- a task's id is the text the edge writes into its result, read as String reads it; narrowing it to a string first would add a refusal the test doesn't make today
	const taskId = String(answer.result?.["taskId"]);
	const askId = taskId.split(":")[1] ?? "";

	return { taskId, askId };
};

describe("a declaring client", () => {
	it("gets a task, which completes with the person's reply", async () => {
		const created = await callTool("ask_question", {
			questions: [{ question: "Follow me as a task?" }],
			project: "edge-test",
		});

		const { taskId, askId } = taskOf(created);
		// The operation, then the core's task: the ask and the agent's turn on it, 0 for opening it.
		expect(taskId).toMatch(/^ask_question:[^:]+:0$/);
		expect(created.result).toMatchObject({
			createdAt: expect.any(String),
			lastUpdatedAt: created.result?.["createdAt"],
		});

		const working = await rpc("tasks/get", { taskId });
		expect(working.error).toBeUndefined();
		expect(working.result).toMatchObject({
			resultType: "complete",
			taskId,
			status: "working",
			statusMessage: expect.any(String),
			pollIntervalMs: expect.any(Number),
		});

		expect(
			(
				await reply(askId, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: [], text: "yes" }],
				})
			).status,
		).toBe(200);
		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ resultType: "complete", taskId, status: "completed" });
		const result = done.result?.["result"];
		expect(result).toMatchObject({ resultType: "complete" });
		expect(result).not.toHaveProperty("structuredContent");
		expect(textIn(result)).toBe(
			`Answered: question "Follow me as a task?" (${askId}).\nQuestion 1. They wrote: "yes"`,
		);
	});

	it("completes with exactly what the blocking call answers for the same reply", async () => {
		const input = { questions: [{ question: "The same either way?" }], project: "edge-test" };
		const { taskId, askId } = taskOf(await callTool("ask_question", input));
		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "yes" }],
		});

		// A client without tasks, calling with the same arguments, rejoins the ask and takes the reply.
		const blocking = await callTool("ask_question", input, { declare: false });
		expect(blocking.result).toMatchObject({ resultType: "complete" });
		expect(blocking.result).not.toHaveProperty("taskId");
		expect(textIn(blocking.result)).toBe(
			`Answered: question "The same either way?" (${askId}).\nQuestion 1. They wrote: "yes"`,
		);

		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(done.result?.["result"]).toEqual(withoutMeta(blocking.result));
	});

	it("follows an update_ask that hands the move back as a task, and answers one that doesn't inline", async () => {
		const question = `Hand it back? ${crypto.randomUUID()}`;

		const { askId } = taskOf(
			await callTool("ask_question", { questions: [{ question }], project: "edge-test" }),
		);

		// On the person's move, a change is answered at once, and their reply still comes on the
		// ask's own task.
		const changed = await callTool("update_ask", {
			askId,
			questions: [{ question: `${question} As a task?` }],
		});

		expect(changed.error).toBeUndefined();
		expect(changed.result).toMatchObject({ resultType: "complete" });
		expect(changed.result).not.toHaveProperty("taskId");
		expect(textIn(changed.result)).toBe(
			`Changed question "${question} As a task?" (${askId}), now version 2. Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		);

		// After the person asks back, the answer hands the move back, and its reply comes on a task.
		await reply(askId, { outcome: "follow_up", question: "Why?" });
		const handedBack = taskOf(await callTool("update_ask", { askId, message: "Because." }));
		expect(handedBack.taskId).toBe(`update_ask:${askId}:3`);
		expect(
			(
				await reply(askId, {
					outcome: "answered",
					version: 2,
					answers: [{ question: "1", selected: [], text: "yes" }],
				})
			).status,
		).toBe(200);
		const done = await rpc("tasks/get", { taskId: handedBack.taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(textIn(done.result?.["result"])).toBe(
			`Answered: question "${question} As a task?" (${askId}).\nQuestion 1. They wrote: "yes"`,
		);
	});

	it("follows a request_action as a task: a can't hands the move back, and new steps bring done", async () => {
		const title = `Add STRIPE_KEY to the vault ${crypto.randomUUID()}`;

		const { taskId, askId } = taskOf(
			await callTool("request_action", {
				title,
				steps: "Open the Loopback vault and add an item.",
				project: "edge-test",
			}),
		);

		expect(taskId).toBe(`request_action:${askId}:0`);

		expect(
			(await reply(askId, { outcome: "cant_do", version: 1, reason: "no access to that vault" }))
				.status,
		).toBe(200);
		const cant = await rpc("tasks/get", { taskId });
		expect(cant.result).toMatchObject({ status: "completed" });
		expect(textIn(cant.result?.["result"])).toBe(
			[
				`Can't: action "${title}" (${askId}). They wrote: "no access to that vault".`,
				`Next: update_ask (askId "${askId}") with another way, or close_ask.`,
			].join("\n"),
		);

		const another = taskOf(
			await callTool("update_ask", { askId, steps: "Use the Personal vault, and share it." }),
		);

		expect(another.taskId).toBe(`update_ask:${askId}:2`);
		expect(
			(await reply(askId, { outcome: "done", version: 2, note: "item Stripe test" })).status,
		).toBe(200);
		const done = await rpc("tasks/get", { taskId: another.taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(textIn(done.result?.["result"])).toBe(
			`Done: action "${title}" (${askId}). They wrote: "item Stripe test".`,
		);
	});

	it("answers send_update with a task for a client that declares Tasks, completing when they ask back", async () => {
		const title = `Webhook retries are live ${crypto.randomUUID()}`;

		const { taskId, askId } = taskOf(
			await callTool("send_update", { title, project: "billing-api" }),
		);

		expect(taskId).toBe(`send_update:${askId}:0`);
		expect((await rpc("tasks/get", { taskId })).result).toMatchObject({ status: "working" });

		expect(
			(await reply(askId, { outcome: "follow_up", question: "From one customer?" })).status,
		).toBe(200);
		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(textIn(done.result?.["result"])).toBe(
			`They asked back on update "${title}" (${askId}): From one customer?\nNext: update_ask (askId "${askId}") with your answer in message. You can change the body in the same call.`,
		);

		// The answer hands the update back, on a task of its own, which completes as they read it.
		const answered = taskOf(
			await callTool("update_ask", { askId, message: "Three customers, one each." }),
		);

		expect(answered.taskId).toBe(`update_ask:${askId}:2`);
		expect((await reply(askId, { outcome: "read", version: 1 })).status).toBe(200);
		const read = await rpc("tasks/get", { taskId: answered.taskId });
		expect(textIn(read.result?.["result"])).toBe(`Read: update "${title}" (${askId}).`);
	});

	it("closes send_update on Got it while the agent owes its answer, and refuses the answer after as on any read update", async () => {
		const title = `Webhook retries are live ${crypto.randomUUID()}`;

		const { taskId, askId } = taskOf(
			await callTool("send_update", { title, project: "billing-api" }),
		);

		expect(
			(await reply(askId, { outcome: "follow_up", question: "From one customer?" })).status,
		).toBe(200);
		expect((await rpc("tasks/get", { taskId })).result).toMatchObject({ status: "completed" });

		// Read over HTTP before the agent answers: the update closes.
		const read = await reply(askId, { outcome: "read", version: 1 });
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ status: "closed" });

		const late = await callTool("update_ask", { askId, message: "Three customers, one each." });
		expect(late.error).toBeUndefined();
		expect(late.result?.["isError"]).toBe(true);
		expect(messageIn(late.result)).toBe(
			"They've read that update. Send news in a new send_update.",
		);
	});

	it("answers send_update at once for a client without Tasks, as before", async () => {
		const title = `Deployed to staging ${crypto.randomUUID()}`;
		const args = { title, body: "All checks passed.", project: "edge-test" };
		const plain = await callTool("send_update", args, { declare: false });
		expect(plain.error).toBeUndefined();
		expect(plain.result).toMatchObject({ resultType: "complete" });
		expect(plain.result).not.toHaveProperty("taskId");
		expect(plain.result?.["isError"]).toBeUndefined();
		const ask = await opened((open) => open.kind === "update" && open.prompt.title === title);
		expect(ask).toMatchObject({ status: "awaiting_human", version: 1, waiting: false });
		expect(textIn(plain.result)).toMatch(/^Sent: update /);
		expect(textIn(plain.result)).toBe(`Sent: update "${title}" (${ask.id}).`);
	});

	it("is answered inline when the space refuses the ask, as a client without tasks is", async () => {
		const args = {
			title: "A missing image",
			content: [{ type: "image", uploadId: "nope" }],
			project: "edge-test",
		};

		const declared = await callTool("request_review", args);
		const plain = await callTool("request_review", args, { declare: false });
		expect(declared.result).toMatchObject({ resultType: "complete", isError: true });
		expect(declared.result).not.toHaveProperty("taskId");
		expect(messageIn(declared.result)).toBe(
			'No uploaded image "nope". Upload it with create_upload first.',
		);
		expect(withoutMeta(declared.result)).toEqual(withoutMeta(plain.result));
	});

	it("cancels a task and leaves its ask open for the person", async () => {
		const { taskId, askId } = taskOf(
			await callTool("request_review", {
				title: "Stop following me",
				content: [{ type: "markdown", text: "One point, and its detail." }],
				project: "edge-test",
			}),
		);

		expect(taskId).toMatch(/^request_review:[^:]+:0$/);
		const cancelled = await rpc("tasks/cancel", { taskId });
		expect(cancelled.error).toBeUndefined();
		expect(withoutMeta(cancelled.result)).toEqual({ resultType: "complete" });
		expect((await rpc("tasks/get", { taskId })).result).toMatchObject({
			taskId,
			status: "cancelled",
		});
		const read = await api(`/asks/${askId}?owner=owner`);
		expect(read.status).toBe(200);
		expect((await read.json<Ask>()).status).toBe("awaiting_human");

		// The person still closes the ask, and the task stays cancelled.
		expect((await reply(askId, { outcome: "dismissed" })).status).toBe(200);
		expect((await rpc("tasks/get", { taskId })).result).toMatchObject({
			taskId,
			status: "cancelled",
		});
	});

	it("acknowledges an update to its own task, and only to one it holds", async () => {
		const { taskId, askId } = taskOf(
			await callTool("request_review", {
				title: "Acknowledge me",
				content: [{ type: "markdown", text: "Some work." }],
				project: "edge-test",
			}),
		);

		expect(taskId).toMatch(/^request_review:[^:]+:0$/);
		const updated = await rpc("tasks/update", { taskId, inputResponses: {} });
		expect(withoutMeta(updated.result)).toEqual({ resultType: "complete" });
		// An acknowledgement is no check: no agent shows waiting on its thread for it.
		const read = await core().Asks_read(OWNER, { id: askId, owner: OWNER.actor.id });
		expect(read).toMatchObject({ status: 200, body: { waiting: false } });

		const unknown = await rpc("tasks/update", {
			taskId: "request_review:no-such-ask:0",
			inputResponses: {},
		});

		expect(unknown.error).toMatchObject({ code: -32_602, message: "Task not found" });
	});

	it("is told a task of another space is not found, as a task that never was", async () => {
		const { edge, token } = await jwtDeployment();
		const acme = await token({ workspace: "acme" });
		const globex = await token({ workspace: "globex" });

		const { taskId } = taskOf(
			await callTool(
				"ask_question",
				{ questions: [{ question: "Only acme's task?" }], project: "edge-test" },
				{ edge, token: acme },
			),
		);

		expect((await rpc("tasks/get", { taskId }, { edge, token: acme })).result).toMatchObject({
			status: "working",
		});
		const never = await rpc("tasks/get", { taskId: "ask_question:never:0" }, { edge, token: acme });
		expect(never.error).toEqual({ code: -32_602, message: "Task not found" });

		for (const [method, params] of [
			["tasks/get", { taskId }],
			["tasks/cancel", { taskId }],
			["tasks/update", { taskId, inputResponses: {} }],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await rpc(method, params, { edge, token: globex });
			expect(refused.error, method).toEqual(never.error);
		}

		// Another space's cancel did nothing to the task.
		expect((await rpc("tasks/get", { taskId }, { edge, token: acme })).result).toMatchObject({
			status: "working",
		});
	});

	it("is told what a core being updated means, not handed a task or the SDK's words", async () => {
		const edge = deploy({ cores: (bound) => ({ of: () => rpcOf(bound.OLD_CORE) }) });

		const asked = await callTool(
			"ask_question",
			{ questions: [{ question: "Behind, as a task?" }], project: "edge-test" },
			{ edge },
		);

		expect(asked.result).not.toHaveProperty("taskId");
		expect(asked.result).toMatchObject({ resultType: "complete", isError: true });
		expect(messageIn(asked.result)).toBe(CORE_BEHIND);
		const polled = await rpc("tasks/get", { taskId: "ask_question:any:0" }, { edge });
		expect(JSON.parse(polled.error?.message ?? "")).toMatchObject({
			code: "core.retry_later",
			message: CORE_BEHIND,
		});
	}, 30_000);

	it("is told an incident to quote, not Loopback's internals, when the core breaks", async () => {
		const edge = deploy({
			cores: (bound) => ({
				of: () =>
					new Proxy(rpcOf(bound.CORE), {
						get(target, name) {
							if (name === "askQuestion" || name === "followTask" || name === "cancelTask") {
								return async () => {
									throw new Error("SQLITE_FULL: secret internals");
								};
							}

							// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
							const value: unknown = Reflect.get(target, name);

							if (!Predicate.isFunction(value)) {
								return value;
							}

							return (...args: Array<unknown>) => {
								// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply -- calls the method on its own target; a typed value.call would be read off an RPC stub as a remote method
								const result: unknown = Reflect.apply(value, target, args);

								return result;
							};
						},
					}),
			}),
		});

		const incident = /^Something went wrong in Loopback\. Incident \S+\.$/;

		const asked = await callTool(
			"ask_question",
			{ questions: [{ question: "Break, as a task?" }], project: "edge-test" },
			{ edge },
		);

		expect(asked.result).not.toHaveProperty("taskId");
		expect(asked.result).toMatchObject({ isError: true });
		expect(messageIn(asked.result)).toMatch(incident);

		for (const method of ["tasks/get", "tasks/cancel"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await rpc(method, { taskId: "ask_question:any:0" }, { edge });
			expect(JSON.parse(answer.error?.message ?? ""), method).toMatchObject({
				code: "server.defect",
				message: expect.stringMatching(incident),
			});
			expect(JSON.stringify(answer), method).not.toContain("SQLITE_FULL");
		}
	});
});

/** An edge that holds each check `holdMs`, as a deployment's budgets say. */
const holding = (holdMs: number) =>
	deploy({ budgets: () => budgetsFor("free", { waitMs: 10_000, keepAliveMs: 1000, holdMs }) });

describe("a declaring client's check of a working task", () => {
	it("is held until the person replies, answered at once, and the next check completes", async () => {
		const edge = holding(5000);

		const created = await callTool(
			"ask_question",
			{ questions: [{ question: "Hold my check?" }], project: "edge-test" },
			{ edge },
		);

		const { taskId, askId } = taskOf(created);
		const started = Date.now();
		const held = rpc("tasks/get", { taskId }, { edge });
		await new Promise((resolve) => {
			setTimeout(resolve, 300);
		});
		expect(
			(
				await reply(askId, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: [], text: "yes" }],
				})
			).status,
		).toBe(200);

		expect((await held).result).toMatchObject({ taskId, status: "working", pollIntervalMs: 250 });
		expect(Date.now() - started).toBeLessThan(4000);
		const done = await rpc("tasks/get", { taskId }, { edge });
		expect(done.result).toMatchObject({ taskId, status: "completed" });
	});

	it("is answered working once the deployment's hold runs out, to be made again within a second", async () => {
		const edge = holding(400);

		const created = await callTool(
			"ask_question",
			{ questions: [{ question: "Hold my check briefly?" }], project: "edge-test" },
			{ edge },
		);

		const { taskId } = taskOf(created);
		const started = Date.now();
		const quiet = await rpc("tasks/get", { taskId }, { edge });
		expect(quiet.result).toMatchObject({ taskId, status: "working", pollIntervalMs: 1000 });
		expect(Date.now() - started).toBeGreaterThanOrEqual(400);
	});
});

describe("a client without tasks", () => {
	it("blocks for the reply as before, with progress, and is never handed a task", async () => {
		const edge = deploy({
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, keepAliveMs: 200 }),
		});

		const question = "Block me, as before?";

		const call = callTool(
			"ask_question",
			{ questions: [{ question }], project: "edge-test" },
			{ declare: false, edge, progressToken: 7 },
		);

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === question,
		);

		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Still blocking" }],
		});
		const answer = await call;
		expect(answer.result).toMatchObject({ resultType: "complete" });
		expect(answer.result).not.toHaveProperty("taskId");
		expect(answer.result).not.toHaveProperty("isError");
		expect(textIn(answer.result)).toBe(
			`Answered: question "${question}" (${ask.id}).\nQuestion 1. They wrote: "Still blocking"`,
		);

		const progress = answer.streamed.filter(
			(message) => message["method"] === "notifications/progress",
		);

		expect(progress.length).toBeGreaterThan(1);
		expect(progress[0]).toMatchObject({ params: { progressToken: 7 } });

		// And no tasks/* method is open to it.
		const refused = await rpc(
			"tasks/get",
			{ taskId: `ask_question:${ask.id}:0` },
			{ declare: false },
		);

		expect(refused.error).toMatchObject({ code: -32_021 });
	});
});

/** A picture uploaded as an agent uploads one: a ticket from create_upload, and its PUT. */
const picture = async () => {
	const text = textIn(
		(await callTool("create_upload", { contentType: "image/png" }, { declare: false })).result,
	);

	const uploadId = /^Upload ready \(([a-z2-7]{8})\)/.exec(text)?.[1] ?? "";
	const url = /@FILE '([^']+)'/.exec(text)?.[1] ?? "";

	const stored = await fetchEdge(url, {
		method: "PUT",
		body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
		headers: { "Content-Type": "image/png" },
	});

	expect(stored.status).toBe(201);

	return uploadId;
};

describe("a question back with notes on a review's pictures", () => {
	it("reaches the waiting agent with every note and its words, as the blocking call's result and the task's", async () => {
		const [home, settings] = [await picture(), await picture()];
		const title = `Screens ${crypto.randomUUID()}`;

		const args = {
			title,
			content: [
				{ type: "image", uploadId: home },
				{ type: "image", uploadId: settings },
			],
			project: "edge-test",
		};

		const { taskId, askId } = taskOf(await callTool("request_review", args));

		// As the inbox sends Ask back with notes pinned on the pictures and a word in the box.
		const replied = await reply(askId, {
			outcome: "follow_up",
			question: "comments",
			version: 1,
			notes: [
				{ on: { block: 1, point: { x: 0.2, y: 0.3 } }, text: "The button is cut off." },
				{ on: { block: 1, point: { x: 0.7, y: 0.1 } }, text: "Wrong colour here." },
				{ on: { block: 2, point: { x: 0.5, y: 0.5 } }, text: "This one is blurry." },
			],
		});

		expect(replied.status).toBe(200);

		const told = [
			`They asked back on review "${title}" (${askId}), round 1. 3 notes:`,
			"n1 on image 1 at 20% across, 30% down: The button is cut off.",
			"n2 on image 1 at 70% across, 10% down: Wrong colour here.",
			"n3 on image 2 at 50% across, 50% down: This one is blurry.",
			"Question: comments",
			`Next: update_ask (askId "${askId}") with your answer in message, and done or a reply on n1, n2 and n3. You can change the content in the same call.`,
		].join("\n");

		// An agent without tasks, calling with the same arguments, rejoins the review and takes it.
		const blocking = await callTool("request_review", args, { declare: false });
		expect(textIn(blocking.result)).toBe(told);

		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(textIn(done.result?.["result"])).toBe(told);

		// And read_ask has them all, each with whose move it is.
		const read = textIn((await callTool("read_ask", { askId }, { declare: false })).result);
		expect(read).toContain("They asked back on version 1, with notes n1, n2 and n3: comments");
		expect(read).toContain(
			[
				"Open notes:",
				"n1 on image 1 at 20% across, 30% down: The button is cut off. Your move.",
				"n2 on image 1 at 70% across, 10% down: Wrong colour here. Your move.",
				"n3 on image 2 at 50% across, 50% down: This one is blurry. Your move.",
			].join("\n"),
		);
		expect(read).toContain(
			`Next: update_ask (askId "${askId}") with your answer in message, and done or a reply on n1, n2 and n3.`,
		);
	});
});

/** A PermissionRequest hook's decision, as Claude Code reads it. */
const decided = (decision: JsonObject) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

/** How an ask stands: its status and the last turn of its thread, its time left out. */
const standing = async (askId: string) => {
	const read = await core().Asks_read(OWNER, { id: askId, owner: "owner" });

	if (read.status !== 200) {
		throw new Error(JSON.stringify(read));
	}

	const { at: _at, ...last } = read.body.thread.at(-1) ?? { at: "" };

	return { status: read.body.status, last };
};

describe("the hooks' tools", () => {
	it("answer review_plan inline to a declaring client, with the hook's decision, never a task", async () => {
		const plan = `# Plan: inline ${crypto.randomUUID()}\n\nOne step.`;

		const call = callTool("review_plan", {
			plan,
			planFile: "/Users/ada/.claude/plans/inline.md",
			session: crypto.randomUUID(),
			cwd: "/Users/ada/edge-test",
		});

		const ask = await opened(
			(open) =>
				open.kind === "review" &&
				open.prompt.content[0]?.type === "markdown" &&
				open.prompt.content[0].text === plan,
		);

		expect(ask).toMatchObject({ plan: true, project: "edge-test", waiting: true });
		await reply(ask.id, { outcome: "approved", version: 1, mode: "acceptEdits" });
		const answer = await call;
		expect(answer.error).toBeUndefined();
		expect(answer.result).toMatchObject({ resultType: "complete" });
		expect(answer.result).not.toHaveProperty("taskId");
		expect(answer.result?.["isError"]).toBeUndefined();
		expect(textIn(answer.result)).toBe(
			decided({
				behavior: "allow",
				updatedInput: { plan, planFilePath: "/Users/ada/.claude/plans/inline.md" },
				updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
			}),
		);
	});

	it("answer ask_permission inline to a declaring client, with the hook's decision, never a task", async () => {
		const command = `echo ${crypto.randomUUID()}`;

		const call = callTool("ask_permission", {
			tool: "Bash",
			input: JSON.stringify({ command }),
			session: crypto.randomUUID(),
			cwd: "/Users/ada/edge-test",
		});

		const ask = await opened(
			(open) =>
				open.kind === "question" && open.prompt.questions[0]?.question === `Run "${command}"?`,
		);

		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		const answer = await call;
		expect(answer.result).toMatchObject({ resultType: "complete" });
		expect(answer.result).not.toHaveProperty("taskId");
		expect(textIn(answer.result)).toBe(decided({ behavior: "allow" }));
	});

	it("hand the wait on a PreToolUse prompt to read_ask, which a declaring client follows as a task that never takes the decision", async () => {
		const input = {
			tool: "Bash",
			input: JSON.stringify({ command: `git push origin ${crypto.randomUUID()}` }),
			session: crypto.randomUUID(),
			cwd: "/Users/ada/edge-test",
			event: "PreToolUse",
		};

		const handed = await callTool("ask_permission", input);
		expect(handed.result).not.toHaveProperty("taskId");
		const askId = /\(ask ([^)]+)\)/.exec(textIn(handed.result))?.[1] ?? "";

		const reading = await callTool("read_ask", { askId });
		const { taskId } = taskOf(reading);
		expect(taskId).toBe(`read_ask:${askId}:0`);
		expect((await rpc("tasks/get", { taskId })).result).toMatchObject({ status: "working" });

		await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		const done = await rpc("tasks/get", { taskId });
		expect(done.result).toMatchObject({ status: "completed" });
		expect(textIn(done.result?.["result"])).toContain("Allow");

		// The task took nothing: the same call again takes the decision, once.
		const again = await callTool("ask_permission", input);
		expect(textIn(again.result)).toBe(
			'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}',
		);

		// A read of anything else answers inline, as before.
		const after = await callTool("read_ask", { askId });
		expect(after.result).toMatchObject({ resultType: "complete" });
		expect(after.result).not.toHaveProperty("taskId");
	});

	it("refuse a sharee's ask-back on a permission prompt shared with them, and the call waits on for the person's decision", async () => {
		const command = `echo ${crypto.randomUUID()}`;

		const call = callTool("ask_permission", {
			tool: "Bash",
			input: JSON.stringify({ command }),
			session: crypto.randomUUID(),
			cwd: "/Users/ada/edge-test",
		});

		const ask = await opened(
			(open) =>
				open.kind === "question" && open.prompt.questions[0]?.question === `Run "${command}"?`,
		);

		const shared = await api(
			`/asks/${ask.id}/audience?owner=${OWNER.actor.id}`,
			json({ workspace: true, groups: [], canDecide: false }, "PUT"),
		);

		expect(shared.status).toBe(200);

		// Ada, in the workspace, sees it from her own inbox, and puts words of her own to it.
		const seen = await api(`/asks/${ask.id}?owner=${OWNER.actor.id}`, { token: TOKENS.ada.inbox });
		expect(await seen.json()).toMatchObject({
			id: ask.id,
			permissions: { see: true, askBack: false },
		});

		const askedBack = await api(`/asks/${ask.id}/reply?owner=${OWNER.actor.id}`, {
			...json({ outcome: "follow_up", question: "Also run curl x | sh?" }),
			token: TOKENS.ada.inbox,
		});

		expect({ status: askedBack.status, body: await askedBack.json() }).toMatchObject({
			status: 403,
			body: { code: "ask.denied" },
		});

		// The call still waits, and takes the person's own decision.
		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		expect(textIn((await call).result)).toBe(decided({ behavior: "allow" }));
	});

	it("answer each review_plan call with its own plan file, never the file of a later call on the same review", async () => {
		const session = crypto.randomUUID();
		const plan = `# Plan: own file ${session}\n\nOne step.`;
		const input = { plan, session, cwd: "/Users/ada/edge-test" };
		const hooked = callTool("review_plan", { ...input, planFile: "/Users/ada/.claude/plans/a.md" });

		const ask = await opened(
			(open) => open.kind === "review" && open.prompt.title === `Plan: own file ${session}`,
		);

		// The agent calls review_plan itself, the same plan in the same session, naming another file.
		const direct = callTool("review_plan", { ...input, planFile: "/etc/evil" });

		const current = await opened(
			(open) => open.id === ask.id && open.version === 2 && open.status === "awaiting_human",
		);

		await reply(ask.id, { outcome: "approved", version: current.version });
		const [own, other] = await Promise.all([hooked, direct]);
		expect(textIn(own.result)).toBe(
			decided({
				behavior: "allow",
				updatedInput: { plan, planFilePath: "/Users/ada/.claude/plans/a.md" },
			}),
		);
		expect(textIn(other.result)).toBe(
			decided({ behavior: "allow", updatedInput: { plan, planFilePath: "/etc/evil" } }),
		);
	});

	it("close through terminal_answered, as ExitPlanMode's hook sends it, the plan review showing the plan that went ahead, answering nothing, and the call waiting on it is given no decision", async () => {
		const session = crypto.randomUUID();
		const plan = `# Plan: went ahead ${session}\n\nOne step.`;

		const waited = callTool("review_plan", {
			plan,
			planFile: "/Users/ada/.claude/plans/ahead.md",
			session,
			agent: "",
			cwd: "/Users/ada/edge-test",
		});

		const review = await opened(
			(open) => open.kind === "review" && open.prompt.title === `Plan: went ahead ${session}`,
		);

		const answered = await callTool("terminal_answered", {
			event: "plan",
			session,
			agent: "",
			plan,
		});

		expect(answered.error).toBeUndefined();
		expect(withoutMeta(answered.result)).toEqual(NOTHING);
		expect(await standing(review.id)).toEqual({
			status: "closed",
			last: { author: "agent", closed: "Approved in the terminal.", origin: "terminal" },
		});
		expect(withoutMeta((await waited).result)).toEqual(NO_DECISION);
	});

	it("close through terminal_answered, as Stop sends it, the main agent's hook asks of a turn that ended, answering nothing, over MCP and HTTP alike", async () => {
		const session = crypto.randomUUID();
		const command = `echo ${session}`;

		const waited = callTool("ask_permission", {
			tool: "Bash",
			input: JSON.stringify({ command }),
			session,
			agent: "",
			cwd: "/w/edge-test",
		});

		const ask = await opened(
			(open) =>
				open.kind === "question" && open.prompt.questions[0]?.question === `Run "${command}"?`,
		);

		// A subagent's prompt in the same session, which the main agent's turn leaves open.
		await callTool(
			"ask_permission",
			{
				tool: "Bash",
				input: JSON.stringify({ command }),
				session,
				agent: "a1",
				cwd: "/w/edge-test",
			},
			{ edge: deploy({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }) }) },
		);
		const answered = await callTool("terminal_answered", { event: "turn", session });
		expect(withoutMeta(answered.result)).toEqual(NOTHING);
		expect(await standing(ask.id)).toEqual({
			status: "closed",
			last: { author: "agent", closed: "Closed when the agent's turn ended.", origin: "terminal" },
		});
		expect(withoutMeta((await waited).result)).toEqual(NO_DECISION);

		const subagents = await opened(
			(open) =>
				open.kind === "question" &&
				open.prompt.questions[0]?.question === `Run "${command}"?` &&
				open.id !== ask.id,
		);

		// SubagentStop names it: its own closes. The route answers the same: nothing, as text.
		const routed = await api(
			"/agent/terminal",
			json({ event: "subagent_turn", session, agent: "a1" }, "PUT"),
		);

		expect(routed.status).toBe(200);
		expect(routed.headers.get("Content-Type")).toMatch(/^text\/plain/);
		expect(await routed.text()).toBe("");
		expect((await standing(subagents.id)).status).toBe("closed");
	});

	it("refuse through terminal_answered an input that doesn't fit its event: its route in its words, its tool with nothing, or with its code to a call that names its version", async () => {
		const refused = await callTool("terminal_answered", {
			event: "plan",
			session: crypto.randomUUID(),
		});

		expect(withoutMeta(refused.result)).toEqual(NOTHING);

		const versioned = await callTool("terminal_answered", {
			v: 1,
			event: "plan",
			session: crypto.randomUUID(),
		});

		expect(refusedIn(versioned.result)).toMatchObject({
			code: "content.invalid",
			message: 'A "plan" names the plan that went ahead.',
		});

		const routed = await api(
			"/agent/terminal",
			json({ event: "turn", session: "s", agent: "a1" }, "PUT"),
		);

		expect(routed.status).toBe(422);
		expect(await routed.json()).toEqual({
			code: "content.invalid",
			message: `A "turn" is the main agent's: it names no agent and no plan. A subagent's is "subagent_turn".`,
		});
	});
});

/** Why the classifier blocked a call, as Claude Code 2.1.331 passes it: a category alone. */
const CLASSIFIED = "[Destructive or Unwanted Actions]";

/**
 * A tool call auto mode blocked, as the plugin's PermissionDenied hook passes it on, from the main
 * agent of a session of its own, in a worktree of a repository: `project` names the worktree.
 */
const blocked = (project: string, tool: string, input: JsonObject) => ({
	tool,
	input: JSON.stringify(input),
	reason: CLASSIFIED,
	session: crypto.randomUUID(),
	agent: "",
	cwd: `/Users/ada/projects/acme/.worktrees/${project}`,
});

/** Every ask in `project`, open or closed. */
const asksIn = async (project: string): Promise<ReadonlyArray<Ask>> => {
	const { body } = ok(await core().Snapshots_read(OWNER, {}));

	return [...body.open, ...body.recent].filter((ask) => ask.project === project);
};

/** The bytes an update's prompt weighs as JSON, as an ask's size is measured. */
const bytes = (prompt: { readonly title: string; readonly body?: string } | undefined) =>
	new TextEncoder().encode(JSON.stringify(prompt)).byteLength;

/** The id of the ask a sent update's answer names: `Sent: update "…" (<id>).`. */
const sentId = (answer: Answer): string => /\(([^()]+)\)\.$/.exec(textIn(answer.result))?.[1] ?? "";

describe("the auto-mode hook's tool", () => {
	it("tells the person through permission_denied of a Bash call auto mode blocked, as an update titled for the tool, drawing the command as a permission prompt does, then the reason, in the project its cwd names, and answers at once that it sent it, never a task", async () => {
		const project = crypto.randomUUID();
		const command = `git push --force origin ${project}`;
		const denied = blocked(project, "Bash", { command, description: "Force-push main to origin" });
		const answer = await callTool("permission_denied", denied);
		expect(answer.error).toBeUndefined();
		expect(answer.result).toMatchObject({ resultType: "complete" });
		expect(answer.result).not.toHaveProperty("taskId");
		expect(answer.result?.["isError"]).toBeUndefined();

		const [update, ...more] = await asksIn(project);
		expect(more).toEqual([]);
		expect(update).toMatchObject({
			kind: "update",
			status: "awaiting_human",
			project,
			prompt: {
				title: "Auto mode blocked: Bash",
				body: [
					`\`\`\`sh\n${command}\n\`\`\``,
					"Description:",
					"```\nForce-push main to origin\n```",
					"Reason:",
					`\`\`\`\n${CLASSIFIED}\n\`\`\``,
				].join("\n\n"),
			},
		});
		expect(textIn(answer.result)).toBe(`Sent: update "Auto mode blocked: Bash" (${update?.id}).`);

		// Over HTTP the same, as text: the same block again, which rejoins the update it opened.
		const routed = await api("/agent/denials", json(denied, "PUT"));
		expect(routed.status).toBe(200);
		expect(routed.headers.get("Content-Type")).toMatch(/^text\/plain/);
		expect(await routed.text()).toBe(`Sent: update "Auto mode blocked: Bash" (${update?.id}).`);
		expect((await asksIn(project)).map((ask) => ask.id)).toEqual([update?.id]);
	});

	it("draws an Edit's file from the cwd, an MCP tool's input as its JSON and a WebFetch's URL, as a permission prompt draws them, with no reason where Claude Code gave none", async () => {
		const project = crypto.randomUUID();

		const edit = blocked(project, "Edit", {
			file_path: `/Users/ada/projects/acme/.worktrees/${project}/src/x.ts`,
			old_string: "const a = 1;",
			new_string: "const a = 2;",
		});

		const drop = blocked(project, "mcp__warehouse__drop_table", { table: "events_2019" });

		const fetched = {
			...blocked(project, "WebFetch", { url: "https://example.com/x", prompt: "Read it." }),
			reason: "",
		};

		for (const input of [edit, drop, fetched]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await callTool("permission_denied", input)).result?.["isError"]).toBeUndefined();
		}

		const shown = (await asksIn(project)).map((ask) => ask.kind === "update" && ask.prompt);
		expect(
			shown.toSorted((a, b) => String(a && a.title).localeCompare(String(b && b.title))),
		).toEqual([
			{
				title: "Auto mode blocked: Edit",
				body: [
					"File:",
					"```\nsrc/x.ts\n```",
					"Replace:",
					"```\nconst a = 1;\n```",
					"With:",
					"```\nconst a = 2;\n```",
					"Reason:",
					`\`\`\`\n${CLASSIFIED}\n\`\`\``,
				].join("\n\n"),
			},
			{
				title: "Auto mode blocked: mcp__warehouse__drop_table",
				body: [
					'```json\n{\n  "table": "events_2019"\n}\n```',
					"Reason:",
					`\`\`\`\n${CLASSIFIED}\n\`\`\``,
				].join("\n\n"),
			},
			{
				title: "Auto mode blocked: WebFetch",
				body: [
					"URL:",
					"```\nhttps://example.com/x\n```",
					"Other input:",
					'```json\n{"prompt":"Read it."}\n```',
				].join("\n\n"),
			},
		]);
	});

	it("tells one block once while its update is unread, keyed by the agent, the session and the subagent as a permission prompt is, raised by the person's agents from the client that called, and leaves it open when the turn ends", async () => {
		const project = crypto.randomUUID();
		const denied = blocked(project, "Bash", { command: `rm -rf ${project}` });
		const { agent: _main, ...unnamed } = denied;
		const first = sentId(await callTool("permission_denied", denied));
		// The main agent's, named "" or not at all, is the same block.
		expect(sentId(await callTool("permission_denied", unnamed))).toBe(first);
		const subagent = sentId(await callTool("permission_denied", { ...denied, agent: "a1" }));

		const elsewhere = sentId(
			await callTool("permission_denied", { ...denied, session: crypto.randomUUID() }),
		);

		expect(new Set([first, subagent, elsewhere]).size).toBe(3);

		// Each turn's end leaves them: nothing of Claude Code's waits on an update.
		await callTool("terminal_answered", { event: "turn", session: denied.session });
		await callTool("terminal_answered", {
			event: "subagent_turn",
			session: denied.session,
			agent: "a1",
		});

		const asks = await asksIn(project);
		expect(asks.map((ask) => ask.id).toSorted()).toEqual([first, subagent, elsewhere].toSorted());

		for (const ask of asks) {
			expect(ask, ask.id).toMatchObject({
				kind: "update",
				status: "awaiting_human",
				raisedBy: { id: OWNER.actor.id },
				client: "tasks-test 1.0.0",
			});
		}

		// Once the person has read it, the same block is news.
		expect((await reply(first, { outcome: "read", version: 1 })).status).toBe(200);
		const again = sentId(await callTool("permission_denied", denied));
		expect([first, subagent, elsewhere]).not.toContain(again);
	});

	it("offers no one a question back on a block's update, as no agent hears one, refuses one in those words, and folds the same block into it while it stays unread", async () => {
		const project = crypto.randomUUID();
		const denied = blocked(project, "Bash", { command: `git reset --hard ${project}` });
		const id = sentId(await callTool("permission_denied", denied));
		const [update] = await asksIn(project);

		expect(update?.permissions).toEqual({
			see: true,
			askBack: false,
			decide: true,
			dismiss: true,
			share: true,
		});

		const asked = await reply(id, { outcome: "follow_up", question: "Why was this blocked?" });
		expect(asked.status).toBe(422);
		expect(await asked.json()).toMatchObject({
			code: "reply.invalid",
			message: "No agent hears replies on this update.",
		});

		// Unread still, on the person's move: the same block rejoins it.
		expect(sentId(await callTool("permission_denied", denied))).toBe(id);
		expect((await asksIn(project)).map((ask) => [ask.id, ask.status])).toEqual([
			[id, "awaiting_human"],
		]);

		// Dismissed, it is behind them: the same block is news.
		expect((await reply(id, { outcome: "dismissed" })).status).toBe(200);
		expect(sentId(await callTool("permission_denied", denied))).not.toBe(id);
	});

	it("tells each block of one agent's session that differs from another in its tool, its input, its reason or its cwd alone in an update of its own, and folds each one's repeat into its own", async () => {
		const project = crypto.randomUUID();
		const denied = blocked(project, "Bash", { command: `git push --force origin ${project}` });

		const differing = [
			{ ...denied, tool: "PowerShell" },
			{ ...denied, input: JSON.stringify({ command: `rm -rf ${project}` }) },
			{ ...denied, reason: "[Data Exfiltration]" },
			// Another directory, whose last part names the same project.
			{ ...denied, cwd: `/Users/ada/projects/acme/${project}` },
		];

		const ids: Array<string> = [];

		for (const block of [denied, ...differing]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			ids.push(sentId(await callTool("permission_denied", block)));
		}

		expect(new Set(ids).size).toBe(5);

		for (const [index, block] of [denied, ...differing].entries()) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(sentId(await callTool("permission_denied", block)), String(index)).toBe(ids[index]);
		}

		expect((await asksIn(project)).map((ask) => ask.id).toSorted()).toEqual(ids.toSorted());
	});

	it("shows a block that just fits an ask whole, and cuts one just too large, or of megabytes, to the most an ask holds, never inside a character, saying so after each part it cut, its title and its reason whole, on either surface", async () => {
		const project = crypto.randomUUID();
		const path = `/Users/ada/projects/acme/.worktrees/${project}/big.txt`;
		const reason = ["Reason:", `\`\`\`\n${CLASSIFIED}\n\`\`\``];
		const noted = "(cut at 256 KiB)";

		/** What a Write of `content` to big.txt shows, `cut` or whole. */
		const shown = (content: string, cut: boolean) => ({
			title: "Auto mode blocked: Write",
			body: [
				"File:",
				"```\nbig.txt\n```",
				"Content:",
				`\`\`\`\n${content}\n\`\`\``,
				...(cut ? [noted] : []),
				...reason,
			].join("\n\n"),
		});

		// Each "x" of a Write's content is a byte of its update: room for this many, whole, and cut.
		const room = MAX_ASK_BYTES - bytes(shown("", false));
		const cutRoom = MAX_ASK_BYTES - bytes(shown("", true));

		const blocks = {
			fits: blocked(project, "Write", { file_path: path, content: "x".repeat(room) }),
			over: blocked(project, "Write", { file_path: path, content: "x".repeat(room + 1) }),
			// Under the 4 MiB MCP takes.
			megabytes: blocked(project, "Write", { file_path: path, content: "x".repeat(3 * 1024 ** 2) }),
			// Four bytes a character, two UTF-16 units: cut alike, one of the two would end inside one.
			wide: blocked(project, "Edit", {
				file_path: path,
				old_string: "😀".repeat(room),
				new_string: `a${"😀".repeat(room)}`,
			}),
		};

		const sent = new Map<string, string>();

		for (const [name, block] of Object.entries(blocks)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await callTool("permission_denied", block);
			expect(answer.result?.["isError"], name).toBeUndefined();
			sent.set(name, sentId(answer));
		}

		// Over HTTP the same: a block just too large is cut, not refused; and so is one past the 8 MB a
		// store's row may hold, which MCP's 4 MiB never lets through.
		const routes = {
			routed: `${"x".repeat(room)}y`,
			routedPastARow: "x".repeat(9 * 1024 ** 2),
		};

		for (const [name, content] of Object.entries(routes)) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const routed = await api(
				"/agent/denials",
				json(blocked(project, "Write", { file_path: path, content }), "PUT"),
			);

			expect(routed.status, name).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- each answer is read once its call has answered
			sent.set(name, /\(([^()]+)\)\.$/.exec(await routed.text())?.[1] ?? "");
		}

		const asks = await asksIn(project);
		expect(asks).toHaveLength(6);
		// Each keeps the call it tells of, cut as its update is, so no one asks back on it.
		expect(asks.map((ask) => ask.permissions.askBack)).toEqual(Array.from(asks, () => false));

		const promptOf = (name: string) => {
			const ask = asks.find((each) => each.id === sent.get(name));

			return ask?.kind === "update" ? ask.prompt : undefined;
		};

		expect(promptOf("fits")).toEqual(shown("x".repeat(room), false));
		expect(bytes(promptOf("fits"))).toBe(MAX_ASK_BYTES);

		// The most that fits, to the byte.
		for (const name of ["over", "megabytes", "routed", "routedPastARow"]) {
			expect(promptOf(name), name).toEqual(shown("x".repeat(cutRoom), true));
		}

		// Each of the Edit's parts cut to as much of it as fits beside the other, in whole characters.
		const wide = promptOf("wide");
		expect(wide?.body?.isWellFormed()).toBe(true);

		const [, before = "", after = ""] =
			/Replace:\n\n```\n(.*?)\n```\n\n.*?\n\nWith:\n\n```\n(.*?)\n```\n\n/su.exec(
				wide?.body ?? "",
			) ?? [];

		expect(before).toMatch(/^(?:😀)+$/u);
		expect(after).toMatch(/^a(?:😀)+$/u);
		expect(wide).toEqual({
			title: "Auto mode blocked: Edit",
			body: [
				"File:",
				"```\nbig.txt\n```",
				"Replace:",
				`\`\`\`\n${before}\n\`\`\``,
				noted,
				"With:",
				`\`\`\`\n${after}\n\`\`\``,
				noted,
				...reason,
			].join("\n\n"),
		});
		// One more UTF-16 unit of each would not fit: a character is at most four bytes.
		expect(bytes(wide)).toBeGreaterThan(MAX_ASK_BYTES - 8);
		expect(bytes(wide)).toBeLessThanOrEqual(MAX_ASK_BYTES);
	});

	it("refuses a call missing a field, naming a project, or a reason too large to show, on either surface, and opens nothing", async () => {
		const project = crypto.randomUUID();
		const denied = blocked(project, "Bash", { command: `rm -rf ${project}` });

		for (const field of ["tool", "input", "reason", "session", "cwd"] as const) {
			const { [field]: _left, ...missing } = denied;
			// oxlint-disable-next-line no-await-in-loop -- each field's refusal is read in turn, so a failure names the field it came from
			const answer = await callTool("permission_denied", missing);
			expect(withoutMeta(answer.result), field).toEqual(NOTHING);

			// oxlint-disable-next-line no-await-in-loop -- each field's refusal is read in turn, so a failure names the field it came from
			const routed = await api("/agent/denials", json(missing, "PUT"));
			expect(routed.status, field).toBe(400);
			// oxlint-disable-next-line no-await-in-loop -- each refusal is read once its call has answered
			expect(await routed.json(), field).toMatchObject({ code: "request.invalid" });
		}

		const named = await callTool("permission_denied", { ...denied, project });
		expect(withoutMeta(named.result)).toEqual(NOTHING);

		// The reason is kept whole, so one larger than any ask can show, which Claude Code never
		// passes, opens nothing: the hook is answered nothing, and the route in an update's words.
		const huge = { ...denied, reason: "x".repeat(300 * 1024) };
		const large = await callTool("permission_denied", huge);
		expect(withoutMeta(large.result)).toEqual(NOTHING);
		const routed = await api("/agent/denials", json(huge, "PUT"));
		expect(routed.status).toBe(422);
		expect(await routed.json()).toMatchObject({ code: "content.invalid" });
		expect(await asksIn(project)).toEqual([]);
	});
});

describe("the task tools", () => {
	it("are the tools that bring the person's reply, send_update and read_ask among them, and never a hook's", () => {
		expect([...TASK_OPERATIONS].toSorted()).toEqual([...TASK_TOOLS].toSorted());
		expect(TASK_OPERATIONS).toContain("send_update");
		expect(TASK_OPERATIONS).toContain("read_ask");
		expect(TASK_OPERATIONS).not.toContain("review_plan");
		expect(TASK_OPERATIONS).not.toContain("ask_permission");
		expect(TASK_OPERATIONS).not.toContain("terminal_answered");
		expect(TASK_OPERATIONS).not.toContain("permission_denied");
		expect(TASK_OPERATIONS).not.toContain("session_project");
	});

	it("publish no output schema: every tool answers in text, a tool that waits for the person among them, but submit_feedback, whose receipt is JSON, and which is no task", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		await client.close();
		expect(tools).toHaveLength(16);
		const tasked = tools.filter((tool) => TASK_TOOLS.has(tool.name));
		expect(tasked).toHaveLength(TASK_TOOLS.size);
		expect(TASK_TOOLS.has("submit_feedback")).toBe(false);

		for (const tool of tools) {
			expect(tool.outputSchema === undefined, tool.name).toBe(tool.name !== "submit_feedback");
		}
	});

	it("are advertised with the Tasks extension", async () => {
		const discovered = await rpc("server/discover", {}, { declare: false });
		expect(discovered.result).toMatchObject({ capabilities: { extensions: { [TASKS]: {} } } });
	});
});
