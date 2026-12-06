/**
 * COPIED from @loopbacktools/server 0.8.7: packages/server/src/edge/mcp/cancel.ts. It stays a
 * copy until the plumbing both products share is extracted (docs/messages.md, "The order", step 4),
 * which merges it back. Change both or neither.
 *
 * Adapted from the server's: it logs as Messages' edge, and the core keeps a cancel in the
 * workspace's directory (`MessagesCore.cancelCall`), where a wait held for the call on any board
 * hears it, and stops before it hands anything over, leaving it for the name's next wait; what a
 * board handed the call in the 30 s before goes back to the name, as the server takes a reply back
 * for the retry. Only a caller the gate let in reaches it.
 */
import { local, log } from "@loopbacktools/server/log";
import { Predicate } from "effect";
import type { Schema } from "effect";
import { EVENTS, MESSAGES_EDGE } from "../log.ts";

/** The edge's writer, for what it makes of a cancel the core couldn't be told of. */
const write = log(MESSAGES_EDGE);

/**
 * How the edge hears an MCP client of the 2025 era cancel a tool call while it stays connected.
 *
 * Such a client, the SDK's default, cancels a call by sending `notifications/cancelled` on a request
 * of its own, and goes on reading the call's response stream, dropping whatever the call answers.
 * Neither of the call's signals aborts, and the edge serves each request with a server of its own,
 * so the cancel never reaches the call. So the call is named, and its cancel passed on through the
 * core, which keeps nothing of the call's reply: the board moves the cursor of the name the call
 * delivered to back to where it stood before, so what the call was handed reaches the name again on
 * the agent's next read or wait:
 *
 * - the edge gives the client a session as it connects, an `Mcp-Session-Id` on the answer to its
 *   `initialize`, which the client names on every request after. The edge keeps nothing of it.
 * - each tool call is named by that session and the call's JSON-RPC id (`callName`), which its wait
 *   carries to the core as `Wait.call`.
 * - a cancel the client sends in that session is passed on to the core before the SDK answers it.
 *
 * A request that names no session, from a client connected before it was given one, is served as
 * before. A client of 2026-07-28 cancels a call by closing its stream, which the call hears itself.
 */

/** The header a 2025-era client names its session by, as the edge gave it when it connected. */
const SESSION_HEADER = "Mcp-Session-Id";

/**
 * The session a request names, when it names one a session can be: visible ASCII, as the protocol
 * says, and no longer than a session the edge gives. Any other is no session.
 */
export const sessionOf = (request: Request): string | undefined => {
	const named = request.headers.get(SESSION_HEADER);

	return named !== null && /^[\u0021-\u007e]{1,128}$/.test(named) ? named : undefined;
};

/**
 * The name of a 2025-era client's request `id` in its `session`, as the edge names a tool call's wait
 * and its client's cancel names the call: unique for the client, since a session is one connection's,
 * and the client numbers its requests in it. JSON, so no session and id can name another pair.
 */
export const callName = (session: string, id: string | number): string =>
	JSON.stringify([session, id]);

/**
 * The most the edge reads of a request's body ahead of the SDK, to find what the protocol's plumbing
 * says in it: an `initialize`, or a cancel, each a few hundred bytes. A longer body is a tool call,
 * such as a review, which the edge leaves to the SDK.
 */
const PEEK_BYTES = 64 * 1024;

/**
 * The text of a copy of `request`'s body, or none: when it is longer than `PEEK_BYTES`, or can't be
 * read, as when its client disconnected while sending it. The SDK reads the request itself, and
 * answers it as it would have without the edge's look: the copy's stream is the request's own, teed.
 */
const peek = async (request: Request): Promise<string | undefined> => {
	// SAFETY: a request's body is a byte stream, whose every chunk is a Uint8Array; the platform's
	// types give it as `ReadableStream<any>`.
	const body = request.clone().body as ReadableStream<Uint8Array> | null;
	const reader = body?.getReader();

	if (reader === undefined) {
		return undefined;
	}

	const decoder = new TextDecoder();
	let text = "";
	let read = 0;

	try {
		for (;;) {
			// oxlint-disable-next-line no-await-in-loop -- a stream is read a chunk at a time, each read after the last
			const { done, value } = await reader.read();

			if (done) {
				return text + decoder.decode();
			}

			read += value.byteLength;

			if (read > PEEK_BYTES) {
				break;
			}

			text += decoder.decode(value, { stream: true });
		}

		// Longer than the edge reads: the copy is let go, and the SDK reads the request whole.
		await reader.cancel();

		return undefined;
	} catch {
		return undefined;
	}
};

/** The JSON-RPC messages a POST carries, or none when the edge can't read them ahead of the SDK. */
const messagesIn = async (request: Request): Promise<ReadonlyArray<Schema.JsonObject>> => {
	if (request.method.toUpperCase() !== "POST" || request.body === null) {
		return [];
	}

	const text = await peek(request);

	if (text === undefined) {
		return [];
	}

	try {
		const body: unknown = JSON.parse(text);
		const messages = Array.isArray(body) ? body : [body];

		return messages.filter((message): message is Schema.JsonObject =>
			Predicate.isObjectOrArray(message),
		);
	} catch {
		return [];
	}
};

/** The requests a 2025-era client's `notifications/cancelled` cancel, by their JSON-RPC ids. */
const cancelledIn = (messages: ReadonlyArray<Schema.JsonObject>): ReadonlyArray<string | number> =>
	messages.flatMap((message) => {
		if (message["method"] !== "notifications/cancelled" || "id" in message) {
			return [];
		}

		const params = message["params"];

		const id =
			Predicate.isObjectOrArray(params) && "requestId" in params ? params.requestId : undefined;

		return Predicate.isString(id) || Predicate.isNumber(id) ? [id] : [];
	});

/** Whether the messages a request carries open a 2025-era connection: an `initialize`. */
const connects = (messages: ReadonlyArray<Schema.JsonObject>): boolean =>
	messages.some((message) => message["method"] === "initialize" && "id" in message);

/**
 * An answer to a 2025-era `initialize` that gives the client a session, which it names on every
 * request after. The edge keeps nothing of it: it names the client's calls (`callName`), so a cancel
 * the client sends on a request of its own reaches the call it cancels.
 */
const withSession = (response: Response): Response => {
	const answered = new Response(response.body, response);
	answered.headers.set(SESSION_HEADER, crypto.randomUUID());

	return answered;
};

/** What the edge needs to pass a client's cancels on. */
export interface Cancelling {
	/** The session the request names, if it names one. */
	readonly session: string | undefined;
	/** Tells the core the caller cancelled the call it named `call`. */
	readonly cancel: (call: string) => Promise<void>;
	/** The request's id, which a cancel the core couldn't be told of is logged under. */
	readonly requestId: string;
}

/**
 * Serves an MCP request with `serve`, the SDK, hearing what a 2025-era client says around it: a
 * cancel in its session is passed on to the core first, and the answer to its `initialize` gives it a
 * session. Every caller's cancels are passed on, one the deployment refuses everything included: a
 * cancel opens nothing, and only stops a call that may have begun before the refusal, moving back
 * the cursor of the name it delivered to. A cancel the core can't be told of is logged as a warning,
 * and the request is answered as ever: the call then goes on waiting, as before cancels were heard.
 */
export const servingSessions = async (
	request: Request,
	{ session, cancel, requestId }: Cancelling,
	serve: () => Promise<Response>,
): Promise<Response> => {
	const messages = await messagesIn(request);

	if (session !== undefined) {
		await Promise.all(
			cancelledIn(messages).map(async (id) => {
				try {
					await cancel(callName(session, id));
				} catch (error) {
					// The core logged a failure it sent back: the edge says only what it made of it.
					write.warn(
						EVENTS.cancelNotPassed,
						"A cancelled MCP call couldn't be passed on to the core, so it goes on waiting",
						{ "loopback.request.id": requestId },
						local(error),
					);
				}
			}),
		);
	}

	const response = await serve();

	return connects(messages) && response.ok ? withSession(response) : response;
};
