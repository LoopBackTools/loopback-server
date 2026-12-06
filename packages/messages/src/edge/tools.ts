import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type {
	AuthInfo,
	RegisteredTool,
	ServerContext,
	StandardSchemaWithJSON,
	ToolCallback,
} from "@modelcontextprotocol/server";
import type { Budgets } from "@loopbacktools/server/edge";
import { Predicate, Result, Schema } from "effect";
import { Page } from "../contract/schema.ts";
import {
	boardsText,
	claimedText,
	pageShown,
	pageText,
	postedText,
	releasedText,
	threadClaimedText,
	waitAnswer,
} from "../domain/text.ts";
import { callName, servingSessions, sessionOf } from "./cancel.ts";
import { attachEvents } from "./events.ts";
import { registerTools } from "./generated/mcp.gen.ts";
import type { ToolCall } from "./generated/mcp.gen.ts";
import { TasksExtension } from "./generated/mcp-runtime.gen.ts";
import type { ToolDeps } from "./generated/mcp-runtime.gen.ts";
import { operations, settle, UndeclaredRefusal } from "./handlers.ts";
import type { MessagesCall } from "./handlers.ts";
import { checkOn, taskStoreFor, WAIT_TASKS, waitOn } from "./waiting.ts";
import type { Departure, TaskCaller } from "./waiting.ts";

/**
 * The Messages MCP server, at /messages/mcp: the contract's five tools, generated from the spec
 * (`registerTools`), each answering in text an agent reads (src/domain/text.ts), as Loopback's own
 * server answers (packages/server/src/edge/mcp/server.ts), and no output schema, since every tool
 * answers in text. A refusal is the tool's error, its text the refusal's JSON, `code` and `message`
 * (`refusalOf`), as an agent parses one; so is a call whose arguments the contract refuses, as
 * `request.invalid`, and a call that failed (`McpRequest.failed`).
 *
 * `wait_for_messages` answers a client that declares the Tasks extension with a task at once, which
 * the client checks with `tasks/get` until it completes, its result then the answer a blocking call
 * would have had (src/edge/waiting.ts); a client that doesn't is held until something reaches the
 * name, or the wait runs out, with progress every lap to a client that asked for it. No
 * `notifications/tasks` are sent: a client's `subscriptions/listen` is acknowledged and closed. A
 * client may follow a board through MCP Events (src/edge/events.ts).
 *
 * A 2025-era client cancels a held wait on a request of its own, and stays: each of its tool calls
 * is named by the session the edge gave it as it connected, and the call's JSON-RPC id, and a cancel
 * in that session is passed on to the core before the SDK answers it (./cancel.ts), which stops the
 * wait before it hands anything over, as Loopback's own server does.
 *
 * Parts are COPIED from @loopbacktools/server 0.8.7, packages/server/src/edge/mcp/server.ts:
 * the tools' input schemas' stand-in (`standInFor`, with `frozen` and `worded`), `progressTo`,
 * `sdkEnded`, `watchingCancel`, and `mcpOf`'s shape. They stay copies until the plumbing both
 * products share is extracted (docs/messages.md, "The order", step 4), which merges them back.
 * Change both or neither.
 */

/** The server's name and version, as it tells a client: Messages names no version of its own yet. */
const SERVER = { name: "loopback-messages", version: "0.0.0" } as const;

/**
 * One `/messages/mcp` request, as the gate let it in: its call, and how a failure is answered, which
 * logs it once under the request's id and throws what an agent reads (`failed` in index.ts).
 */
export interface McpRequest {
	readonly call: MessagesCall;
	readonly failed: (cause: unknown) => never;
	/** The session a 2025-era client names, as the edge gave it when it connected (./cancel.ts). */
	readonly session: string | undefined;
	/**
	 * Aborts once the client cancels the response stream (`watchingCancel`), which a task's check and
	 * a followed board's stream hear as their client gone: neither has an SDK end of its own.
	 */
	readonly streamEnded: AbortSignal;
}

/** How a schema is turned into JSON Schema, and what it is asked with. */
type Converter = StandardSchemaWithJSON["~standard"]["jsonSchema"];

type ConversionOptions = Parameters<Converter["input"]>[0];

/** A schema's JSON Schema, as a converter gives it. */
type Converted = ReturnType<Converter["input"]>;

/** A JSON Schema, and everything in it, frozen: what one reader is handed, the next is too. */
const frozen = <T>(value: T): T => {
	if (Predicate.isObjectOrArray(value) && !Object.isFrozen(value)) {
		Object.freeze(value);

		for (const inner of Object.values(value)) {
			frozen(inner);
		}
	}

	return value;
};

/** A schema's validation, and one thing wrong with what it was given. */
type Validate = StandardSchemaWithJSON["~standard"]["validate"];

type Issue = NonNullable<Awaited<ReturnType<Validate>>["issues"]>[number];

/** One thing wrong with a call's arguments: where, then what. */
const worded = ({ path, message }: Issue): string =>
	path === undefined || path.length === 0
		? message
		: `${path.map((step) => String(Predicate.isObject(step) && "key" in step ? step.key : step)).join(".")}: ${message}`;

/**
 * A refusal as an agent reads it, as a tool error's text: its code and its message as JSON, and when
 * to call again, when it says.
 */
export const refusalText = (refusal: {
	readonly code: string;
	readonly message: string;
	readonly retryAfterSeconds?: number;
}): string => JSON.stringify(refusal);

/**
 * Each tool's input schema's stand-in, by the schema. The generated tools pass the same schema
 * objects to every server, so a stand-in made for the first server serves every server after it in
 * the isolate, and goes when its schema does.
 */
const STAND_INS = new WeakMap<StandardSchemaWithJSON, StandardSchemaWithJSON>();

/**
 * A Standard Schema that is `schema`, the arguments of `tool`, in every way but two, as the server's
 * stand-in is (`standInFor`). Its JSON Schema, for each direction and target, is worked out the first
 * time it is asked for and kept, frozen, where `McpServer` would convert it again on every
 * `tools/list`, on CPU a request is billed for. And arguments it doesn't take are thrown as the
 * refusal an agent reads, `request.invalid`, which the SDK answers as the tool's error, as it is,
 * where issues handed back to it become text of its own with no code in it.
 */
const standInFor = (tool: string, schema: StandardSchemaWithJSON): StandardSchemaWithJSON => {
	const known = STAND_INS.get(schema);

	if (known !== undefined) {
		return known;
	}

	const converted = new Map<string, Converted>();

	const convert =
		(io: keyof Converter) =>
		(options: ConversionOptions): Converted => {
			if (options.libraryOptions !== undefined) {
				return schema["~standard"].jsonSchema[io](options);
			}

			const key = `${io} ${options.target}`;
			let json = converted.get(key);

			if (json === undefined) {
				json = frozen(schema["~standard"].jsonSchema[io](options));
				converted.set(key, json);
			}

			return json;
		};

	const standIn: StandardSchemaWithJSON = {
		"~standard": {
			version: schema["~standard"].version,
			vendor: schema["~standard"].vendor,
			validate: async (value, options) => {
				const checked = await schema["~standard"].validate(value, options);

				if (checked.issues === undefined || checked.issues.length === 0) {
					return checked;
				}

				throw new Error(
					refusalText({
						code: "request.invalid",
						message: `Invalid arguments for tool ${tool}: ${checked.issues.map(worded).join(", ")}`,
					}),
				);
			},
			jsonSchema: { input: convert("input"), output: convert("output") },
		},
	};

	STAND_INS.set(schema, standIn);

	return standIn;
};

/** A tool's registration as `McpServer.registerTool` takes it, with Standard Schemas. */
type ToolConfig<InputArgs, OutputArgs> = Omit<
	Parameters<McpServer["registerTool"]>[1],
	"inputSchema" | "outputSchema"
> & { inputSchema?: InputArgs; outputSchema?: OutputArgs };

/**
 * The MCP server the unit builds for each request, as the SDK requires, which registers each tool's
 * input schema as its stand-in (`standInFor`): converted to JSON Schema once per isolate, and
 * refusing invalid arguments as an agent reads a refusal.
 */
class MessagesMcpServer extends McpServer {
	override registerTool<
		OutputArgs extends StandardSchemaWithJSON,
		InputArgs extends StandardSchemaWithJSON | undefined = undefined,
	>(
		name: string,
		config: ToolConfig<InputArgs, OutputArgs>,
		cb: ToolCallback<InputArgs>,
	): RegisteredTool {
		const schema = config.inputSchema;

		return super.registerTool<OutputArgs, InputArgs>(
			name,
			schema === undefined
				? config
				: // SAFETY: the server reads nothing of a tool's schema but `~standard`, which the stand-in
					// carries in full.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in is not an InputArgs, only its ~standard
					{ ...config, inputSchema: standInFor(name, schema) as InputArgs },
			cb,
		);
	}
}

/**
 * How the core tells a tool call's client it is alive while it waits: a progress notification every
 * lap, to a client that asked for them, which keeps its idle timer from giving up on a long wait.
 */
const progressTo =
	(context: ServerContext) =>
	async (step: number): Promise<void> => {
		const progressToken = context.mcpReq._meta?.progressToken;

		if (progressToken === undefined) {
			return;
		}

		await context.mcpReq.notify({
			method: "notifications/progress",
			params: { progressToken, progress: step, message: "Waiting for what reaches the name" },
		});
	};

/**
 * The SDK's end of a request, as a departure: it aborts the request's signal when it closes it, as
 * it does once the response stream is cancelled.
 */
export const sdkEnded = (context: ServerContext): Departure => ({
	signal: context.mcpReq.signal,
	means: "sdk",
});

/** A tool's answer in text: what its 200 is to an agent. */
const text = (body: string) => ({ status: 200, contentType: "text/plain", body }) as const;

const decodePage = Schema.decodeUnknownSync(Page);

/**
 * A handler that answers a failure through its call's `failed`, as an agent reads it, rather than
 * letting it reach the SDK, which would answer its message, whatever it holds.
 */
const guarded =
	<Input, Answer>(handler: (call: TaskCaller, input: Input) => Promise<Answer>) =>
	async (call: TaskCaller, input: Input): Promise<Answer> => {
		try {
			return await handler(call, input);
		} catch (error) {
			return call.failed(error);
		}
	};

/**
 * The tools' handlers, the same for every server: each is the route's operation (src/edge/handlers.ts),
 * its 200 told in text, and its refusals as they are, which the tool answers as its error, JSON.
 */
const TOOLS = {
	claim: guarded(async (call, input: Parameters<typeof operations.claim>[1]) => {
		const answer = await operations.claim(call, input);

		if (answer.status !== 200) {
			return answer;
		}

		return text("token" in answer.body ? claimedText(answer.body) : threadClaimedText(answer.body));
	}),
	release: guarded(async (call, input: Parameters<typeof operations.release>[1]) => {
		const answer = await operations.release(call, input);

		return answer.status === 200 ? text(releasedText(answer.body, input.thread)) : answer;
	}),
	post_message: guarded(async (call, input: Parameters<typeof operations.post_message>[1]) => {
		const answer = await operations.post_message(call, input);

		return answer.status === 200 ? text(postedText(answer.body)) : answer;
	}),
	read_messages: guarded(async (call, input: Parameters<typeof operations.read_messages>[1]) => {
		const answer = await operations.read_messages(call, input);

		if (answer.status !== 200) {
			return answer;
		}

		if ("boards" in answer.body) {
			return text(boardsText(answer.body));
		}

		const page = decodePage(answer.body);

		return text(pageText(pageShown(page), page));
	}),
	wait_for_messages: guarded(
		async (call, input: Parameters<typeof operations.wait_for_messages>[1]) => {
			const answer = await operations.wait_for_messages(call, input);

			if (answer.status !== 200) {
				return answer;
			}

			const page = decodePage(answer.body);

			return text(waitAnswer(pageShown(page), page));
		},
	),
};

const handlers = () => TOOLS;

/**
 * The server for one request: the contract's five tools, `wait_for_messages` answering with a task
 * where the client declares Tasks, and MCP Events. A task is bound to the caller's person, as the
 * board keeps it: the store calls the core as the request's caller.
 */
const serverFor = (request: McpRequest): McpServer => {
	const server = new MessagesMcpServer(SERVER);
	const { call, failed, session, streamEnded } = request;

	// The tools change only with a release, so a client's `subscriptions/listen` is acknowledged and
	// closed at once. Declared before the first tool: the SDK fills in `listChanged: true` only when it
	// is unset.
	server.server.registerCapabilities({ tools: { listChanged: false } });

	const principal = JSON.stringify([call.workspace, call.caller.space, call.caller.person.id]);
	const streamGone: Departure = { signal: streamEnded, means: "stream" };

	const tasks = new TasksExtension(
		taskStoreFor({ call, failed, check: () => checkOn(call, [streamGone]) }),
		// Each task says how long its board keeps it, as the core answers it (`StartedWait`).
		{ principal: () => principal, defaultTtlMs: null },
	);

	// Before the tools: they are registered to answer with its tasks.
	tasks.attach(server);
	attachEvents(server, { call, failed, streamGone });

	const deps: ToolDeps<TaskCaller, ToolCall> = {
		permits: () => true,
		// A 2025-era client's call is named by its session, for a cancel it sends on a request of its
		// own to reach.
		context: (context) => ({
			...call,
			wait: () =>
				waitOn(
					call,
					progressTo(context),
					[sdkEnded(context)],
					session === undefined ? undefined : callName(session, context.mcpReq.id),
				),
			tasks,
			failed,
		}),
		// Every call has a context: a request without access is turned away before a server is built,
		// so this is never sent.
		noContext: () => ({
			content: [{ type: "text", text: "A bearer token is required." }],
			isError: true,
		}),
		tasks: WAIT_TASKS,
	};

	registerTools(server, handlers, deps);

	return server;
};

/**
 * `response` with its body passed on as it streams, and `ended` aborted once the client cancels it:
 * how a runtime stops a stream to a client that has gone, which the request's signal may not say.
 */
const watchingCancel = (response: Response, ended: AbortController): Response => {
	// SAFETY: a response's body is a byte stream, whose every chunk is a Uint8Array; the platform's
	// types give it as `ReadableStream<any>`.
	const stream = response.body as ReadableStream<Uint8Array> | null;

	if (stream === null) {
		return response;
	}

	const reader = stream.getReader();

	const body = new ReadableStream<Uint8Array>({
		pull: async (controller) => {
			const { done, value } = await reader.read();

			if (done) {
				controller.close();
			} else {
				controller.enqueue(value);
			}
		},
		cancel: async (reason) => {
			ended.abort();
			await reader.cancel(reason);
		},
	});

	return new Response(body, response);
};

/**
 * Tells the core the caller cancelled the call its edge named `named`. The core refuses a cancel
 * nothing: a refusal is a defect, as `UndeclaredRefusal`.
 */
const cancelling = (call: MessagesCall) => async (named: string) => {
	const answer = await settle(call, "cancelCall", call.core.cancelCall(call.caller, named));

	if (Result.isFailure(answer)) {
		throw new UndeclaredRefusal("notifications/cancelled", answer.failure._tag);
	}
};

/**
 * The Messages MCP endpoint, for a deployment's budgets: built once for each environment. Each
 * request is served by a server built for it, and who the gate let in reaches that server through the
 * `authInfo` the SDK passes along untouched. What a 2025-era client says around its calls is heard
 * first (`servingSessions`): a cancel in its session is passed on to the core, and the answer to its
 * `initialize` gives it a session.
 */
export const mcpOf = (budgets: Budgets) => {
	const requests = new WeakMap<AuthInfo, McpRequest>();

	const handler = createMcpHandler(
		(context) => {
			const request = context.authInfo === undefined ? undefined : requests.get(context.authInfo);

			if (request === undefined) {
				throw new Error("An MCP request reached the server without access.");
			}

			return serverFor(request);
		},
		// Always stream, so a long wait starts its response at once and keep-alive frames flow.
		{ responseMode: "sse", keepAliveMs: budgets.keepAliveMs },
	);

	return async (
		request: Request,
		call: MessagesCall,
		{
			failed,
			requestId,
		}: { readonly failed: (cause: unknown) => never; readonly requestId: string },
	): Promise<Response> => {
		const authInfo: AuthInfo = { token: "", clientId: call.caller.person.id, scopes: [] };
		const ended = new AbortController();
		const session = sessionOf(request);

		requests.set(authInfo, { call, failed, session, streamEnded: ended.signal });

		const response = await servingSessions(
			request,
			{ session, cancel: cancelling(call), requestId },
			() => handler.fetch(request, { authInfo }),
		);

		return watchingCancel(response, ended);
	};
};
