import type { Client } from "@modelcontextprotocol/client";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { Predicate } from "effect";
import { budgetsFor } from "../../src/edge/index.ts";
import type { Meter } from "../../src/edge/index.ts";
import { CallerGone } from "../../src/edge/wait.ts";
import type { CoreCalls, Wait } from "../../src/rpc/index.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	BASE,
	callTool,
	connect,
	core,
	deploy,
	opened,
	ORIGIN,
	OWNER,
	reply,
	textOf,
	TOKENS,
} from "./helpers.ts";
import type { Edge } from "./helpers.ts";
import { ok } from "../core/answered.ts";
import type { Json, JsonObject } from "../json.ts";
import { settled } from "../settled.ts";

/**
 * An edge learns that its client has left from its request's `signal`, and on MCP also from the
 * SDK ending the call, as it does when the response stream is cancelled. A callback the core makes
 * into a request whose client has gone may still answer, so its answering proves nothing. These
 * tests call the edge's `fetch` in this isolate, so the runtime cancels nothing and the core's
 * callbacks into the edge keep answering: the departure the test makes alone decides.
 */

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/**
 * Waits until `ready` holds, checking every 50 ms, for up to ten seconds: an event the test is owed,
 * never a race it hopes to win. Every lap in these tests that could pass by chance is longer.
 */
const until = async (ready: () => boolean | Promise<boolean>, what: string) => {
	for (let tried = 0; tried < 200; tried++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		if (await ready()) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(50);
	}

	throw new Error(`Never ${what}.`);
};

/** How often a wait on `shortLaps` tells its caller it is alive. */
const LAP_MS = 200;

/** A deployment whose waits lap every `LAP_MS`, for tests where laps pass with the caller gone. */
const shortLaps = (waitMs = 10_000) =>
	deploy({ budgets: () => budgetsFor("free", { waitMs, keepAliveMs: LAP_MS }) });

/**
 * Budgets whose waits lap only every half minute, so no lap passes in a test by chance: once a
 * wait's first lap has been told, only what the test does can bring its caller up again.
 */
const LONG_LAPS = budgetsFor("free", { waitMs: 60_000, keepAliveMs: 30_000 });

/**
 * A deployment, on `budgets`, whose meter keeps each wait the edge hands the core for a question,
 * and writes down each lap the core tells the caller, passing it on to the edge's own wait.
 */
const watching = (budgets = TEST_BUDGETS) => {
	const waits: Array<Wait> = [];
	const laps: Array<number> = [];

	const meter: Meter = (wrapped) =>
		new Proxy(wrapped, {
			get: (target, name) => {
				if (name === "askQuestion") {
					return ((caller, input, client, wait, mode) => {
						if (wait === undefined) {
							return target.askQuestion(caller, input, client, wait, mode);
						}

						waits.push(wait);

						const told: Wait = {
							...wait,
							progress: async (step) => {
								laps.push(step);
								await wait.progress(step);
							},
						};

						return target.askQuestion(caller, input, client, told, mode);
					}) satisfies CoreCalls["askQuestion"];
				}

				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, name);

				return value;
			},
		});

	return { edge: deploy({ meter: () => meter, budgets: () => budgets }), waits, laps };
};

/**
 * What the person wrote, as `ask_question` tells the agent of an answer in their own words with
 * nothing chosen, read from what it was told: `null` for no reply yet. MCP tells it this text, and
 * HTTP the same text as the reply's `message`.
 */
const wroteIn = (told: string): string | null => {
	if (told.startsWith("No reply yet: question ")) {
		return null;
	}

	const wrote =
		/^Answered: question "[^\n]*" \([a-z2-7]{8}\)\.\nQuestion 1\. They wrote: "(.*)"$/s.exec(told);

	if (wrote === null) {
		throw new Error(`The agent was told no answer in their words: ${told}`);
	}

	return wrote[1] ?? "";
};

/**
 * How an agent asks a question through one surface, given the signal its request carries: what the
 * person wrote, as `wroteIn` reads it, or nothing when the call answered nothing.
 */
type Surface = (
	edge: Edge,
	question: string,
	signal?: AbortSignal,
) => Promise<string | null | undefined>;

/** Sends `request` to `edge`, and answers with the reply its body carries, once it has all come. */
const send = async (
	edge: Edge,
	request: Request,
	read: (text: string) => string | null | undefined,
) => {
	const ctx = createExecutionContext();
	const response = await edge.fetch(request, env, ctx);
	const text = await response.text();
	await waitOnExecutionContext(ctx);

	return read(text);
};

/**
 * What the person wrote, as an MCP tool call's streamed answer to the request `id` tells it: `null`
 * for no reply yet.
 */
const mcpReply = (text: string, id = 1): string | null | undefined => {
	const answer = text
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => {
			const message: { id?: number; result?: { content?: Array<{ text?: string }> } } = JSON.parse(
				line.slice(5).trim(),
			);

			return message;
		})
		.find((message) => message.id === id);

	const content = answer?.result?.content;
	const said = content?.[0]?.text;

	return said === undefined ? undefined : wroteIn(said);
};

type Era = "legacy" | "modern";

/** An MCP `tools/call` for `ask_question`, in either protocol era, with no progress token. */
const mcpRequest = (era: Era, question: string, signal?: AbortSignal) => {
	const modern = era === "modern";

	const plain = {
		Authorization: `Bearer ${TOKENS.owner.agents}`,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};

	const headers: Record<string, string> = modern
		? {
				...plain,
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/call",
				"Mcp-Name": "ask_question",
			}
		: plain;

	const call = {
		name: "ask_question",
		arguments: { questions: [{ question }], project: "edge-test" },
	};

	const params = modern
		? {
				...call,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "departure-test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			}
		: call;

	const init = {
		method: "POST",
		headers,
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
	};

	return new Request(`${ORIGIN}/mcp`, signal === undefined ? init : { ...init, signal });
};

/** `ask_question` as an MCP tool call, in either protocol era. */
const overMcp =
	(era: Era): Surface =>
	(edge, question, signal) =>
		send(edge, mcpRequest(era, question, signal), mcpReply);

/** What `PUT /api/v1/agent/questions` sends, cancelled when `signal` aborts. */
const httpInit = (question: string, signal: AbortSignal | undefined) => {
	const init = {
		method: "PUT",
		headers: {
			Authorization: `Bearer ${TOKENS.owner.agents}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ questions: [{ question }], project: "edge-test" }),
	};

	return signal === undefined ? init : { ...init, signal };
};

/** `PUT /api/v1/agent/questions`. */
const overHttp: Surface = (edge, question, signal) =>
	send(edge, new Request(`${BASE}/agent/questions`, httpInit(question, signal)), (text) => {
		const answered: { message: string } = JSON.parse(text);

		return wroteIn(answered.message);
	});

/**
 * The core's notes that a caller left the wait on `askId`, among the lines a spy on `console.info`
 * caught: the core runs in this Worker, and logs a departure as a fact. Each is read from the line's
 * ids alone, as `lap <n>, <waiting or handing over>, <what said the caller had gone>`.
 */
const departuresIn = (logged: MockInstance<typeof console.info>, askId: string): Array<string> =>
	logged.mock.calls
		.flatMap(([line]) => (Predicate.isObject(line) ? [line] : []))
		.filter((line) => line["event"] === "core.caller_left" && line["loopback.ask.id"] === askId)
		.map(
			(line) =>
				`lap ${String(line["loopback.lap"])}, ${line["loopback.handing_over"] === true ? "handing over" : "waiting"}, ${String(line["loopback.departure"])}`,
		);

/**
 * The warnings about the ask `askId`, among the lines a spy on `console.warn` caught, each by its
 * `event`: the core runs in this Worker, and names the ask on every line about it.
 */
const warningsAbout = (logged: MockInstance<typeof console.warn>, askId: string): Array<string> =>
	logged.mock.calls
		.flatMap(([line]) => (Predicate.isObject(line) ? [line] : []))
		.filter((line) => line["loopback.ask.id"] === askId)
		.map((line) => String(line["event"]));

/**
 * How long a retry's deployment waits at most. A retry takes the reply on its wait's first look,
 * which a loaded machine has taken over a second to reach; a retry that opened a second ask instead
 * waits this out and says so, inside its test's timeout (`RETRY_TEST_MS`).
 */
const RETRY_WAIT_MS = 5000;

/** A test whose agent retries: room for a retry that wrongly waits out `RETRY_WAIT_MS`. */
const RETRY_TEST_MS = 20_000;

/** The retry of `question` hears `said`, and the space holds the one ask `askId` for it. */
const retryHears = async (ask: Surface, question: string, askId: string, said: string) => {
	const again = await ask(
		deploy({ budgets: () => budgetsFor("free", { waitMs: RETRY_WAIT_MS, keepAliveMs: 1000 }) }),
		question,
	);

	expect(again).toBe(said);
	const snapshot = ok(await core().Snapshots_read(OWNER, {}));

	const asked = [...snapshot.body.open, ...snapshot.body.recent].filter(
		(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
	);

	expect(asked.map((each) => each.id)).toEqual([askId]);
};

describe.each<[string, Surface]>([
	["over HTTP", overHttp],
	["over MCP, 2025 era", overMcp("legacy")],
	["over MCP, 2026-07-28", overMcp("modern")],
])("an agent that leaves mid-wait, %s", (_surface, ask) => {
	it(
		"is seen gone by its wait as soon as its request's signal aborts, and a reply that lands once the wait ended is kept for its retry",
		async () => {
			const { edge, waits } = watching();
			const question = `Still there? ${crypto.randomUUID()}`;
			const leaving = new AbortController();
			const logged = vi.spyOn(console, "info");
			const first = ask(edge, question, leaving.signal);

			const open = await opened(
				(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
			);

			const [wait] = waits;

			if (wait === undefined) {
				throw new Error("The edge handed the core no wait.");
			}

			await expect(wait.progress(100)).resolves.toBeUndefined();
			leaving.abort();
			await expect(wait.progress(101)).rejects.toBeInstanceOf(CallerGone);
			// The core's next lap finds the caller gone too, and the wait ends. Over MCP the SDK has already
			// closed the call's stream, so the call answering says nothing of the wait: the core's note does.
			expect((await first) ?? null).toBeNull();
			await until(() => departuresIn(logged, open.id).length === 1, "noted the caller left");
			// The person replies with no one waiting, however many laps later: it waits for the retry.
			await reply(open.id, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Once you had gone." }],
			});
			await retryHears(ask, question, open.id, "Once you had gone.");
			const left = departuresIn(logged, open.id);
			logged.mockRestore();
			expect(left).toEqual([expect.stringMatching(/^lap \d+, waiting, signal$/)]);
		},
		RETRY_TEST_MS,
	);

	it(
		"leaves a reply that lands after it left for its retry, which rejoins the one ask and gets it",
		async () => {
			const { edge, laps } = watching(LONG_LAPS);
			const question = `Gone, then answered? ${crypto.randomUUID()}`;
			const leaving = new AbortController();
			const logged = vi.spyOn(console, "info");
			const first = ask(edge, question, leaving.signal);

			const open = await opened(
				(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
			);

			// The wait has told its first lap, and its next is half a minute off.
			await until(() => laps.length === 1, "told the caller the first lap");
			// The client leaves. Nothing breaks the core's callbacks into this request: only the signal says.
			leaving.abort();
			// So it is the core's check as it hands the reply over that finds the caller gone.
			await reply(open.id, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "After you left." }],
			});
			// The first call never gets the reply: over HTTP it answers none yet, and over MCP the SDK has
			// closed the stream of a request whose signal aborted, so it answers nothing.
			expect((await first) ?? null).toBeNull();
			await retryHears(ask, question, open.id, "After you left.");
			// The core notes it, naming the request's signal as what said the caller had gone. The first
			// call notes it as it hands the reply over, and the retry can hear the reply first.
			await until(() => departuresIn(logged, open.id).length > 0, "noted the caller left");
			const left = departuresIn(logged, open.id);
			logged.mockRestore();
			expect(left).toEqual(["lap 1, handing over, signal"]);
		},
		RETRY_TEST_MS,
	);
});

describe.each<Era>(["legacy", "modern"])("an agent over MCP (%s era)", (era) => {
	it(
		"whose response stream is cancelled while its request's signal stays quiet leaves the reply for its retry",
		async () => {
			// A runtime stops streaming to a client that has gone by cancelling the response's body, which
			// leaves the request's signal alone: the SDK ends the call, and the edge hears it.
			const { edge, laps } = watching(LONG_LAPS);
			const question = `Stream gone, then answered? ${crypto.randomUUID()}`;
			const logged = vi.spyOn(console, "info");
			const ctx = createExecutionContext();
			const request = mcpRequest(era, question);
			const response = await edge.fetch(request, env, ctx);
			const body = response.body;

			if (body === null) {
				throw new Error("The call answered with no stream.");
			}

			const reader = body.getReader();
			const reading = reader.read();

			const open = await opened(
				(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
			);

			// The wait has told its first lap, and its next is half a minute off.
			await until(() => laps.length === 1, "told the caller the first lap");
			await reader.cancel();
			await reading;
			expect(request.signal.aborted).toBe(false);
			await reply(open.id, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "After the stream went." }],
			});
			await waitOnExecutionContext(ctx);
			await retryHears(overMcp(era), question, open.id, "After the stream went.");
			// The core notes it, naming the SDK's end of the call as what said the caller had gone. The
			// first call notes it as it hands the reply over, and the retry can hear the reply first.
			await until(() => departuresIn(logged, open.id).length > 0, "noted the caller left");
			const left = departuresIn(logged, open.id);
			logged.mockRestore();
			expect(left).toEqual(["lap 1, handing over, sdk"]);
		},
		RETRY_TEST_MS,
	);
});

/**
 * A 2026-07-28 client gone this early opens no ask: the SDK's transport for its request refuses a
 * request already aborted before it runs the tool.
 */
describe.each<[string, Surface]>([
	["over HTTP", overHttp],
	["over MCP, 2025 era", overMcp("legacy")],
])("an agent gone before its ask is named, %s", (_surface, ask) => {
	it(
		"still gets the reply left for its retry: its wait's first lap finds it gone, a fact noted once, and nothing warns",
		async () => {
			// It leaves as the edge lets it in, before the core has opened its ask, let alone named it.
			// The SDK's 2025-era server listens for its request's abort only once it has built the server
			// and connected it, so there the signal the SDK gives the call never aborts: the request's
			// signal is what tells.
			const leaving = new AbortController();

			const edge = deploy({
				admit: () => async () => {
					leaving.abort();

					return undefined;
				},
			});

			const question = `Gone before it was named? ${crypto.randomUUID()}`;
			const noted = vi.spyOn(console, "info");
			const warned = vi.spyOn(console, "warn");
			const first = ask(edge, question, leaving.signal);

			const open = await opened(
				(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
			);

			expect((await first) ?? null).toBeNull();
			await until(() => departuresIn(noted, open.id).length === 1, "noted the caller left");
			await reply(open.id, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "After you left." }],
			});
			await retryHears(ask, question, open.id, "After you left.");
			const left = departuresIn(noted, open.id);
			const warnings = warningsAbout(warned, open.id);
			noted.mockRestore();
			warned.mockRestore();
			// The first lap found it gone, from the request's signal, and the core noted it once, as a
			// departure: a caller that left is a fact, never a failure to warn of.
			expect(left).toEqual(["lap 0, waiting, signal"]);
			expect(warnings).toEqual([]);
		},
		RETRY_TEST_MS,
	);
});

/**
 * An MCP client of the 2025 era, which is what agents speak by default, connected to `edge`. It
 * cancels a call by sending `notifications/cancelled` on a request of its own, and goes on reading
 * the cancelled call's stream: it never disconnects, so the call's request never hears it go.
 */
const agentOf2025 = (edge: Edge) => connect({ mode: "legacy", edge, name: "departure-test" });

/** `ask_question` from an MCP client, asking for progress, and cancelled when `signal` aborts. */
const askFrom = (client: Client, question: string, signal?: AbortSignal) =>
	client.callTool(
		{ name: "ask_question", arguments: { questions: [{ question }], project: "edge-test" } },
		signal === undefined
			? { onprogress: () => {}, resetTimeoutOnProgress: true, timeout: 30_000 }
			: { onprogress: () => {}, resetTimeoutOnProgress: true, timeout: 30_000, signal },
	);

/** Whether the inbox shows an agent waiting on the ask. */
const someoneWaiting = async (askId: string) => {
	const read = await core().Asks_read(OWNER, { id: askId, owner: "owner" });

	if (read.status !== 200) {
		throw new Error(`No ask ${askId}.`);
	}

	return read.body.waiting;
};

/** Every ask the owner's space holds for `question`, open or closed, by id. */
const asksFor = async (question: string) => {
	const snapshot = ok(await core().Snapshots_read(OWNER, {}));

	return [...snapshot.body.open, ...snapshot.body.recent].flatMap((each) =>
		each.kind === "question" && each.prompt.questions[0]?.question === question ? [each.id] : [],
	);
};

/**
 * The agent's retry of `question`, on a 2025-era client of its own, hears `said`, and the space holds
 * the one ask `askId` for it. The retry's deployment waits `RETRY_WAIT_MS` at most, so a retry that
 * opened a second ask says so.
 */
const retryOverMcpHears = async (question: string, askId: string, said: string) => {
	const retrying = await agentOf2025(
		deploy({ budgets: () => budgetsFor("free", { waitMs: RETRY_WAIT_MS, keepAliveMs: 1000 }) }),
	);

	const again = await askFrom(retrying, question);
	await retrying.close();
	expect(wroteIn(textOf(again))).toBe(said);
	expect(await asksFor(question)).toEqual([askId]);
};

/** What an edge was asked over MCP: each request's JSON-RPC body, and the session it named. */
interface Heard {
	readonly body: JsonObject;
	readonly session: string | null;
}

/**
 * `edge`, writing down every MCP POST it is sent, and the session each answer gives. `cancels`
 * counts the client's cancels the edge has answered: the edge answers one once it has passed it on.
 */
const listening = (edge: Edge) => {
	const heard: Array<Heard> = [];
	const given: Array<string | null> = [];
	let cancels = 0;

	const wrapped: Edge = {
		...edge,
		fetch: async (request, environment, ctx) => {
			const body = request.method === "POST" ? await request.clone().json<JsonObject>() : undefined;

			if (body !== undefined) {
				heard.push({ body, session: request.headers.get("Mcp-Session-Id") });
			}

			const response = await edge.fetch(request, environment, ctx);
			given.push(response.headers.get("Mcp-Session-Id"));

			if (body?.["method"] === "notifications/cancelled") {
				cancels += 1;
			}

			return response;
		},
	};

	return { edge: wrapped, heard, given, cancels: () => cancels };
};

/** An agent of the 2025 era on `edge`, and what the edge heard from it. */
const agentOn = async (edge: Edge) => {
	const heard = listening(edge);

	return { ...heard, agent: await agentOf2025(heard.edge) };
};

/** A 2025-era MCP request, sent straight to `edge`, as `token`, naming `session` when given. */
const post2025 = (
	edge: Edge,
	body: JsonObject,
	options: { readonly session?: string; readonly token?: string } = {},
) => {
	const ctx = createExecutionContext();

	const plain = {
		Authorization: `Bearer ${options.token ?? TOKENS.owner.agents}`,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};

	const request = new Request(`${ORIGIN}/mcp`, {
		method: "POST",
		headers:
			options.session === undefined ? plain : { ...plain, "Mcp-Session-Id": options.session },
		body: JSON.stringify({ jsonrpc: "2.0", ...body }),
	});

	return edge.fetch(request, env, ctx);
};

/**
 * A 2025-era client's cancellation of its request `requestId`, as it sends it: sent as JSON, so with
 * no `requestId` when there is none.
 */
const cancelling = (requestId: Json | undefined) => ({
	method: "notifications/cancelled",
	params:
		requestId === undefined
			? { reason: "AbortError: This operation was aborted" }
			: { requestId, reason: "AbortError: This operation was aborted" },
});

/** A deployment that holds each task's check `holdMs`, lapping every `LAP_MS`, keeping each check's wait. */
const holdingChecks = (holdMs: number) => {
	const checks: Array<Wait> = [];

	const meter: Meter = (wrapped) =>
		new Proxy(wrapped, {
			get: (target, name) => {
				if (name === "followTask") {
					return ((caller, taskId, pollMs, wait) => {
						if (wait !== undefined) {
							checks.push(wait);
						}

						return target.followTask(caller, taskId, pollMs, wait);
					}) satisfies CoreCalls["followTask"];
				}

				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, name);

				return value;
			},
		});

	const budgets = budgetsFor("free", { waitMs: 60_000, keepAliveMs: LAP_MS, holdMs });

	return { edge: deploy({ meter: () => meter, budgets: () => budgets }), checks };
};

/** An MCP request from a client that declares Tasks, cancelled when `signal` aborts. */
const tasksRequest = (method: string, params: JsonObject, name: string, signal: AbortSignal) => {
	const init = {
		method: "POST",
		headers: {
			Authorization: `Bearer ${TOKENS.owner.agents}`,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": method,
			"Mcp-Name": name,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "departure-test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {
						extensions: { "io.modelcontextprotocol/tasks": {} },
					},
				},
			},
		}),
	};

	return new Request(`${ORIGIN}/mcp`, { ...init, signal });
};

describe("an agent whose held check of a task it leaves", () => {
	it("is seen gone as soon as its request's signal aborts: the check lets go, and the inbox shows no one waiting", async () => {
		const { edge, checks } = holdingChecks(10_000);
		const question = `Still checking? ${crypto.randomUUID()}`;

		const created = await callTool(
			"ask_question",
			{ questions: [{ question }], project: "edge-test" },
			{ edge },
		);

		const taskId = created.result?.["taskId"];

		if (!Predicate.isString(taskId)) {
			throw new Error(`No task was made: ${JSON.stringify(created)}`);
		}

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		const leaving = new AbortController();
		const started = Date.now();

		const held = send(
			edge,
			tasksRequest("tasks/get", { taskId }, taskId, leaving.signal),
			(text) => text,
		);

		await until(() => checks.length === 1, "handed the core the check's wait");
		const [check] = checks;
		await expect(check?.progress(0)).resolves.toBeUndefined();

		const waiting = async () => {
			const read = await core().Asks_read(OWNER, { id: open.id, owner: OWNER.actor.id });

			return read.status === 200 && read.body.waiting;
		};

		expect(await waiting()).toBe(true);
		leaving.abort();
		await expect(check?.progress(1)).rejects.toBeInstanceOf(CallerGone);
		await settled(held);
		expect(Date.now() - started).toBeLessThan(5000);
		await until(async () => !(await waiting()), "showed no one waiting");
	});

	it("is seen gone when its response stream is cancelled while its request's signal stays quiet", async () => {
		const { edge, checks } = holdingChecks(10_000);
		const question = `Still reading? ${crypto.randomUUID()}`;

		const created = await callTool(
			"ask_question",
			{ questions: [{ question }], project: "edge-test" },
			{ edge },
		);

		const taskId = created.result?.["taskId"];

		if (!Predicate.isString(taskId)) {
			throw new Error(`No task was made: ${JSON.stringify(created)}`);
		}

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		// A signal nothing aborts: only the stream's cancel says the client went.
		const staying = new AbortController();
		const ctx = createExecutionContext();

		const response = await edge.fetch(
			tasksRequest("tasks/get", { taskId }, taskId, staying.signal),
			env,
			ctx,
		);

		const reader = response.body?.getReader();
		await until(() => checks.length === 1, "handed the core the check's wait");
		const [check] = checks;
		await expect(check?.progress(0)).resolves.toBeUndefined();
		await reader?.cancel();
		await expect(check?.progress(1)).rejects.toBeInstanceOf(CallerGone);
		expect(staying.signal.aborted).toBe(false);

		await until(async () => {
			const read = await core().Asks_read(OWNER, { id: open.id, owner: OWNER.actor.id });

			return read.status === 200 && !read.body.waiting;
		}, "showed no one waiting");

		await waitOnExecutionContext(ctx);
	});
});

describe("an agent over MCP's 2025 era, which cancels a call on a request of its own and stays connected", () => {
	it("is given a session as it connects, and names it on every request after; a 2026-07-28 client is given none", async () => {
		const legacy = listening(deploy({}));
		const agent = await agentOf2025(legacy.edge);
		await agent.listTools();
		await agent.close();
		const [session] = legacy.given;
		expect(legacy.heard[0]?.body["method"]).toBe("initialize");
		expect(session).toMatch(/^[0-9a-f-]{36}$/);
		// Every request after the handshake names it.
		expect(legacy.heard.slice(1).map((each) => each.session)).toEqual(
			legacy.heard.slice(1).map(() => session),
		);
		expect(legacy.heard.length).toBeGreaterThan(1);

		const modern = listening(deploy({}));
		const current = await connect({ mode: "auto", edge: modern.edge, name: "departure-test" });
		await current.listTools();
		await current.close();
		expect(modern.given.filter((given) => given !== null)).toEqual([]);
	}, 20_000);

	it("is seen gone at once: its wait stops, the inbox shows no one waiting, and a reply that lands then is kept for its retry", async () => {
		const question = `Cancelled, then answered? ${crypto.randomUUID()}`;
		// Laps half a minute apart, and a minute's budget: only the cancel can end the wait in this test.
		const { agent, cancels } = await agentOn(deploy({ budgets: () => LONG_LAPS }));
		const leaving = new AbortController();
		const logged = vi.spyOn(console, "info");
		const first = settled(askFrom(agent, question, leaving.signal));

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		expect(await someoneWaiting(open.id)).toBe(true);
		leaving.abort();
		expect(String(await first)).toMatch(/aborted/i);
		await until(() => cancels() === 1, "passed the cancel on");
		await until(async () => !(await someoneWaiting(open.id)), "showed no one waiting");
		await reply(open.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "With no one waiting." }],
		});
		await agent.close();
		await retryOverMcpHears(question, open.id, "With no one waiting.");
		// The core notes it, naming the cancel as what said the caller had gone.
		const left = departuresIn(logged, open.id);
		logged.mockRestore();
		expect(left).toEqual([expect.stringMatching(/^lap \d+, waiting, cancelled$/)]);
	}, 20_000);

	it.each([
		["at once", 0],
		["laps later", LAP_MS * 3],
	])(
		"gets a reply the person gave %s after it cancelled on its retry, on the one ask",
		async (_when, afterMs) => {
			const question = `Cancelled, answered ${String(afterMs)} ms later? ${crypto.randomUUID()}`;
			const { agent, cancels } = await agentOn(shortLaps());
			const leaving = new AbortController();
			const logged = vi.spyOn(console, "info");
			const first = settled(askFrom(agent, question, leaving.signal));

			const open = await opened(
				(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
			);

			leaving.abort();
			expect(String(await first)).toMatch(/aborted/i);
			await until(() => cancels() === 1, "passed the cancel on");
			// Laps of the wait would pass meanwhile, were it still waiting: the reply's timing races nothing.
			await pause(afterMs);
			await reply(open.id, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "After you cancelled." }],
			});
			// The client is still connected, and would read the cancelled call's stream until its wait ended.
			await until(() => departuresIn(logged, open.id).length === 1, "noted the caller left");
			logged.mockRestore();
			await agent.close();
			await retryOverMcpHears(question, open.id, "After you cancelled.");
		},
		20_000,
	);

	it("gets the reply on a retry from the same client, in the session it cancelled in, as an interrupted agent retries", async () => {
		const question = `Cancelled, then asked again? ${crypto.randomUUID()}`;
		const { agent, cancels, heard } = await agentOn(shortLaps(5000));
		const leaving = new AbortController();
		const logged = vi.spyOn(console, "info");
		const first = settled(askFrom(agent, question, leaving.signal));

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		leaving.abort();
		expect(String(await first)).toMatch(/aborted/i);
		await until(() => cancels() === 1, "passed the cancel on");
		// The cancelled call's wait has ended, so the retry is the only call that could take the reply.
		await until(() => departuresIn(logged, open.id).length === 1, "noted the caller left");
		logged.mockRestore();
		await reply(open.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Once you asked again." }],
		});
		const again = await askFrom(agent, question);
		await agent.close();
		expect(wroteIn(textOf(again))).toBe("Once you asked again.");
		expect(await asksFor(question)).toEqual([open.id]);
		// Both calls came in the one session, as two requests of it.
		const calls = heard.filter((each) => each.body["method"] === "tools/call");
		expect(calls).toHaveLength(2);
		expect(new Set(calls.map((each) => each.session)).size).toBe(1);
		expect(calls[0]?.session).toMatch(/^[0-9a-f-]{36}$/);
		expect(calls[0]?.body["id"]).not.toBe(calls[1]?.body["id"]);
	}, 20_000);

	it("keeps its reply, though its deployment came to refuse it everything after its call began, for a retry once it is let in again", async () => {
		let refusing = false;

		const { agent, cancels } = await agentOn(
			deploy({
				admit: () => async () =>
					refusing
						? { status: 402, code: "plan.subscribe", message: "Subscribe to carry on." }
						: undefined,
			}),
		);

		const question = `Turned away mid-call? ${crypto.randomUUID()}`;
		const leaving = new AbortController();
		const logged = vi.spyOn(console, "info");
		const first = settled(askFrom(agent, question, leaving.signal));

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		refusing = true;
		leaving.abort();
		expect(String(await first)).toMatch(/aborted/i);
		await until(() => cancels() === 1, "passed the cancel on");
		await until(() => departuresIn(logged, open.id).length === 1, "noted the caller left");
		logged.mockRestore();
		await reply(open.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Once you subscribed." }],
		});
		await agent.close();
		await retryOverMcpHears(question, open.id, "Once you subscribed.");
	}, 20_000);

	it("gets back on its retry a reply handed over just before its cancel arrived", async () => {
		const edge = shortLaps();

		const handshake = await post2025(edge, {
			id: 0,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "departure-test", version: "1.0.0" },
			},
		});

		await handshake.text();
		const session = handshake.headers.get("Mcp-Session-Id") ?? "a session the edge never gave";
		const question = `Handed over, then cancelled? ${crypto.randomUUID()}`;

		const call = await post2025(
			edge,
			{
				id: 7,
				method: "tools/call",
				params: {
					name: "ask_question",
					arguments: { questions: [{ question }], project: "edge-test" },
					_meta: { progressToken: 7 },
				},
			},
			{ session },
		);

		const streamed = call.text();

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		await reply(open.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Just before you cancelled." }],
		});
		// The reply was handed over and sent down the call's stream...
		expect(mcpReply(await streamed, 7)).toBe("Just before you cancelled.");
		// ...but the client had already cancelled the call, so it dropped what came: its cancel arrives.
		const cancelled = await post2025(edge, cancelling(7), { session });
		expect(cancelled.status).toBe(202);
		await retryOverMcpHears(question, open.id, "Just before you cancelled.");
	}, 20_000);

	it("that also closes its transport gets the reply on its retry, as before", async () => {
		const question = `Cancelled and closed? ${crypto.randomUUID()}`;
		const { agent, cancels } = await agentOn(deploy({}));
		const leaving = new AbortController();
		const logged = vi.spyOn(console, "info");
		const first = settled(askFrom(agent, question, leaving.signal));

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		leaving.abort();
		expect(String(await first)).toMatch(/aborted/i);
		// It sends its cancel, then closes. A client that closes before its cancel is sent has simply
		// left, as the agents that leave mid-wait above do.
		await until(() => cancels() === 1, "passed the cancel on");
		await agent.close();
		await until(() => departuresIn(logged, open.id).length === 1, "noted the caller left");
		logged.mockRestore();
		await reply(open.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "After you closed." }],
		});
		await retryOverMcpHears(question, open.id, "After you closed.");
	}, 20_000);

	it("is handed the reply at once, and once, while it stays: cancels of its other calls, of its calls in other sessions, and another person's, leave it waiting", async () => {
		const question = `Still here? ${crypto.randomUUID()}`;
		const edge = shortLaps();
		const heard = listening(edge);
		const agent = await agentOf2025(heard.edge);
		const first = askFrom(agent, question);

		const open = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === question,
		);

		const asked = heard.heard.find((each) => each.body["method"] === "tools/call");

		if (asked === undefined || asked.session === null) {
			throw new Error("No session named the call.");
		}

		// Its own cancel of another request, and another person's of this one in its session.
		const other = await post2025(edge, cancelling(Number(asked.body["id"]) + 100), {
			session: asked.session,
		});

		const someoneElse = await post2025(edge, cancelling(asked.body["id"]), {
			session: asked.session,
			token: TOKENS.ada.agents,
		});

		// And a cancel of a request of the same number in another of its sessions.
		const otherSession = await post2025(edge, cancelling(asked.body["id"]), {
			session: crypto.randomUUID(),
		});

		expect([other.status, someoneElse.status, otherSession.status]).toEqual([202, 202, 202]);
		// Each cancel was passed on before it was answered; none reached this call, which still waits
		// and is handed the reply at once.
		expect(await someoneWaiting(open.id)).toBe(true);
		await reply(open.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Here you are." }],
		});
		expect(wroteIn(textOf(await first))).toBe("Here you are.");

		// Handed over once: the same question again is a new ask, not that reply again.
		const again = await askFrom(
			await agentOf2025(
				deploy({ budgets: () => budgetsFor("free", { waitMs: 500, keepAliveMs: LAP_MS }) }),
			),
			question,
		);

		expect(wroteIn(textOf(again))).toBeNull();
		const asks = await asksFor(question);
		expect(asks).toHaveLength(2);
		expect(asks).toContain(open.id);
		await agent.close();
	}, 20_000);
});

/**
 * The package's source, each file's text by its path from the test, read as the core's exports test
 * reads it: the Workers runtime has no file system.
 */
const SOURCES = import.meta.glob("../../src/**/*.ts", {
	query: "?raw",
	import: "default",
	eager: true,
});

/**
 * A wait's `opened`, declared, read or called, or an event logged for one: a wait names no ask to
 * its caller, as the ask-events port counts every ask opened. Two kinds of line hold `.opened` and
 * are no such thing, and the pattern passes over them: the space's event type, quoted
 * (`"ask.opened"`), and the spread of a value named `opened` (`...opened`).
 */
const WAIT_OPENED = /(?<!["'`]ask|\.\.)\.opened|\bopened\?:/;

describe("the shared package's source", () => {
	const matches = Object.entries(SOURCES).flatMap(([path, text]) =>
		text
			.split("\n")
			.flatMap((line, index) =>
				WAIT_OPENED.test(line)
					? [`packages/server/src/${path.slice("../../src/".length)}:${index + 1}: ${line.trim()}`]
					: [],
			),
	);

	it("is read, every file of it", () => {
		expect(Object.keys(SOURCES)).toEqual(
			expect.arrayContaining([
				"../../src/rpc/index.ts",
				"../../src/core/agent.ts",
				"../../src/edge/wait.ts",
			]),
		);
	});

	it("is searched for a wait's opened however it is reached, and for nothing else", () => {
		const reached = [
			"readonly opened?: (named: AskNamed) => void | Promise<void>;",
			"const opened = wait.opened;",
			"await wait.opened?.(named);",
			"event: EVENTS.openedCallbackSlow,",
		];

		const other = [
			'yield* announce("ask.opened", ask);',
			"const blocked = { ...opened, blocking: record.blocking };",
			"return { record: kept, opened: true };",
		];

		expect(reached.filter((line) => !WAIT_OPENED.test(line))).toEqual([]);
		expect(other.filter((line) => WAIT_OPENED.test(line))).toEqual([]);
	});

	it("declares, reads and calls no wait's opened, and logs nothing for one", () => {
		expect(matches).toEqual([]);
	});
});
