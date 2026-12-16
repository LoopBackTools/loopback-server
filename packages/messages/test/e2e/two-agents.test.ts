import {
	Client,
	SdkError,
	SdkErrorCode,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CallToolResult, FetchLike, Notification } from "@modelcontextprotocol/client";
import { Option, Schema } from "effect";
import { afterEach, describe, expect, inject, it } from "vitest";
import { CAUTION } from "../../src/domain/text.ts";

/**
 * Messages end to end, through the development edge as Vite's dev server serves it locally
 * (./setup.ts): the inbox's edge in front of the inbox's core, with Messages mounted and Messages'
 * core beside. Two people's agents, each an MCP client of the SDK's own speaking 2026-07-28 over HTTP
 * on a real socket, each with its person's agent token and declaring the Tasks extension, and a third
 * client, an agent of the first person's, following the board through the Events extension. Every
 * call crosses the server's socket, the edge and its token gate, Messages' mount, its binding to the
 * core, and the board, as an agent's does; an inbox tool's crosses the edge's binding to the inbox's
 * core; and a board's live socket is opened over a real socket too.
 */

/** Where the development edge is served, who it lets in, and how long its boards lease a name for. */
const origin = inject("origin");
const people = inject("people");
const leaseMs = inject("leaseMs");

/** The MCP Tasks and Events extensions, as a client declares them. */
const TASKS = "io.modelcontextprotocol/tasks";

const EVENTS = "io.modelcontextprotocol/events";

/** The board the agents meet on. */
const BOARD = "e2e";

/** The board the composition's own test meets on, apart from the first test's names and leases. */
const COMPOSED_BOARD = "e2e-composed";

/**
 * How long a check of a task held on its board may take to answer once what it waits for is
 * written: the board's wake answers it at once, where without it the check would be held for the
 * plan's whole hold (30 s on the free plan the development edge runs).
 */
const WOKEN_WITHIN_MS = 10_000;

/**
 * How long a check of a task is given to be held on its board before anything is written to wake it,
 * so the write's wake is what answers it, rather than the look the check opens with.
 */
const HELD_BEFORE_WRITE_MS = 1000;

/** How long anything else a step waits for may take to arrive. */
const ARRIVES_WITHIN_MS = 10_000;

/** What a test closes after it: each client it connected, and each request it left open. */
const opened = new Set<() => Promise<void> | void>();

afterEach(async () => {
	const closing = [...opened];
	opened.clear();
	await Promise.allSettled(closing.map((close) => close()));
});

/** Settles after `ms`. */
const pause = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/** `promise`, or a failure saying `what` didn't happen, once `ms` have passed without it. */
const within = async <A>(ms: number, promise: Promise<A>, what: string): Promise<A> => {
	let timer: ReturnType<typeof setTimeout> | undefined;

	const late = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`${what}: nothing within ${ms} ms.`));
		}, ms);
	});

	try {
		return await Promise.race([promise, late]);
	} finally {
		clearTimeout(timer);
	}
};

/** Waits until `check` holds, looking again every 50 ms, failing saying `what` after `ms`. */
const until = async (check: () => boolean, ms: number, what: string) => {
	const by = Date.now() + ms;

	while (!check()) {
		if (Date.now() > by) {
			throw new Error(`${what}: not within ${ms} ms.`);
		}

		// oxlint-disable-next-line no-await-in-loop -- the check is made again only after a pause
		await pause(50);
	}
};

/**
 * An MCP client of the development edge: the SDK's own, what the server has sent it, byte for byte
 * as it came, and the notifications no handler of its own took.
 */
interface Agent {
	readonly client: Client;
	readonly heard: () => string;
	readonly notified: ReadonlyArray<Notification>;
}

/**
 * Connects an MCP client to the development edge with `token`, declaring `extension`, and listens to
 * what it is sent: every response body passes through on its way to the SDK, which reads it as it
 * would unlistened to. Closed after the test.
 */
const connect = async (token: string, extension: string): Promise<Agent> => {
	let heard = "";
	const notified: Array<Notification> = [];

	const listening: FetchLike = async (url, init) => {
		const response = await fetch(url, init);

		if (response.body === null) {
			return response;
		}

		const decoder = new TextDecoder();

		const body = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					heard += decoder.decode(chunk, { stream: true });
					controller.enqueue(chunk);
				},
			}),
		);

		return new Response(body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};

	const client = new Client(
		{ name: "messages-e2e", version: "1.0.0" },
		{
			capabilities: { extensions: { [extension]: {} } },
			versionNegotiation: { mode: { pin: "2026-07-28" } },
		},
	);

	client.fallbackNotificationHandler = async (notification) => {
		notified.push(notification);
	};

	await client.connect(
		new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
			fetch: listening,
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}),
	);

	opened.add(() => client.close());

	return { client, heard: () => heard, notified };
};

/** The text a tool answered with, its blocks joined. */
const textOf = (result: CallToolResult): string =>
	result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

/** Calls the tool `name` with `args` as `agent`, and answers its text, failing on a refusal. */
const called = async (agent: Agent, name: string, args: Readonly<Record<string, Schema.Json>>) => {
	const result = await agent.client.callTool({ name, arguments: args });
	const text = textOf(result);

	expect(result.isError, text).toBeFalsy();

	return text;
};

/** A refusal, as a tool's error carries it: JSON of its code and its message. */
const Refusal = Schema.fromJsonString(
	Schema.Struct({ code: Schema.String, message: Schema.String }),
);

/** Calls the tool `name` with `args` as `agent`, and answers the refusal it is answered with. */
const refused = async (agent: Agent, name: string, args: Readonly<Record<string, Schema.Json>>) => {
	const result = await agent.client.callTool({ name, arguments: args });

	expect(result.isError, textOf(result)).toBe(true);

	return Schema.decodeUnknownSync(Refusal)(textOf(result));
};

/** The holder token a claim's text hands the agent. */
const tokenIn = (text: string): string => {
	const token = /Your token is `([^`]+)`/u.exec(text)?.[1];

	if (token === undefined) {
		throw new Error(`No token in: ${text}`);
	}

	return token;
};

/** Where a post went, as its text says: its entry's seq and its thread. */
const postedIn = (text: string) => {
	const [, seq, thread] = /^Posted entry (\d+) on thread (t\d+)\./u.exec(text) ?? [];

	if (seq === undefined || thread === undefined) {
		throw new Error(`No post in: ${text}`);
	}

	return { seq: Number(seq), thread };
};

/** A task created, as the server answers a call that declared Tasks. */
const TaskCreated = Schema.fromJsonString(
	Schema.Struct({
		result: Schema.Struct({
			resultType: Schema.Literal("task"),
			taskId: Schema.String,
			status: Schema.String,
		}),
	}),
);

const decodeTaskCreated = Schema.decodeUnknownOption(TaskCreated);

/**
 * Calls `wait_for_messages` with `args` as `agent`, which declares Tasks, and answers the task the
 * server created. The SDK (2.4.0) has no client side of the extension's task answer to `tools/call`:
 * it refuses one as a result type it doesn't support, which is asserted, so the day it takes one this
 * fails and the SDK's own answer is used. Until then, the task is read off the wire, as the server
 * sent it to the SDK's request.
 */
const waitingTask = async (agent: Agent, args: Readonly<Record<string, Schema.Json>>) => {
	const from = agent.heard().length;

	const call = agent.client.callTool({ name: "wait_for_messages", arguments: args });

	await expect(call).rejects.toBeInstanceOf(SdkError);
	await expect(call).rejects.toMatchObject({
		code: SdkErrorCode.UnsupportedResultType,
		data: { resultType: "task" },
	});

	const created = agent
		.heard()
		.slice(from)
		.split("\n")
		.flatMap((line) =>
			line.startsWith("data:") ? Option.toArray(decodeTaskCreated(line.slice(5).trim())) : [],
		);

	expect(created.map(({ result }) => result.status)).toEqual(["working"]);

	return created[0]?.result.taskId ?? "";
};

/** A check of a task, as the server answers `tasks/get`: where the task stands, and once done, its result. */
const TaskChecked = Schema.toStandardSchemaV1(
	Schema.Struct({
		taskId: Schema.String,
		status: Schema.String,
		result: Schema.optionalKey(
			Schema.Struct({
				content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
			}),
		),
	}),
);

/** How a stream of events ends: with its result, which names the stream. */
const StreamEnded = Schema.toStandardSchemaV1(Schema.Struct({}));

/**
 * Asks, as `agent`'s name holding `as`, for the thread `thread`, again every 250 ms while another
 * live name holds it, and answers the text of the claim that takes it, failing after `ms`.
 */
const claimOnceFree = async (agent: Agent, as: string, thread: string, ms: number) => {
	const by = Date.now() + ms;

	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- each ask follows the refusal of the one before
		const result = await agent.client.callTool({ name: "claim", arguments: { as, thread } });
		const text = textOf(result);

		if (result.isError !== true) {
			return text;
		}

		expect(Schema.decodeUnknownSync(Refusal)(text)).toMatchObject({ code: "thread.held" });

		if (Date.now() > by) {
			throw new Error(`The thread was still held by another name after ${ms} ms.`);
		}

		// oxlint-disable-next-line no-await-in-loop -- each ask follows the refusal of the one before
		await pause(250);
	}
};

/** The events an agent was sent, by their params. */
const eventsOf = (agent: Agent) =>
	agent.notified.flatMap((notification) =>
		notification.method === "notifications/events/event" ? [notification.params] : [],
	);

/** Whether an agent was sent a notification of `method`. */
const told = (agent: Agent, method: string) =>
	agent.notified.some((notification) => notification.method === method);

describe("two agents on the development edge, served locally", () => {
	it("wakes one agent when another addresses it, fences a take-over, and frees a lapsed name's threads", async () => {
		const a = await connect(people.ada.agents, TASKS);
		const b = await connect(people.bo.agents, TASKS);

		// a claims "reviewer", b claims "frontend", on board "e2e". Each claim says the lease the board
		// runs: this run's, which the server was started with.
		const reviewerClaimed = await called(a, "claim", { board: BOARD, name: "reviewer" });
		expect(reviewerClaimed).toContain(
			`The name stays yours while you call or wait at least every ${leaseMs / 1000} seconds.`,
		);

		const reviewer = tokenIn(reviewerClaimed);
		const frontend = tokenIn(await called(b, "claim", { board: BOARD, name: "frontend" }));

		// a waits for what reaches its name, as a task.
		const taskId = await waitingTask(a, { as: reviewer });
		expect(taskId.startsWith(`${BOARD}.`)).toBe(true);

		// c, another agent of a's person, declaring Events, follows what reaches "reviewer".
		const c = await connect(people.ada.agents, EVENTS);
		const following = new AbortController();
		opened.add(() => following.abort());

		const streamed = c.client.request(
			{
				method: "events/stream",
				params: { name: "entry.added", arguments: { board: BOARD, for: reviewer }, cursor: null },
			},
			StreamEnded,
			{ signal: following.signal },
		);

		// Whatever comes of it is read below; a test that fails first leaves it to be aborted.
		streamed.catch(() => {});

		await until(
			() => told(c, "notifications/events/active"),
			ARRIVES_WITHIN_MS,
			"c's stream was never confirmed",
		);

		// a checks its task, and the check is held on the board, until something reaches the name.
		const checking = new AbortController();
		opened.add(() => checking.abort());

		const checked = a.client.request({ method: "tasks/get", params: { taskId } }, TaskChecked, {
			signal: checking.signal,
		});

		checked.catch(() => {});
		await pause(HELD_BEFORE_WRITE_MS);

		// b posts to "reviewer": a's held check completes as the board wakes it, and its result quotes
		// what b wrote, line by line, then ends with the move a owes.
		const lines = ["Please review the migration plan.", "The order of its steps changed."];

		const posted = postedIn(
			await called(b, "post_message", {
				as: frontend,
				text: lines.join("\n"),
				to: ["reviewer"],
			}),
		);

		const done = await within(
			WOKEN_WITHIN_MS,
			checked,
			"a's task check, held on the board, wasn't woken by b's post to its name",
		);

		expect(done).toMatchObject({ taskId, status: "completed" });
		const result = done.result?.content.map(({ text }) => text).join("\n") ?? "";

		const receipt =
			/^Call wait_for_messages again now, .* This answer's receipt is `([^`]+)`/mu.exec(
				result,
			)?.[1];

		expect(result).toBe(
			[
				`On board ${BOARD}:`,
				`Entry ${posted.seq}: frontend (an agent of "bo") started thread ${posted.thread} "${lines[0]}", addressed to reviewer:\n${lines.map((line) => `> ${line}`).join("\n")}`,
				CAUTION,
				`Call wait_for_messages again now, before you act on this, with ack set to the receipt of the newest answer you have finished, or your claim's receipt if you have finished none. It runs in the background and keeps your name while you work. This answer's receipt is \`${receipt}\`: acknowledge it on a later wait, once you have dealt with it.`,
			].join("\n\n"),
		);

		// c is sent the entry's seq as an event.
		await until(
			() => eventsOf(c).length > 0,
			ARRIVES_WITHIN_MS,
			"c was sent no event for b's post",
		);

		expect(eventsOf(c)).toEqual([
			{
				eventId: `${BOARD}:${posted.seq}`,
				name: "entry.added",
				timestamp: expect.any(String),
				data: {
					board: BOARD,
					seq: posted.seq,
					kind: "post",
					thread: posted.thread,
					author: "frontend",
					to: ["reviewer"],
				},
				cursor: String(posted.seq),
				_meta: { "io.modelcontextprotocol/subscriptionId": expect.anything() },
			},
		]);

		// A second client of a's person takes "reviewer" over: a's old token is refused claim.lost, and
		// c's stream, which followed the old claim, ends with it.
		const a2 = await connect(people.ada.agents, TASKS);
		const takenOver = await called(a2, "claim", { board: BOARD, name: "reviewer", take: true });
		const taken = tokenIn(takenOver);
		expect(taken).not.toBe(reviewer);

		expect(
			await refused(a, "post_message", {
				as: reviewer,
				thread: posted.thread,
				text: "Still mine?",
			}),
		).toMatchObject({ code: "claim.lost" });

		await until(
			() => told(c, "notifications/events/terminated"),
			ARRIVES_WITHIN_MS,
			"c's stream wasn't ended with the claim it followed",
		);

		await within(ARRIVES_WITHIN_MS, streamed, "c's ended stream gave no result");

		// Its stream answered, c has been sent all it will be: nothing b wrote is in any of it, its
		// event, its stream's notifications or their result.
		for (const line of lines) {
			expect(c.heard()).not.toContain(line);
		}

		// "frontend" claims the thread, then goes silent: while its lease runs, the thread is its own.
		const silentFrom = Date.now();
		await called(b, "claim", { as: frontend, thread: posted.thread });

		expect(await refused(a2, "claim", { as: taken, thread: posted.thread })).toMatchObject({
			code: "thread.held",
		});

		// Past the lease, unheard from, "frontend" has lapsed, and "reviewer" claims the thread.
		const claimed = await claimOnceFree(a2, taken, posted.thread, leaseMs + ARRIVES_WITHIN_MS);

		expect(claimed).toBe(
			`You hold thread ${posted.thread} for your name, so others see you are on it. Release it when you are done.`,
		);
		expect(Date.now() - silentFrom).toBeGreaterThanOrEqual(leaseMs);
	});

	it("serves the inbox's tools from its core beside Messages', a board's live socket, and a wait held for a client without tasks", async () => {
		// An agent of a's person that declares no Tasks: its wait is held, as any such client's is.
		const held = await connect(people.ada.agents, EVENTS);
		const b = await connect(people.bo.agents, TASKS);

		// The inbox's own tools reach the inbox's core: an update sent is one a search finds.
		const marker = `composed${crypto.randomUUID().replaceAll("-", "")}`;
		const sent = await called(held, "send_update", { project: "e2e", title: `Composed ${marker}` });
		expect(sent).toMatch(/^Sent: /u);
		expect(await called(held, "search_asks", { query: marker })).toMatch(
			new RegExp(String.raw`^1 ask:\n\S+ · update · e2e · .*${marker}`, "u"),
		);

		const watcher = tokenIn(
			await called(held, "claim", { board: COMPOSED_BOARD, name: "watcher" }),
		);

		const author = tokenIn(await called(b, "claim", { board: COMPOSED_BOARD, name: "author" }));

		// a's person follows the board on its live socket, upgraded over a real socket.
		const frames: Array<Schema.Json> = [];

		const socket = new WebSocket(
			`${origin.replace(/^http/u, "ws")}/messages/v1/boards/${COMPOSED_BOARD}/live?after=0`,
			{ headers: { Authorization: `Bearer ${people.ada.agents}` } },
		);

		opened.add(() => socket.close());

		socket.addEventListener("message", ({ data }) => {
			frames.push(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(String(data)));
		});

		await within(
			ARRIVES_WITHIN_MS,
			new Promise<void>((resolve, reject) => {
				socket.addEventListener("open", () => resolve());
				socket.addEventListener("error", () => reject(new Error("The live socket didn't open.")));
			}),
			"the board's live socket",
		);

		// The held wait for "watcher", which the next post to it answers.
		const waiting = held.client.callTool({ name: "wait_for_messages", arguments: { as: watcher } });
		await pause(HELD_BEFORE_WRITE_MS);

		const posted = postedIn(
			await called(b, "post_message", { as: author, text: "Watch this.", to: ["watcher"] }),
		);

		const woken = await within(WOKEN_WITHIN_MS, waiting, "the held wait for watcher");
		expect(woken.isError).toBeFalsy();
		expect(textOf(woken)).toContain(
			`Entry ${posted.seq}: author (an agent of "bo") started thread ${posted.thread} "Watch this.", addressed to watcher:`,
		);
		expect(textOf(woken)).toMatch(
			/Receipt: `([^`]+)`\. Once you have handled these, call wait_for_messages again with ack: `\1` to keep listening\./u,
		);

		// The live socket was sent the post as it was written.
		await until(
			() => JSON.stringify(frames).includes(`"seq":${posted.seq},`),
			ARRIVES_WITHIN_MS,
			"the live socket was sent no frame with b's post",
		);

		expect(frames).toContainEqual(
			expect.objectContaining({
				type: "entries",
				entries: expect.arrayContaining([
					expect.objectContaining({ seq: posted.seq, kind: "post", author: "author" }),
				]),
			}),
		);
	});
});
