import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { budgetsFor, createEdge } from "@loopbacktools/server/edge";
import type { Budgets } from "@loopbacktools/server/edge";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Option, Predicate, Schema } from "effect";
import { expect } from "vitest";
import { DEV_MESSAGES, DEV_PORTS } from "../../dev/edge.ts";
import type { DevEnv } from "../../dev/edge.ts";
import { messagesMount } from "../../src/edge/index.ts";
import type { MessagesCoreRpc } from "../../src/rpc.ts";
import { TOKENS } from "./requests.ts";

/**
 * Messages' part of the edge's MCP server, as a test reaches it: through the development edge, or
 * through an edge a test builds from the same ports with budgets of its own, so a wait or a held
 * check runs out in a second rather than minutes. Each request is sent as a client sends it, its
 * whole answer read, and every client, stream and socket a test opens is closed after it
 * (`closeMcp`).
 */

/** Where the edge's MCP server is, Messages' tools among the inbox's. */
export const MCP_URL = "https://messages.test/mcp";

/** The MCP Tasks and Events extensions, as a client declares them. */
export const TASKS = "io.modelcontextprotocol/tasks";

export const EVENTS = "io.modelcontextprotocol/events";

/** The key every Events notification names its stream by. */
export const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";

/** An edge a request is sent to. */
export type Edge = (request: Request) => Promise<Response>;

/** The development edge, with its deployment's budgets: the free plan's. */
export const devEdge: Edge = (request) => exports.default.fetch(request);

/** Budgets short enough for a test to see a wait, a held check and a stream run out. */
export const SHORT = budgetsFor("free", { waitMs: 1500, keepAliveMs: 300, holdMs: 1000 });

/** What a test's edge is built with besides its budgets. */
export interface Built {
	/**
	 * A gate that lets Ada in, as a person, with whatever token, on a credential that runs out at
	 * this moment (ms since the epoch), in place of the token gate.
	 */
	readonly until?: number;
	/** The core as the mount reaches it, given the real one: the real one unless given. */
	readonly core?: (real: MessagesCoreRpc) => MessagesCoreRpc;
	/** Whether Messages is mounted: it is unless told, and the edge serves the inbox alone without. */
	readonly mounted?: boolean;
}

/** A gate that lets Ada in, as a person, on a credential that runs out at `expiresAt`. */
const runningOutAt = (expiresAt: number) => ({
	authenticate: () =>
		Effect.succeed({
			access: {
				workspace: "default",
				space: "default",
				actor: { id: "ada", name: "ada" },
				role: "owner",
				as: "person",
			} as const,
			expiresAt,
			freshUntil: "unbounded" as const,
			claims: {},
		}),
	authorizationServers: Effect.succeed([]),
});

/**
 * The development edge, with Messages mounted as it mounts it, behind the same token gate and in
 * front of the same core, but with `budgets`, and what `built` changes of it.
 */
export const edgeWith = (
	budgets: Budgets,
	{ until, core = (real) => real, mounted = true }: Built = {},
): Edge => {
	const edge = createEdge(
		{
			...DEV_PORTS,
			gate: until === undefined ? DEV_PORTS.gate : () => runningOutAt(until),
			budgets: () => budgets,
		},
		mounted
			? [
					messagesMount<DevEnv>({
						cores: (bound) => ({
							of: (workspace, access) => core(DEV_MESSAGES.cores(bound).of(workspace, access)),
						}),
					}),
				]
			: [],
	);

	return async (request) => edge.fetch(request, env, createExecutionContext());
};

/** Settles after `ms`. */
export const pause = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/** What a test closes after it: each client it connected, and each stream it opened. */
const opened = new Set<() => Promise<void>>();

/** Closes every client and stream a test opened. */
export const closeMcp = async () => {
	const closing = [...opened];
	opened.clear();
	await Promise.allSettled(closing.map((close) => close()));
};

/** An MCP client connected to `edge` with `token`, an agent's unless given another. */
export const connect = async ({
	token = TOKENS.ada.agents,
	edge = devEdge,
}: { readonly token?: string; readonly edge?: Edge } = {}) => {
	const client = new Client({ name: "messages-test", version: "1.0.0" });

	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_URL), {
			fetch: (url, init) => edge(new Request(url, init)),
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}),
	);

	opened.add(() => client.close());

	return client;
};

/** A tool's answer, as far as its text goes: its blocks, each with its text, if it has some. */
const decodeBlocks = Schema.decodeUnknownOption(
	Schema.Struct({
		content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
	}),
);

/** The text a tool answered with, its blocks joined. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a tool's answer comes as the SDK's client types it, or as the JSON a raw request read, and is read here by its shape
export const textOf = (result: unknown): string =>
	Option.match(decodeBlocks(result), {
		onNone: () => "",
		onSome: ({ content }) => content.map((block) => block.text ?? "").join("\n"),
	});

/** The refusal a tool answered with: its error's one block of text, read as JSON. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a tool's answer comes as the SDK's client types it, and is read here by its shape
export const refusedIn = (result: unknown): Schema.Json => {
	expect(Predicate.isObject(result) && "isError" in result && result.isError).toBe(true);

	return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(textOf(result));
};

/** A JSON object, as a JSON-RPC message holds them. */
export type JsonObject = { readonly [key: string]: Schema.Json };

/** A JSON-RPC answer, and every message its response streamed, the answer among them. */
export interface Answer {
	readonly status: number;
	readonly result?: JsonObject;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: Schema.Json };
	readonly streamed: ReadonlyArray<JsonObject>;
}

/** How a raw request is sent. */
export interface Sending {
	/** The extensions the request declares in its envelope: none unless given. */
	readonly declare?: ReadonlyArray<string>;
	readonly token?: string;
	readonly edge?: Edge;
	readonly signal?: AbortSignal;
	readonly progressToken?: number;
}

/** The protocol revision a raw request speaks. */
const PROTOCOL = "2026-07-28";

/** The request id every raw request carries. */
const ID = 1;

/**
 * One MCP request to the edge's `/mcp`, sent as a 2026-07-28 client sends it, with its envelope and
 * its standard headers, `Mcp-Name` naming what it names: the task, the resource it reads, or the
 * tool or the event.
 */
export const mcpRequest = (
	method: string,
	params: JsonObject,
	{ declare = [], token = TOKENS.ada.agents, signal, progressToken }: Sending = {},
): Request => {
	const named = params["taskId"] ?? (method === "resources/read" ? params["uri"] : params["name"]);

	const plain = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": PROTOCOL,
		"Mcp-Method": method,
	};

	const envelope = {
		"io.modelcontextprotocol/protocolVersion": PROTOCOL,
		"io.modelcontextprotocol/clientInfo": { name: "messages-test", version: "1.0.0" },
		"io.modelcontextprotocol/clientCapabilities": {
			extensions: Object.fromEntries(declare.map((extension) => [extension, {}])),
		},
	};

	const meta = progressToken === undefined ? envelope : { ...envelope, progressToken };

	const init = {
		method: "POST",
		headers: Predicate.isString(named) ? { ...plain, "Mcp-Name": named } : plain,
		body: JSON.stringify({ jsonrpc: "2.0", id: ID, method, params: { ...params, _meta: meta } }),
	};

	return new Request(MCP_URL, signal === undefined ? init : { ...init, signal });
};

/** Whether a JSON value is an object, as a message's result and params are. */
const isJsonObject = (value: Schema.Json | undefined): value is JsonObject =>
	Predicate.isObject(value) && !Array.isArray(value);

const decodeObject = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

/** The JSON-RPC messages an answer's text holds: one JSON body, or a stream of `data:` lines. */
const messagesIn = (text: string): ReadonlyArray<JsonObject> =>
	text.startsWith("{")
		? [decodeObject(text)]
		: text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => decodeObject(line.slice(5).trim()));

/** The answer among `messages` to the request, as `Answer`. */
const answerIn = (status: number, messages: ReadonlyArray<JsonObject>, text: string): Answer => {
	const answer = messages.find((message) => message["id"] === ID);

	if (answer === undefined) {
		throw new Error(`No answer: HTTP ${status} ${text}`);
	}

	const result = answer["result"];
	const error = answer["error"];
	const answered: Answer = { status, streamed: messages };

	const withResult: Answer = isJsonObject(result) ? { ...answered, result } : answered;

	return Predicate.isObject(error)
		? // SAFETY: a JSON-RPC error is an object of its code, its message and its data.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as the protocol shapes it: a test that reads it says what it holds
			{ ...withResult, error: error as NonNullable<Answer["error"]> }
		: withResult;
};

/** Sends one MCP request, as `mcpRequest` makes it, and reads its whole answer. */
export const rpc = async (
	method: string,
	params: JsonObject,
	sending: Sending = {},
): Promise<Answer> => {
	const response = await (sending.edge ?? devEdge)(mcpRequest(method, params, sending));
	const text = await response.text();

	return answerIn(response.status, messagesIn(text), text);
};

/** A tool call, as `rpc` sends it. */
export const callTool = (name: string, args: JsonObject, sending: Sending = {}) =>
	rpc("tools/call", { name, arguments: args }, sending);

/** A response a test reads as it streams: every message so far, and how it ended, once it has. */
export interface Stream {
	readonly status: number;
	readonly messages: Array<JsonObject>;
	/** The notifications so far of `method`, by their params. */
	readonly notified: (method: string) => ReadonlyArray<JsonObject>;
	/** Waits until `check` holds of the messages so far, failing after `ms`. */
	readonly until: (
		check: (messages: ReadonlyArray<JsonObject>) => boolean,
		ms?: number,
	) => Promise<void>;
	/** Settles once the response has ended, by the server or by `close`. */
	readonly ended: Promise<void>;
	/** Stops reading, as a client that goes away does. */
	readonly close: () => Promise<void>;
}

/** The params of a message, when it has them. */
const paramsOf = (message: JsonObject): JsonObject => {
	const params = message["params"];

	return isJsonObject(params) ? params : {};
};

/**
 * Sends the request `requested` makes, with the signal its client leaves by, and reads its response
 * as it streams, `data:` line by line, for a test to watch while it is open. Closed after the test,
 * if it is still open.
 */
export const streamOf = async (
	requested: (signal: AbortSignal) => Request,
	edge: Edge = devEdge,
): Promise<Stream> => {
	const leaving = new AbortController();
	const response = await edge(requested(leaving.signal));

	const messages: Array<JsonObject> = [];
	const heard = new Set<() => void>();
	const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();

	const hear = () => {
		for (const each of heard) {
			each();
		}
	};

	const read = async () => {
		if (reader === undefined) {
			return;
		}

		let buffered = "";

		try {
			for (;;) {
				// oxlint-disable-next-line no-await-in-loop -- a stream is read a chunk at a time, each after the last
				const { done, value } = await reader.read();

				if (done) {
					break;
				}

				buffered += value;
				const lines = buffered.split("\n");
				buffered = lines.pop() ?? "";
				messages.push(...messagesIn(lines.join("\n")));
				hear();
			}
		} catch {
			// Read no further: the test closed the stream.
		}

		hear();
	};

	const ended = read();

	const close = async () => {
		leaving.abort();
		await reader?.cancel().catch(() => {});
		await ended;
	};

	opened.add(close);

	const stream: Stream = {
		status: response.status,
		messages,
		notified: (method) =>
			messages.flatMap((message) => (message["method"] === method ? [paramsOf(message)] : [])),
		until: (check, ms = 5000) =>
			new Promise<void>((resolve, reject) => {
				const look = () => {
					if (check(messages)) {
						clearTimeout(timer);
						heard.delete(look);
						resolve();
					}
				};

				const timer = setTimeout(() => {
					heard.delete(look);
					reject(new Error(`Not heard in ${ms} ms: ${JSON.stringify(messages)}`));
				}, ms);

				heard.add(look);
				look();
			}),
		ended,
		close,
	};

	return stream;
};

/** Sends one MCP request, as `mcpRequest` makes it, and reads its response as it streams (`streamOf`). */
export const openStream = (method: string, params: JsonObject, sending: Sending = {}) =>
	streamOf((signal) => mcpRequest(method, params, { ...sending, signal }), sending.edge);

/** The protocol revision a 2025-era client speaks. */
const LEGACY = "2025-11-25";

/**
 * One message to the edge's `/mcp` as a 2025-era client sends it, with no envelope: in the session the
 * edge gave the client as it connected, `session`, when it names one, and with an agent's token
 * unless given another.
 */
export const legacyRequest = (
	message: JsonObject,
	{
		session,
		token = TOKENS.ada.agents,
		signal,
	}: { readonly session?: string; readonly token?: string; readonly signal?: AbortSignal } = {},
): Request => {
	const plain = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};

	const init = {
		method: "POST",
		headers:
			session === undefined
				? plain
				: { ...plain, "Mcp-Session-Id": session, "MCP-Protocol-Version": LEGACY },
		body: JSON.stringify(message),
	};

	return new Request(MCP_URL, signal === undefined ? init : { ...init, signal });
};

/**
 * Connects as a 2025-era client does, `initialize` then `notifications/initialized`, and answers the
 * session the edge gave it.
 */
export const legacySession = async (edge: Edge = devEdge): Promise<string> => {
	const initialized = await edge(
		legacyRequest({
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: {
				protocolVersion: LEGACY,
				capabilities: {},
				clientInfo: { name: "messages-test", version: "1.0.0" },
			},
		}),
	);

	const text = await initialized.text();
	const session = initialized.headers.get("Mcp-Session-Id");

	if (session === null) {
		throw new Error(`No session given: HTTP ${initialized.status} ${text}`);
	}

	const notified = await edge(
		legacyRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, { session }),
	);

	await notified.text();

	return session;
};
