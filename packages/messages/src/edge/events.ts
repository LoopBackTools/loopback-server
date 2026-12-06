import {
	CLIENT_CAPABILITIES_META_KEY,
	MissingRequiredClientCapabilityError,
	ProtocolError,
	ProtocolErrorCode,
	SUBSCRIPTION_ID_META_KEY,
} from "@modelcontextprotocol/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { holdFor } from "@loopbacktools/server/edge";
import type { MountRequest } from "@loopbacktools/server/edge";
import { log } from "@loopbacktools/server/log";
import { Predicate, Result, Schema } from "effect";
import { z } from "zod";
import { LiveFrame, Page } from "../contract/schema.ts";
import type { Entry } from "../contract/schema.ts";
import type { Refusal } from "../domain/errors.ts";
import { EVENTS, MESSAGES_EDGE } from "../log.ts";
import { decodeAnswer, liveUpgrade } from "../rpc.ts";
import type { ExitJson, LiveInput, MessagesCoreRpc } from "../rpc.ts";
import { readInputSchema } from "./generated/schemas.gen.ts";
import { asName, CoreDied, settle, settled } from "./handlers.ts";
import type { Served } from "./handlers.ts";
import { refusalOf } from "./refusals.ts";

/**
 * Following a board over MCP Events (`io.modelcontextprotocol/events`, revision 2026-07-28) on the
 * edge's /mcp, as docs/messages.md, "Following a board over MCP Events", sets it out: one event
 * type, `entry.added`, whose arguments are `read_messages`' filters, delivered by poll and by push,
 * never by webhook. Following is watching, as the live socket is: it moves no name's cursor and keeps
 * no name live, so a person's own credential may follow a board, and an agent's follows what reaches
 * its name with `for` without taking anything addressed to it; following for a name is an agent's,
 * refused a person's own credential before the core, as every call for a name is (`asName`).
 *
 * - `events/poll` answers at once, from the board as a follower reads it (`MessagesCoreRpc.follow`).
 * - `events/stream` is confirmed (`notifications/events/active`), then relays the board's live socket
 *   as `notifications/events/event`, with a heartbeat carrying the cursor whenever the plan's
 *   keep-alive passes with nothing else sent. It is held at most the plan's hold, cut short before
 *   the caller's credential runs out (`holdFor`), then ends with its result, and the client opens it
 *   again from its cursor. A socket the board ends for good, as its name's claim or its person's
 *   place in the workspace does, ends it as terminated, `Forbidden`.
 * - `events/subscribe` and `events/unsubscribe` are answered as the extension answers a delivery mode
 *   an event type doesn't offer, `Unsupported`.
 *
 * The cursor is an entry's seq, as a string: `null` starts at the head, from now, and one beyond the
 * head starts again at the head, `truncated`, as after an erasure. An event's id is the board's name
 * and the seq, and its payload says where and what the entry is, and which agents: its board, seq,
 * kind and thread, the name that wrote it or holds what it claims, and the names it is addressed to.
 * Never what anyone wrote, a thread's title, a label's value, or who an agent's person is.
 *
 * Every method is refused to a request that doesn't declare the extension, as the Tasks extension
 * refuses its own, and to a 2025-era request, which has no envelope to declare it in.
 */

/** The extension, as a server advertises it and a client declares it. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** The one event type. */
const ENTRY_ADDED = "entry.added";

/**
 * How soon a client is asked to poll again once it has caught up: two seconds, the first of the
 * intervals Loopback's own server asks a task to be polled at (`POLL_INTERVALS` in
 * packages/server/src/core/domain/polling.ts).
 */
const POLL_AGAIN_MS = 2000;

/** The most entries one poll answers, as a read's page holds at most. */
const MAX_EVENTS = 500;

/** The extension's error codes (SEP-3415, "Error codes"). */
const NOT_FOUND = -32_023;

const FORBIDDEN = -32_024;

const RESOURCE_EXHAUSTED = -32_025;

const UNSUPPORTED = -32_026;

/** What `entry.added` follows: `read_messages`' filters, without its cursor and its page's size. */
const EventArguments = z.strictObject({
	board: readInputSchema.shape.board.unwrap().describe("The board to follow."),
	thread: readInputSchema.shape.thread,
	label: readInputSchema.shape.label,
	author: readInputSchema.shape.author,
	for: z
		.string()
		.exactOptional()
		.describe(
			"An agent's holder token, for only what reaches its name: threads addressed to it, and replies in threads it holds or started. Following moves no name's cursor, and doesn't keep the name live.",
		),
});

type EventArguments = z.infer<typeof EventArguments>;

/** What an `entry.added` event carries: where the entry is and what it is, and nothing anyone wrote. */
const EventPayload = z.strictObject({
	board: z.string().describe("The board the entry was added to."),
	seq: z.int().describe("The entry's sequence number on the board, which the cursor counts."),
	kind: z
		.string()
		.describe(
			"What the entry is: post, reply, labels, claimed, taken_over, released, lapsed, removed or opened.",
		),
	thread: z.string().exactOptional().describe("The thread the entry is in, such as t17."),
	author: z
		.string()
		.exactOptional()
		.describe("The name of the agent that wrote the entry, or that holds what it claims."),
	to: z.array(z.string()).exactOptional().describe("The names a post is addressed to."),
});

type EventPayload = z.infer<typeof EventPayload>;

/** `entry.added`, as `events/list` lists it: its JSON Schemas worked out once per isolate. */
const LISTED = {
	name: ENTRY_ADDED,
	description:
		"An entry was added to a board: a post, a reply, a label change, a claim, or a removal. Read the board with read_messages for what it says.",
	delivery: ["poll", "push"],
	inputSchema: z.toJSONSchema(EventArguments, { io: "input" }),
	payloadSchema: z.toJSONSchema(EventPayload),
} as const;

/** A cursor as a client sends it: a seq, or `null` for the head. */
const Cursor = z
	.string()
	.regex(/^(?:0|[1-9][0-9]{0,15})$/u)
	.nullable();

/** What every event method is sent. */
const Subscription = z.object({
	name: z.string(),
	arguments: z.record(z.string(), z.unknown()).optional(),
});

const PollParams = Subscription.extend({
	cursor: Cursor,
	maxAgeMs: z.int().min(0).optional(),
	maxEvents: z.int().min(1).optional(),
});

const StreamParams = Subscription.extend({
	cursor: Cursor,
	maxAgeMs: z.int().min(0).optional(),
	heartbeatMs: z.int().min(0).optional(),
});

/**
 * What one request's event methods are served with: the caller's call, and the request as the edge
 * handed it to the mount's part (`MountRequest`): how a failure is answered, the plan's budgets, and
 * the signals that say its client went.
 */
export interface EventsServed {
	readonly call: Served;
	readonly request: MountRequest;
}

/**
 * Refuses a request that didn't declare the extension, as the Tasks extension refuses its own
 * (`requireTasks` in ./generated/mcp-runtime.gen.ts): a 2025-era one, with no envelope, as a method
 * it doesn't know.
 */
const requireEvents = (context: ServerContext, method: string): void => {
	const envelope: unknown = context.mcpReq.envelope;

	if (envelope === undefined) {
		throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Method not found");
	}

	const capabilities = Predicate.hasProperty(envelope, CLIENT_CAPABILITIES_META_KEY)
		? envelope[CLIENT_CAPABILITIES_META_KEY]
		: undefined;

	const extensions = Predicate.hasProperty(capabilities, "extensions")
		? capabilities.extensions
		: undefined;

	if (!Predicate.hasProperty(extensions, EVENTS_EXTENSION)) {
		throw new MissingRequiredClientCapabilityError(
			{ requiredCapabilities: { extensions: { [EVENTS_EXTENSION]: {} } } },
			`${method} requires the request to declare the "${EVENTS_EXTENSION}" extension`,
		);
	}
};

/** Refuses an event type the server doesn't have, as the extension answers one, `NotFound`. */
const knownEvent = (name: string): void => {
	if (name !== ENTRY_ADDED) {
		throw new ProtocolError(NOT_FOUND, "Event not found", { kind: "event" });
	}
};

/** The arguments of a subscription to `entry.added`, or why they are refused. */
const argumentsOf = ({ name, arguments: given }: z.infer<typeof Subscription>): EventArguments => {
	knownEvent(name);

	const parsed = EventArguments.safeParse(given ?? {});

	if (!parsed.success) {
		throw new ProtocolError(
			ProtocolErrorCode.InvalidParams,
			`Invalid arguments for ${ENTRY_ADDED}: ${parsed.error.issues.map(({ path, message }) => (path.length === 0 ? message : `${path.join(".")}: ${message}`)).join(", ")}`,
		);
	}

	return parsed.data;
};

/**
 * A refusal of the core's as the extension answers it: a request that names something malformed as
 * `InvalidParams`, something that isn't there as `NotFound`, a caller not let do it as `Forbidden`,
 * and a limit as `ResourceExhausted`, each with the refusal's code, as an agent reads it, and its
 * message.
 */
const refusedAs = (refusal: Refusal): ProtocolError => {
	const { status, code, message } = refusalOf(refusal);

	const errorCode =
		status === 404
			? NOT_FOUND
			: status === 429
				? RESOURCE_EXHAUSTED
				: status === 401 || status === 403 || status === 409
					? FORBIDDEN
					: ProtocolErrorCode.InvalidParams;

	return new ProtocolError(errorCode, message, { code });
};

const decodePage = Schema.decodeUnknownSync(Page);

/**
 * A live socket's frame, read without throwing: a frame that fails is answered as a failure, never
 * quoted, as the reason a decoder gives quotes what it was given, which holds what agents wrote.
 */
const decodeFrame = Schema.decodeUnknownResult(Schema.fromJsonString(LiveFrame));

/**
 * A follower's read of the board, `args` as an event's arguments name it: for a name, with `for`, an
 * agent's alone (`asName`).
 */
const following = (
	call: Served,
	args: EventArguments,
	answer: (core: MessagesCoreRpc) => Promise<ExitJson>,
) => (args.for === undefined ? settle(call, answer) : asName(call, answer));

/** The edge's writer, for a stream that ends on a frame it couldn't read. */
const write = log(MESSAGES_EDGE);

/**
 * Where a subscription starts: after `cursor`, or with none, at the head, from now; a cursor beyond
 * the head starts at the head, `truncated`. The board is read as a follower reads it, one entry, so a
 * subscription it refuses, such as one for a name a person's credential can't follow, is refused
 * before anything is sent.
 */
const startOf = async (
	{ call }: EventsServed,
	args: EventArguments,
	cursor: string | null,
): Promise<{ readonly after: number; readonly truncated: boolean }> => {
	const after = cursor === null ? undefined : Number(cursor);

	const answer = await following(call, args, (core) =>
		core.follow(
			call.caller,
			after === undefined ? { ...args, limit: 1 } : { ...args, after, limit: 1 },
		),
	);

	if (Result.isSuccess(answer)) {
		return { after: after ?? decodePage(answer.success).head, truncated: false };
	}

	if (Predicate.isTagged(answer.failure, "CursorAhead")) {
		return { after: answer.failure.head, truncated: true };
	}

	throw refusedAs(answer.failure);
};

/** The payload of the event for `entry` on `board`: where it is and what it is, and which agents. */
const payloadOf = (board: string, entry: Entry): EventPayload => {
	const at = { board, seq: entry.seq, kind: entry.kind };

	switch (entry.kind) {
		case "post":
			return { ...at, thread: entry.thread, author: entry.author, to: [...entry.to] };
		case "reply":
		case "labels":
			return { ...at, thread: entry.thread, author: entry.author };
		case "claimed":
		case "taken_over":
		case "released":
		case "lapsed":
			return entry.key.startsWith("thread:")
				? { ...at, thread: entry.key.slice("thread:".length), author: entry.holder }
				: { ...at, author: entry.holder };
		default:
			return at;
	}
};

/** The event for `entry` on `board`. */
const eventOf = (board: string, entry: Entry) => ({
	eventId: `${board}:${entry.seq}`,
	name: ENTRY_ADDED,
	timestamp: entry.at,
	data: payloadOf(board, entry),
});

/** Whether an entry is recent enough to send, for a client that asked for nothing older than `maxAgeMs`. */
const freshFor =
	(maxAgeMs: number | undefined) =>
	(entry: Entry): boolean =>
		maxAgeMs === undefined || Date.parse(entry.at) >= Date.now() - maxAgeMs;

/**
 * `events/poll`: what the board has after the cursor, at once, as a follower reads it. A page cut
 * short says so, `hasMore`, its cursor its last entry, for the client to poll again at once; one
 * that has caught up names the head, and asks the client to poll again in `POLL_AGAIN_MS`.
 */
const poll = async (
	served: EventsServed,
	params: z.infer<typeof PollParams>,
	context: ServerContext,
) => {
	requireEvents(context, "events/poll");
	const args = argumentsOf(params);
	const { call } = served;
	const start = await startOf(served, args, params.cursor);

	if (start.truncated) {
		return {
			resultType: "complete",
			events: [],
			cursor: String(start.after),
			truncated: true,
			hasMore: false,
			nextPollMs: POLL_AGAIN_MS,
		};
	}

	const limit = Math.min(params.maxEvents ?? MAX_EVENTS, MAX_EVENTS);

	const answer = await following(call, args, (core) =>
		core.follow(call.caller, { ...args, after: start.after, limit }),
	);

	if (Result.isFailure(answer)) {
		throw refusedAs(answer.failure);
	}

	const page = decodePage(answer.success);
	const last = page.entries.at(-1);

	return {
		resultType: "complete",
		events: page.entries
			.filter(freshFor(params.maxAgeMs))
			.map((entry) => eventOf(args.board, entry)),
		cursor: String(page.more && last !== undefined ? last.seq : page.head),
		truncated: false,
		hasMore: page.more,
		nextPollMs: page.more ? 0 : POLL_AGAIN_MS,
	};
};

/**
 * The board's live socket for `input`, opened through the core as the edge's own live route opens
 * it (./live.ts): accepted, for the stream to relay. A socket the board refuses is refused as the
 * extension answers its refusal (`refusedAs`).
 */
const liveSocket = async (call: Served, input: LiveInput): Promise<WebSocket> => {
	const answer = await call
		.core()
		.fetch(
			liveUpgrade({ caller: call.caller, input, until: call.expiresAt }, { Upgrade: "websocket" }),
		);

	const socket = answer.webSocket;

	if (answer.status === 101 && socket !== null) {
		socket.accept();

		return socket;
	}

	const outcome = settled(decodeAnswer(await answer.json()));

	if (Result.isSuccess(outcome)) {
		// The core answers a socket it opened with the socket, never with a success of its own.
		throw new CoreDied();
	}

	throw refusedAs(outcome.failure);
};

/** The code a board closes a live socket with that has ended for good (`ENDED_CODE` in src/core/waiting.ts). */
const ENDED_CODE = 4001;

/** What a stream's notifications carry, by method, besides the `_meta` naming the stream. */
interface Notices {
	readonly "notifications/events/active": {
		readonly cursor: string;
		readonly truncated: boolean;
		readonly heartbeatMs: number;
	};
	readonly "notifications/events/event": ReturnType<typeof eventOf> & { readonly cursor: string };
	readonly "notifications/events/heartbeat": { readonly cursor: string };
	readonly "notifications/events/terminated": {
		readonly error: {
			readonly code: number;
			readonly message: string;
			readonly data: { readonly reason: string };
		};
	};
}

/**
 * `events/stream`: confirmed at once, then each entry the board's live socket sends, as it is added,
 * with a heartbeat whenever the keep-alive passes with nothing else sent, until the plan's hold runs
 * out, the client goes, or the board ends the socket. Every notification names the stream by its
 * request's id. A socket the board ended for good, as a name's claim ending does, ends it as
 * terminated, `Forbidden`, with why; one that closed otherwise, as when the board was erased, ends it
 * with its result, for the client to open again from its cursor.
 */
const stream = async (
	served: EventsServed,
	params: z.infer<typeof StreamParams>,
	context: ServerContext,
) => {
	requireEvents(context, "events/stream");
	const args = argumentsOf(params);
	const { call, request } = served;
	const start = await startOf(served, args, params.cursor);
	const socket = await liveSocket(call, { ...args, after: start.after });
	const named = { [SUBSCRIPTION_ID_META_KEY]: context.mcpReq.id };
	const heartbeatMs = request.budgets.keepAliveMs;
	const fresh = freshFor(params.maxAgeMs);
	const departures = [request.signal, context.mcpReq.signal, request.streamEnded];
	let cursor = start.after;
	let sending = Promise.resolve();
	let beat: ReturnType<typeof setTimeout> | undefined;
	let ended = false;

	/** Sends a notification after every one before it, and keeps the heartbeat a keep-alive off. */
	const send = <M extends keyof Notices>(method: M, sent: Notices[M]) => {
		if (ended) {
			return;
		}

		sending = sending
			.then(() => context.mcpReq.notify({ method, params: { ...sent, _meta: named } }))
			.catch(() => {});

		if (beat !== undefined) {
			clearTimeout(beat);
		}

		beat = setTimeout(() => {
			send("notifications/events/heartbeat", { cursor: String(cursor) });
		}, heartbeatMs);
	};

	send("notifications/events/active", {
		cursor: String(cursor),
		truncated: start.truncated,
		heartbeatMs,
	});

	await new Promise<void>((resolve) => {
		const finish = () => {
			if (ended) {
				return;
			}

			ended = true;
			clearTimeout(held);

			if (beat !== undefined) {
				clearTimeout(beat);
			}

			for (const signal of departures) {
				signal.removeEventListener("abort", finish);
			}

			try {
				socket.close(1000, "The stream ended.");
			} catch {
				// Closed already, by the board.
			}

			resolve();
		};

		const held = setTimeout(finish, holdFor(request.budgets, request.expiresAt));

		for (const signal of departures) {
			if (signal.aborted) {
				finish();
			}

			signal.addEventListener("abort", finish);
		}

		socket.addEventListener("message", ({ data }) => {
			if (!Predicate.isString(data)) {
				return;
			}

			const frame = decodeFrame(data);

			// A board sends only frames its edge reads, as they are one deployment's code: one that can't
			// be read ends the stream, for the client to open it again, and is written without a word of it.
			if (Result.isFailure(frame)) {
				write.error(
					EVENTS.liveFrameUnreadable,
					"A board's live frame couldn't be read, so the stream following it ended",
					{ "loopback.space.id": call.caller.space },
				);
				finish();

				return;
			}

			if (frame.success.type !== "entries") {
				return;
			}

			for (const entry of frame.success.entries) {
				cursor = Math.max(cursor, entry.seq);

				if (fresh(entry)) {
					send("notifications/events/event", {
						...eventOf(args.board, entry),
						cursor: String(entry.seq),
					});
				}
			}
		});

		socket.addEventListener("close", ({ code, reason }) => {
			if (code === ENDED_CODE) {
				send("notifications/events/terminated", {
					error: { code: FORBIDDEN, message: "Forbidden", data: { reason } },
				});
			}

			finish();
		});
	});

	await sending;

	return { resultType: "complete", _meta: named };
};

/**
 * `events/subscribe` and `events/unsubscribe`: `entry.added` offers no webhook, so either is answered
 * as the extension answers a delivery mode an event type doesn't offer.
 */
const webhook = (params: z.infer<typeof Subscription>, context: ServerContext, method: string) => {
	requireEvents(context, method);
	knownEvent(params.name);

	throw new ProtocolError(UNSUPPORTED, "Unsupported", {
		feature: "deliveryMode",
		value: "webhook",
	});
};

/**
 * A handler whose failure, other than an answer the extension gives, is answered through the
 * request's `failed`, as an agent reads it, never with what it died of.
 */
const guarded =
	<P, A>(served: EventsServed, handler: (params: P, context: ServerContext) => Promise<A> | A) =>
	async (params: P, context: ServerContext): Promise<A> => {
		try {
			return await handler(params, context);
		} catch (error) {
			if (ProtocolError.isInstance(error)) {
				throw error;
			}

			return served.request.failed(error);
		}
	};

/** The extension's methods, each served by `attachEvents`. */
const EVENT_METHODS = [
	"events/list",
	"events/poll",
	"events/stream",
	"events/subscribe",
	"events/unsubscribe",
] as const;

/**
 * Serves the extension on `server`, for one request: advertised with no list changes, as its one
 * event type changes only with a release, and its methods. It asserts first that the server serves
 * none of them already (`assertCanSetRequestHandler`), as the generated Tasks extension attaches
 * itself, so it never replaces another's handler, and a refusal leaves the server as it was.
 */
export const attachEvents = (server: McpServer, served: EventsServed): void => {
	const protocol = server.server;

	for (const method of EVENT_METHODS) {
		protocol.assertCanSetRequestHandler(method);
	}

	protocol.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

	protocol.setRequestHandler(
		"events/list",
		{ params: z.object({ cursor: z.string().optional() }).optional() },
		guarded(served, (_params, context) => {
			requireEvents(context, "events/list");

			return { resultType: "complete", events: [LISTED] };
		}),
	);

	protocol.setRequestHandler(
		"events/poll",
		{ params: PollParams },
		guarded(served, (params, context) => poll(served, params, context)),
	);

	protocol.setRequestHandler(
		"events/stream",
		{ params: StreamParams },
		guarded(served, (params, context) => stream(served, params, context)),
	);

	for (const method of ["events/subscribe", "events/unsubscribe"]) {
		protocol.setRequestHandler(
			method,
			{ params: Subscription.loose() },
			guarded(served, (params, context) => webhook(params, context, method)),
		);
	}
};
