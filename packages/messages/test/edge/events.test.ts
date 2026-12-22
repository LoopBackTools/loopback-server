import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Predicate } from "effect";
import { budgetsFor } from "@loopbacktools/server/edge";
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import snapshot from "../tools.r2.json" with { type: "json" };
import { boardName } from "../../src/core/rpc.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import {
	closeMcp,
	connect,
	EVENTS,
	openStream,
	pause,
	rpc,
	SHORT,
	SUBSCRIPTION,
	edgeWith,
} from "./mcp-calls.ts";
import type { JsonObject, Sending } from "./mcp-calls.ts";
import { closeAll, freshBoard, holderToken, post, posted, TOKENS } from "./requests.ts";

/**
 * Following a board over MCP Events (docs/messages.md, "Following a board over MCP Events"): one
 * event type, `entry.added`, polled or streamed, through the development edge unless a test needs
 * short budgets, each request sent as a 2026-07-28 client sends it, declaring the extension.
 */

// Restored first, so a test that failed with the console muted mutes nothing after it.
afterEach(async () => {
	vi.restoreAllMocks();
	closeAll();
	await closeMcp();
});

/** The one event type. */
const NAME = "entry.added";

/** How a request that declares the extension is sent. */
const declaring = (sending: Sending = {}): Sending => ({ declare: [EVENTS], ...sending });

/** A poll of `entry.added`, with `args` and `cursor`. */
const poll = (
	args: JsonObject,
	cursor: string | null,
	sending: Sending = {},
	more: JsonObject = {},
) => rpc("events/poll", { name: NAME, arguments: args, cursor, ...more }, declaring(sending));

/** A stream of `entry.added`, with `args` and `cursor`, read as it streams. */
const stream = (args: JsonObject, cursor: string | null, sending: Sending = {}) =>
	openStream("events/stream", { name: NAME, arguments: args, cursor }, declaring(sending));

/** The name `name` on `board` as the board keeps it: when it was last heard from, and its cursor. */
const nameRow = (board: string, name: string) =>
	runInDurableObject(exports.Board.getByName(boardName("default", board)), (_board, state) => {
		const row = state.storage.sql
			.exec<{ heard_at: number | null; cursor: number }>(
				"SELECT heard_at, cursor FROM names WHERE name = ?",
				name,
			)
			.one();

		const owed = state.storage.sql
			.exec<{ seq: number; handed_epoch: number | null }>(
				"SELECT seq, handed_epoch FROM owed WHERE name = ? ORDER BY seq",
				name,
			)
			.toArray()
			.map(({ seq, handed_epoch }) => [seq, handed_epoch] as const);

		return { heardAt: row.heard_at, cursor: row.cursor, owed };
	});

/**
 * Writes that the name `name` on `board` was last heard from `ms` ago, as its board keeps it, so a
 * test can put the name inside the minute its lease is renewed in.
 */
const heardAgo = (board: string, name: string, ms: number) =>
	runInDurableObject(exports.Board.getByName(boardName("default", board)), (_board, state) => {
		state.storage.sql.exec("UPDATE names SET heard_at = ? WHERE name = ?", Date.now() - ms, name);
	});

/**
 * The core `real`, but for its live sockets: each is one whose board end the test holds, handed to
 * `opened` as it opens, for the test to send it what a board never would.
 */
const boardEndOf =
	(opened: (board: WebSocket) => void) =>
	(real: MessagesCoreRpc): MessagesCoreRpc => ({
		claim: (...args) => real.claim(...args),
		release: (...args) => real.release(...args),
		post: (...args) => real.post(...args),
		read: (...args) => real.read(...args),
		follow: (...args) => real.follow(...args),
		boards: (...args) => real.boards(...args),
		removeEntry: (...args) => real.removeEntry(...args),
		wait: (...args) => real.wait(...args),
		cancelWait: (...args) => real.cancelWait(...args),
		startWait: (...args) => real.startWait(...args),
		checkWait: (...args) => real.checkWait(...args),
		waitResult: (...args) => real.waitResult(...args),
		erase: (...args) => real.erase(...args),
		removePerson: (...args) => real.removePerson(...args),
		pause: (...args) => real.pause(...args),
		revision: async () => real.revision(),
		ready: async (...args) => real.ready(...args),
		fetch: async () => {
			const [client, server] = Object.values(new WebSocketPair());

			if (client === undefined || server === undefined) {
				throw new Error("A socket pair without its two ends.");
			}

			server.accept();
			opened(server);

			return new Response(null, { status: 101, webSocket: client });
		},
	});

/** A board with a reviewer and an author, both claimed, and the head after them. */
const twoNames = async () => {
	const board = freshBoard();
	const reviewer = await holderToken(TOKENS.ada.agents, board, "reviewer");
	const author = await holderToken(TOKENS.bo.agents, board, "author");

	return { board, reviewer, author, head: 2 };
};

/** The event a stream sent, by its params. */
const eventsIn = (messages: ReadonlyArray<JsonObject>) =>
	messages.flatMap((message) =>
		message["method"] === "notifications/events/event" ? [message["params"]] : [],
	);

describe("following a board over MCP Events", () => {
	it("lists entry.added for a client that declares Events, offering poll and push only", async () => {
		// Advertised, with no list changes.
		const client = await connect();
		expect(client.getServerCapabilities()?.extensions?.[EVENTS]).toEqual({});

		// As reviewed, word for word (tools.r2.json): poll and push only, over read_messages' filters.
		const listed = await rpc("events/list", {}, declaring());
		expect(listed.error).toBeUndefined();
		expect(listed.result).toMatchObject({ resultType: "complete" });
		expect(listed.result?.["events"]).toEqual(snapshot.events);
		expect(snapshot.events).toEqual([
			expect.objectContaining({
				name: NAME,
				delivery: ["poll", "push"],
				inputSchema: expect.objectContaining({
					type: "object",
					properties: {
						board: expect.any(Object),
						thread: expect.any(Object),
						label: expect.any(Object),
						author: expect.any(Object),
						for: expect.any(Object),
					},
					additionalProperties: false,
				}),
			}),
		]);

		// A request that doesn't declare the extension is refused.
		expect((await rpc("events/list", {})).error).toBeDefined();
	});

	it("polls entries after a cursor, with no text a name wrote in any payload", async () => {
		const { board, reviewer, author, head } = await twoNames();

		const first = await posted(TOKENS.bo.agents, {
			as: author,
			text: "Secret title\nSecret body",
			to: ["reviewer"],
			labels: { stage: "Secret label value" },
		});

		const reply = await posted(TOKENS.bo.agents, {
			as: author,
			thread: first.thread,
			text: "Secret reply",
			to: ["planner"],
		});

		// The reviewer, addressed in the post, leaves the thread.
		const left = await post("/release", TOKENS.ada.agents, {
			as: reviewer,
			thread: first.thread,
			leave: true,
		});

		expect(left.status).toBe(200);

		// The board's opening, the post, its label change, the reply and the leaving, each an entry
		// of its own.
		const polled = await poll({ board }, String(head));
		expect(polled.error).toBeUndefined();

		/** An event as a poll answers it. */
		const event = (seq: number, data: JsonObject) => ({
			eventId: `${board}:${seq}`,
			name: NAME,
			timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
			data: { board, seq, ...data },
		});

		expect(polled.result?.["events"]).toEqual([
			event(first.seq - 1, { kind: "opened" }),
			event(first.seq, { kind: "post", thread: first.thread, author: "author", to: ["reviewer"] }),
			event(first.seq + 1, { kind: "labels", thread: first.thread, author: "author" }),
			event(reply.seq, {
				kind: "reply",
				thread: first.thread,
				author: "author",
				to: ["planner"],
			}),
			event(reply.seq + 1, { kind: "unfollowed", thread: first.thread, author: "reviewer" }),
		]);

		expect(polled.result).toMatchObject({
			resultType: "complete",
			cursor: String(reply.seq + 1),
			truncated: false,
			hasMore: false,
			nextPollMs: 2000,
		});

		// Nothing anyone wrote, nor who their person is.
		const said = JSON.stringify(polled.result);
		expect(said).not.toMatch(/secret/iu);
		expect(said).not.toContain('"bo"');

		// A page cut short says to poll again at once, from its last event.
		const cut = await poll({ board }, String(head), {}, { maxEvents: 1 });
		expect(cut.result).toMatchObject({
			cursor: String(first.seq - 1),
			hasMore: true,
			nextPollMs: 0,
		});

		// With no cursor, it starts from now: nothing, at the head.
		expect((await poll({ board }, null)).result).toMatchObject({
			events: [],
			cursor: String(reply.seq + 1),
			truncated: false,
			hasMore: false,
		});
	});

	it("streams an entry that reaches the followed name as it is added, and nothing for another name", async () => {
		const { board, reviewer, author, head } = await twoNames();
		const followed = await stream({ board, for: reviewer }, null);

		await followed.until((messages) =>
			messages.some((message) => message["method"] === "notifications/events/active"),
		);

		expect(followed.notified("notifications/events/active")).toEqual([
			{ cursor: String(head), truncated: false, heartbeatMs: 25_000, _meta: { [SUBSCRIPTION]: 1 } },
		]);

		// A thread for another name, then one for the reviewer: frames come in order, so the first is
		// never sent once the second has been.
		await posted(TOKENS.bo.agents, { as: author, text: "For the planner", to: ["planner"] });

		const { seq, thread } = await posted(TOKENS.bo.agents, {
			as: author,
			text: "For the reviewer",
			to: ["reviewer"],
		});

		await followed.until((messages) => eventsIn(messages).length > 0);

		expect(eventsIn(followed.messages)).toEqual([
			{
				eventId: `${board}:${seq}`,
				name: NAME,
				timestamp: expect.any(String),
				data: { board, seq, kind: "post", thread, author: "author", to: ["reviewer"] },
				cursor: String(seq),
				_meta: { [SUBSCRIPTION]: 1 },
			},
		]);
	});

	it("restarts a cursor beyond the head at the head, saying truncated", async () => {
		const { board, head } = await twoNames();

		expect((await poll({ board }, "999")).result).toMatchObject({
			events: [],
			cursor: String(head),
			truncated: true,
			hasMore: false,
		});

		const followed = await stream({ board }, "999");

		await followed.until((messages) =>
			messages.some((message) => message["method"] === "notifications/events/active"),
		);

		expect(followed.notified("notifications/events/active")).toEqual([
			expect.objectContaining({ cursor: String(head), truncated: true }),
		]);
	});

	it("hands nothing to a name, acknowledges nothing and keeps no name live while a board is followed", async () => {
		const { board, reviewer, author } = await twoNames();

		const { seq } = await posted(TOKENS.bo.agents, {
			as: author,
			text: "For you",
			to: ["reviewer"],
		});

		// Nothing has been shown to the name, so the post is owed to it and was never handed, which a
		// read for it would change; and its lease has less than a minute left, so anything that heard
		// from it would renew the lease.
		await heardAgo(board, "reviewer", 70_000);
		const before = await nameRow(board, "reviewer");
		expect(before.owed).toEqual([[seq, null]]);

		const polled = await poll({ board, for: reviewer }, "0");

		expect(polled.result?.["events"]).toContainEqual(
			expect.objectContaining({ eventId: `${board}:${seq}` }),
		);

		const followed = await stream({ board, for: reviewer }, "0");
		await followed.until((messages) => eventsIn(messages).length > 0);
		await followed.close();

		expect(await nameRow(board, "reviewer")).toEqual(before);
	});

	it("ends a stream at the hold budget, its heartbeats carrying the cursor", async () => {
		const { board, head } = await twoNames();
		const began = Date.now();
		const followed = await stream({ board }, null, { edge: edgeWith(SHORT) });

		await followed.ended;

		expect(Date.now() - began).toBeGreaterThanOrEqual(SHORT.holdMs - 100);
		expect(followed.notified("notifications/events/active")).toEqual([
			{
				cursor: String(head),
				truncated: false,
				heartbeatMs: SHORT.keepAliveMs,
				_meta: { [SUBSCRIPTION]: 1 },
			},
		]);

		const beats = followed.notified("notifications/events/heartbeat");
		expect(beats.length).toBeGreaterThanOrEqual(2);
		expect(new Set(beats.map((beat) => JSON.stringify(beat)))).toEqual(
			new Set([JSON.stringify({ cursor: String(head), _meta: { [SUBSCRIPTION]: 1 } })]),
		);

		// It ends with its result, for the client to open it again from its cursor.
		expect(followed.messages.at(-1)).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: { resultType: "complete", _meta: expect.objectContaining({ [SUBSCRIPTION]: 1 }) },
		});
	});

	it("ends a stream as the credential it was opened with runs out, well inside the plan's hold", async () => {
		const { board } = await twoNames();
		const expiresAt = Date.now() + 3000;

		const followed = await stream({ board }, null, {
			edge: edgeWith(budgetsFor("free"), { until: expiresAt }),
		});

		await followed.until((messages) =>
			messages.some((message) => message["method"] === "notifications/events/active"),
		);

		// The plan holds a stream half a minute: this one ends with its credential.
		const ended = await Promise.race([
			followed.ended.then(() => "ended"),
			pause(8000).then(() => "still open"),
		]);

		expect(ended).toBe("ended");
		expect(Date.now()).toBeGreaterThanOrEqual(expiresAt - 100);
		expect(followed.messages.at(-1)).toMatchObject({
			id: 1,
			result: { resultType: "complete" },
		});
	});

	it("ends a stream on a frame it can't read, and writes nothing of the frame anywhere", async () => {
		const { board } = await twoNames();
		const marker = `unreadable-${crypto.randomUUID()}`;
		const said: Array<string> = [];
		const sockets: Array<WebSocket> = [];

		for (const method of ["debug", "log", "info", "warn", "error"] as const) {
			vi.spyOn(console, method).mockImplementation((...line: ReadonlyArray<unknown>) => {
				said.push(
					line.map((each) => (Predicate.isString(each) ? each : JSON.stringify(each))).join(" "),
				);
			});
		}

		const followed = await stream({ board }, null, {
			edge: edgeWith(budgetsFor("free"), {
				core: boardEndOf((socket) => {
					sockets.push(socket);
				}),
			}),
		});

		await followed.until((messages) =>
			messages.some((message) => message["method"] === "notifications/events/active"),
		);

		// A frame no board sends, and no reader can pass over as a type it doesn't know: its type isn't
		// text. A decoder failing on it quotes it.
		sockets[0]?.send(JSON.stringify({ type: [marker] }));

		const ended = await Promise.race([
			followed.ended.then(() => "ended"),
			pause(8000).then(() => "still open"),
		]);

		expect(ended).toBe("ended");
		expect(said).toContainEqual(expect.stringContaining("messages.live_frame_unreadable"));

		// Written by the mount's service, naming the release it ships in, as the edge's lines do.
		const unreadable = said.find((line) => line.includes("messages.live_frame_unreadable"));

		expect(unreadable).toContain(`"service.name":"loopback-messages-edge"`);
		expect(unreadable).toContain(`"service.version":${JSON.stringify(manifest.version)}`);

		expect(said.join("\n")).not.toContain(marker);
		expect(JSON.stringify(followed.messages)).not.toContain(marker);
		expect(followed.messages.at(-1)).toMatchObject({ id: 1, result: { resultType: "complete" } });
	});

	it("ends a stream that follows a name once the name's claim ends", async () => {
		const { board, reviewer } = await twoNames();
		const followed = await stream({ board, for: reviewer }, null);

		await followed.until((messages) =>
			messages.some((message) => message["method"] === "notifications/events/active"),
		);

		expect((await post("/release", TOKENS.ada.agents, { as: reviewer })).status).toBe(200);
		await followed.ended;

		expect(followed.notified("notifications/events/terminated")).toEqual([
			{
				error: { code: -32_024, message: "Forbidden", data: { reason: expect.any(String) } },
				_meta: { [SUBSCRIPTION]: 1 },
			},
		]);
	});

	it("lets a person's own credential follow a board, but not as a name", async () => {
		const { board, reviewer, head } = await twoNames();
		const person = { token: TOKENS.ada.inbox };

		expect((await poll({ board }, String(head - 1), person)).result).toMatchObject({
			events: [expect.objectContaining({ eventId: `${board}:${head}` })],
		});

		expect((await poll({ board, for: reviewer }, null, person)).error).toMatchObject({
			code: -32_024,
			data: { code: "name.watch_only" },
		});
	});

	it("answers a webhook subscription as a delivery the event doesn't offer, and an unknown event as not found", async () => {
		const { board } = await twoNames();

		const subscribed = await rpc(
			"events/subscribe",
			{
				name: NAME,
				arguments: { board },
				delivery: {
					mode: "webhook",
					url: "https://hooks.test/messages",
					secret: "whsec_c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0",
				},
				cursor: null,
			},
			declaring(),
		);

		expect(subscribed.error).toMatchObject({
			code: -32_026,
			data: { feature: "deliveryMode", value: "webhook" },
		});

		expect(
			(
				await rpc(
					"events/poll",
					{ name: "entry.removed", arguments: { board }, cursor: null },
					declaring(),
				)
			).error,
		).toMatchObject({
			code: -32_023,
			data: { kind: "event" },
		});
	});
});
