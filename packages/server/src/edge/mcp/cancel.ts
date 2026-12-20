import { Predicate } from "effect";
import type { Schema } from "effect";
import { EVENTS } from "../../log/events.ts";
import { local, log } from "../../log/index.ts";
import { EDGE } from "../../log/server.ts";

/** The edge's writer, for what it makes of a cancel the core couldn't be told of. */
const write = log(EDGE);

/**
 * How the edge hears an MCP client of the 2025 era cancel a tool call while it stays connected.
 *
 * Such a client, the SDK's default, cancels a call by sending `notifications/cancelled` on a request
 * of its own, and goes on reading the call's response stream, dropping whatever the call answers.
 * Neither of the call's signals aborts, and the edge serves each request with a server of its own,
 * so the cancel never reaches the call. So the call is named, and its cancel passed on through the
 * core, which keeps the call's reply for the agent's retry:
 *
 * - the edge gives the client a session as it connects, an `Mcp-Session-Id` on the answer to its
 *   `initialize`, which the client names on every request after. The edge keeps nothing of it.
 * - each of the inbox's tool calls is named by that session and the call's JSON-RPC id (`callName`),
 *   which its wait carries to the core as `Wait.call`.
 * - a cancel the client sends in that session is passed on to the core before the SDK answers it.
 *
 * A mount's tool calls are named by nothing, and a cancel of one reaches nothing: the call goes on
 * to answer, and the client drops the answer. A request that names no session, from a client
 * connected before it was given one, is served as before. A client of 2026-07-28 cancels a call by
 * closing its stream, which the call hears itself.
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
 * The most messages a batch may carry, which is the most the MCP SDK takes: it refuses a longer batch
 * whole, so nothing in one is acted on here either. A test holds the two to each other.
 */
export const BATCH_MAX = 100;

/** The JSON-RPC messages in a POST's body, as it was parsed: none in one that is no JSON. */
const messagesIn = (body: Schema.Json | undefined): ReadonlyArray<Schema.JsonObject> => {
	const messages = Array.isArray(body) ? body : [body];

	return messages.length > BATCH_MAX
		? []
		: messages.filter((message): message is Schema.JsonObject =>
				Predicate.isObjectOrArray(message),
			);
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
 * request after. The edge keeps nothing of it: it names the client's calls of the inbox's tools
 * (`callName`), so a cancel the client sends on a request of its own reaches the call it cancels.
 */
const withSession = (response: Response): Response => {
	const answered = new Response(response.body, response);
	answered.headers.set(SESSION_HEADER, crypto.randomUUID());

	return answered;
};

/** What the edge needs to pass a client's cancels on to the inbox's core. */
export interface Cancelling {
	/** The session the request names, if it names one. */
	readonly session: string | undefined;
	/** Tells the inbox's core the caller cancelled the call it named `call`. */
	readonly cancel: (call: string) => Promise<void>;
	/** The request's id, which a cancel the core couldn't be told of is logged under. */
	readonly requestId: string;
}

/**
 * Serves an MCP request with `serve`, the SDK, hearing what a 2025-era client says around it in its
 * `body`, as it was parsed: a cancel in its session is passed on to the inbox's core first, and the answer to its `initialize`
 * gives it a session. Every caller's cancels are passed on, one the deployment refuses everything
 * included: a cancel opens nothing, and only stops a call that may have begun before the refusal,
 * keeping its reply. A cancel the core can't be told of is logged as a warning, every other is told
 * as ever, and the request answered as ever: the call then goes on waiting, as before cancels were
 * heard.
 */
export const servingSessions = async (
	body: Schema.Json | undefined,
	{ session, cancel, requestId }: Cancelling,
	serve: () => Promise<Response>,
): Promise<Response> => {
	const messages = messagesIn(body);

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
