import {
	type AuthInfo,
	createMcpHandler,
	McpServer,
	type RegisteredTool,
	type ServerContext,
	type StandardSchemaWithJSON,
	type ToolCallback,
} from "@modelcontextprotocol/server";
import { Effect } from "effect";
import { z } from "zod";
import type { CoreRpc } from "../../rpc.ts";
import { AGENT_OPERATIONS, type AgentCaller, coreOnFirstUse } from "../agent.ts";
import type { Budgets } from "../budgets.ts";
import type { EdgeCall } from "../call.ts";
import { registerTools, type ToolCall } from "../generated/mcp.gen.ts";
import { type ToolDeps, TasksExtension } from "../generated/mcp-runtime.gen.ts";
import { INSTRUCTIONS } from "../instructions.ts";
import type { Access, Refusal } from "../ports.ts";
import { edgeRuntime, incident, notConfigured, retryLater } from "../run.ts";
import { type Departure, waitOn } from "../wait.ts";
import { VERSION } from "../generated/version.gen.ts";
import { TASK_POLICY, taskStoreFor } from "./tasks.ts";

/** How a schema is turned into JSON Schema, and what it is asked with. */
type Converter = StandardSchemaWithJSON["~standard"]["jsonSchema"];
type ConversionOptions = Parameters<Converter["input"]>[0];

/** A JSON Schema, and everything in it, frozen: what one reader is handed, the next is too. */
const frozen = <T>(value: T): T => {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) frozen(inner);
	}
	return value;
};

/**
 * Each schema's stand-in, by the schema it stands in for. The generated tools pass the same schema
 * objects to every server, so a stand-in made for the first server serves every server after it in
 * the isolate, and goes when its schema does.
 */
const STAND_INS = new WeakMap<StandardSchemaWithJSON, StandardSchemaWithJSON>();

/** Whether the server would convert `schema` through its own `~standard.jsonSchema`. */
const convertible = (schema: unknown): schema is StandardSchemaWithJSON => {
	if (schema === null || (typeof schema !== "object" && typeof schema !== "function")) {
		return false;
	}
	if (!("~standard" in schema)) return false;
	const standard = schema["~standard"];
	return (
		typeof standard === "object" &&
		standard !== null &&
		"validate" in standard &&
		typeof standard.validate === "function" &&
		"jsonSchema" in standard &&
		typeof standard.jsonSchema === "object" &&
		standard.jsonSchema !== null
	);
};

/**
 * A Standard Schema that is `schema` in every way but one: its JSON Schema, for each direction and
 * target, is worked out the first time it is asked for and kept, frozen. Validation is the schema's
 * own, and so are its vendor and version. Options other than the target, which the SDK never
 * passes, go straight to the schema, since what they change can't be told apart here.
 *
 * Anything else the server is handed, such as a raw shape of fields or a schema that can't give its
 * own JSON Schema, is left as it is, for the server to wrap, convert or refuse as it always has.
 */
const standInFor = <S extends StandardSchemaWithJSON | undefined>(schema: S): S => {
	if (!convertible(schema)) return schema;
	const known = STAND_INS.get(schema);
	// The stand-in for an `S` is made only here, from that `S`.
	if (known !== undefined) return known as S;
	const converted = new Map<string, Record<string, unknown>>();
	const convert =
		(io: keyof Converter) =>
		(options: ConversionOptions): Record<string, unknown> => {
			if (options.libraryOptions !== undefined) return schema["~standard"].jsonSchema[io](options);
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
			validate: (value, options) => schema["~standard"].validate(value, options),
			jsonSchema: { input: convert("input"), output: convert("output") },
		},
	};
	STAND_INS.set(schema, standIn);
	// The server reads nothing of a tool's schema but `~standard`, which the stand-in carries in full.
	return standIn as S;
};

/** A tool's registration as `McpServer.registerTool` takes it: the SDK's own, with Standard Schemas. */
type ToolConfig<InputArgs, OutputArgs> = Omit<
	Parameters<McpServer["registerTool"]>[1],
	"inputSchema" | "outputSchema"
> & { inputSchema?: InputArgs; outputSchema?: OutputArgs };

/**
 * The MCP server the edge builds for each request, as the SDK requires, which converts each tool's
 * schemas to JSON Schema once per isolate rather than once per request.
 *
 * `McpServer` converts a tool's input and output schemas each time it lists them, and keeps the
 * result only for the life of the server, which here is one request: every `tools/list` would
 * convert all seven tools' schemas again, on CPU a request is billed for. So each schema is
 * registered as its stand-in, which converts once and keeps the result for every server after.
 *
 * The tool emitter should do this itself: work out each tool schema's JSON Schema once per module
 * and keep it. When the emitted schemas carry their own, this override is deleted, and the edge
 * builds a plain `McpServer`.
 */
export class LoopbackMcpServer extends McpServer {
	override registerTool<
		OutputArgs extends StandardSchemaWithJSON,
		InputArgs extends StandardSchemaWithJSON | undefined = undefined,
	>(
		name: string,
		config: ToolConfig<InputArgs, OutputArgs>,
		cb: ToolCallback<InputArgs>,
	): RegisteredTool {
		return super.registerTool<OutputArgs, InputArgs>(
			name,
			{
				...config,
				...(config.inputSchema === undefined
					? {}
					: { inputSchema: standInFor(config.inputSchema) }),
				...(config.outputSchema === undefined
					? {}
					: { outputSchema: standInFor(config.outputSchema) }),
			},
			cb,
		);
	}
}

/**
 * One `/mcp` request, as the gate let it in: its call, its workspace's core, reached the first time
 * anything serving the request needs it, and why the deployment turned its caller away, from all or
 * from new asks, if it did. The call was built from the request the edge received, so its `signal`
 * is the runtime's. The SDK serves the server a request of its own, a clone on the 2025 era, and
 * gives each call a signal of its own, which follows the runtime's only as the SDK wires it, and
 * also aborts when the call's response stream is cancelled.
 *
 * A client of the 2025 era names the session the edge gave it as it connected, on every request
 * after (`session`), and its tool calls are named by it (`callName`).
 */
interface McpRequest {
	readonly call: EdgeCall & { readonly access: Access };
	readonly core: () => Promise<CoreRpc>;
	readonly refused: Refusal | undefined;
	readonly session: string | undefined;
}

const clientInfoSchema = z.object({ name: z.string(), version: z.string().optional() });

/** The MCP client that sent this request, when the request says. */
const clientOf = (context: ServerContext): string | undefined => {
	const envelope: Record<string, unknown> = context.mcpReq.envelope ?? {};
	const meta: Record<string, unknown> = context.mcpReq._meta ?? {};
	const parsed = clientInfoSchema.safeParse(
		envelope["io.modelcontextprotocol/clientInfo"] ?? meta["io.modelcontextprotocol/clientInfo"],
	);
	if (!parsed.success) return undefined;
	return parsed.data.version === undefined
		? parsed.data.name
		: `${parsed.data.name} ${parsed.data.version}`;
};

/**
 * How the core tells a tool call's client it is alive while it waits: a progress notification every
 * lap, to a client that asked for them, which keeps its idle timer from giving up on a long wait.
 */
const progressTo =
	(context: ServerContext) =>
	async (step: number): Promise<void> => {
		const progressToken = context.mcpReq._meta?.progressToken;
		if (progressToken === undefined) return;
		await context.mcpReq.notify({
			method: "notifications/progress",
			params: { progressToken, progress: step, message: "Waiting for the person to reply" },
		});
	};

/**
 * A call that failed tells the agent what to do when a setting is the cause, or when the workspace's
 * core is being made or updated and calling again is safe; otherwise only the incident to quote,
 * logged under the request's id: never Loopback's internals.
 */
const failedFor =
	(requestId: string) =>
	(error: unknown): never => {
		const told = notConfigured(error) ?? retryLater(error);
		throw new Error(told === undefined ? incident(error, requestId) : told.message);
	};

/**
 * The SDK's end of a tool call, as a departure: it aborts the call's signal when it closes the call,
 * as it does once the response stream is cancelled, which is how a runtime stops streaming to a
 * client that has gone without touching the request's signal. A cancellation sent on another request
 * never reaches a server built for one request, so while the call waits, nothing else aborts it.
 */
const sdkEnded = (context: ServerContext): Departure => ({
	signal: context.mcpReq.signal,
	means: "the MCP SDK ended its call, as it does once the response stream is cancelled",
});

/**
 * The name of a 2025-era client's request `id` in its `session`, as the edge names a tool call's wait
 * and its client's cancel names the call: unique for the client, since a session is one connection's,
 * and the client numbers its requests in it. JSON, so no session and id can name another pair.
 */
const callName = (session: string, id: unknown): string => JSON.stringify([session, id]);

/**
 * One tool call, from the request it came in and what the client said with it. Its wait hears the
 * caller has gone from either signal: the request the edge received, and the SDK's for the call. The
 * request's catches a client gone before the SDK listens for it, and the SDK's a response stream
 * cancelled while the request's stays quiet. A 2025-era client cancels a call without leaving, on
 * a request of its own, so its call's wait is named by the client's session, for that cancel to
 * reach. It ends before the caller's credential does.
 */
const agentOf = (request: McpRequest, context: ServerContext, budgets: Budgets): AgentCaller => {
	const { call, core, session } = request;
	const client = clientOf(context);
	return {
		access: call.access,
		caller: call.caller,
		core,
		origin: call.origin,
		inbox: call.inbox,
		...(client === undefined ? {} : { client }),
		wait: waitOn(
			{ signal: call.signal, budgets, expiresAt: call.expiresAt },
			progressTo(context),
			[sdkEnded(context)],
			session === undefined ? undefined : callName(session, context.mcpReq.id),
		),
		failed: failedFor(call.requestId),
	};
};

/** The tools' handlers, the same object for every server: each call brings its caller. */
const handlers = () => AGENT_OPERATIONS;

/**
 * How a call that would open a new ask is answered for a caller refused new asks: with the refusal's
 * message, thrown from its handler and answered as the tool error a thrown message is, exactly that
 * text.
 */
const refusingWith = (refused: Refusal) => (): never => {
	throw new Error(refused.message);
};

/**
 * The task policy for a caller refused new asks: the same tools answer with tasks, so they are
 * listed as they are to any caller, but every call is answered inline, by its handler, which asks
 * the core only to continue. A task would open the ask before any handler ran, and a blocking call
 * that rejoins its ask brings the reply all the same.
 */
const INLINE: typeof TASK_POLICY = { ...TASK_POLICY, decide: () => "inline" };

/**
 * The server for one request: the contract's agent operations, as the tools generated from it. The
 * gate has let the caller in, and every tool is open to everyone it lets in.
 *
 * A request that declares the Tasks extension has its asks answered as tasks. The extension is made
 * for each request, over a store that calls the request's core as the request's caller, so a task is
 * bound to the space the caller's token opened: its principal names the workspace and the space.
 *
 * A caller the deployment turned away is served the same server, so its agent connects, lists the
 * same tools and follows the tasks it opened before. A refusal of all answers each valid tool call
 * with the refusal's message, exactly, before its handler or the task policy runs, so it opens no
 * ask and reaches no core. A refusal of new asks is answered so only by a call that would open a
 * new ask, which its handler learns from the core, asked only to continue, and never as a task:
 * a call that rejoins its ask, or revises a review the person asked changes on, and every other
 * tool, are served as for any caller, so a conversation already started carries on. The message is
 * the deployment's own words for the person, not a failure, so it is passed on as it is.
 */
const serverFor = (request: McpRequest, budgets: Budgets): McpServer => {
	const server = new LoopbackMcpServer(
		{ name: "loopback", version: VERSION },
		{ instructions: INSTRUCTIONS },
	);
	// Loopback's tools never change, and it publishes nothing else, so a client's
	// `subscriptions/listen` is acknowledged and closed at once rather than held open for hours.
	// Declared before the first tool: the SDK fills in `listChanged: true` only when it is unset.
	server.server.registerCapabilities({ tools: { listChanged: false } });
	const { call, core, refused } = request;
	const principal = JSON.stringify([call.access.workspace, call.access.space]);
	const tasks = new TasksExtension(
		taskStoreFor({ caller: call.caller, core, failed: failedFor(call.requestId) }),
		// The core keeps a task as long as its ask, which is until the space is erased.
		{ principal: () => principal, defaultTtlMs: null },
	);
	// Before the tools: they are registered to answer with its tasks.
	tasks.attach(server);
	const newAsks = refused?.kind === "new asks" ? refused : undefined;
	const refusedAll = refused !== undefined && newAsks === undefined;
	const deps: ToolDeps<AgentCaller & { readonly tasks: TasksExtension }, ToolCall> = {
		permits: () => true,
		context: (context) => {
			if (refusedAll) return null;
			const agent = { ...agentOf(request, context, budgets), tasks };
			return newAsks === undefined ? agent : { ...agent, refuseNewAsk: refusingWith(newAsks) };
		},
		// Only the calls of a caller refused all are answered here. A request without access is
		// turned away before a server is built, so the fallback text below is never sent.
		noContext: () => ({
			content: [{ type: "text", text: refused?.message ?? "A bearer token is required." }],
			isError: true,
		}),
		tasks: newAsks === undefined ? TASK_POLICY : INLINE,
	};
	registerTools(server, handlers, deps);
	return server;
};

/** The header a 2025-era client names its session by, as the edge gave it when it connected. */
const SESSION_HEADER = "Mcp-Session-Id";

/**
 * The session a request names, when it names one a session can be: visible ASCII, as the protocol
 * says, and no longer than a session the edge gives. Any other is no session.
 */
const sessionOf = (request: Request): string | undefined => {
	const named = request.headers.get(SESSION_HEADER);
	return named !== null && /^[\x21-\x7e]{1,128}$/.test(named) ? named : undefined;
};

/**
 * The largest body the edge reads ahead of the SDK, to find what the protocol's plumbing says in it:
 * an `initialize`, or a cancel. Both are a few hundred bytes. The SDK reads every body itself.
 */
const PEEK_BYTES = 64 * 1024;

/** The text of what is left in `reader`, after `read` bytes of it, or none once it passes `PEEK_BYTES`. */
const textUpTo = async (
	reader: ReadableStreamDefaultReader<Uint8Array>,
	decoder: TextDecoder,
	read = 0,
	text = "",
): Promise<string | undefined> => {
	const { done, value } = await reader.read();
	if (done) return text + decoder.decode();
	if (read + value.byteLength > PEEK_BYTES) {
		await reader.cancel();
		return undefined;
	}
	const more = decoder.decode(value, { stream: true });
	return textUpTo(reader, decoder, read + value.byteLength, text + more);
};

/**
 * The JSON-RPC messages a POST carries, read from a copy of its body, or none when the body is
 * longer than `PEEK_BYTES` or isn't JSON: the SDK reads the request itself, and answers either.
 */
const messagesIn = async (request: Request): Promise<readonly Record<string, unknown>[]> => {
	if (request.method.toUpperCase() !== "POST" || request.body === null) return [];
	const reader = request.clone().body?.getReader();
	if (reader === undefined) return [];
	const text = await textUpTo(reader, new TextDecoder());
	if (text === undefined) return [];
	try {
		const body: unknown = JSON.parse(text);
		const messages = Array.isArray(body) ? body : [body];
		return messages.filter(
			(message): message is Record<string, unknown> =>
				typeof message === "object" && message !== null,
		);
	} catch {
		return [];
	}
};

/** The requests a 2025-era client's `notifications/cancelled` cancel, by their JSON-RPC ids. */
const cancelledIn = (messages: readonly Record<string, unknown>[]): readonly unknown[] =>
	messages.flatMap((message) => {
		if (message["method"] !== "notifications/cancelled" || "id" in message) return [];
		const params = message["params"];
		const id =
			typeof params === "object" && params !== null ? Reflect.get(params, "requestId") : undefined;
		return typeof id === "string" || typeof id === "number" ? [id] : [];
	});

/**
 * Tells the core that a 2025-era client cancelled its tool calls `ids` in `session`: their waits
 * stop, and a reply already handed to one goes back for the retry. The client stays connected and
 * goes on reading each call's stream, so nothing else tells the edge, and the cancel reaches a
 * server built for its own request, never the call's. A core that can't be told is logged, and the
 * request is answered as ever: the call then goes on waiting, as before cancels were heard.
 */
const tellCancelled = async (request: McpRequest, ids: readonly unknown[]) => {
	const { call, session } = request;
	if (session === undefined) return;
	await Promise.all(
		ids.map(async (id) => {
			try {
				await (await request.core()).cancelCall(call.caller, callName(session, id));
			} catch (error) {
				await edgeRuntime.runPromise(
					Effect.logWarning(
						`A cancelled MCP call wasn't passed on to the core: ${error instanceof Error ? error.message : String(error)}`,
					).pipe(Effect.annotateLogs({ requestId: call.requestId })),
				);
			}
		}),
	);
};

/** Whether the messages a request carries open a 2025-era connection: an `initialize`. */
const connects = (messages: readonly Record<string, unknown>[]): boolean =>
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

/**
 * The MCP endpoint, for a deployment's budgets: built once for each environment, by the deployment
 * that environment reads as. Each request is served by a server built for it, and who the gate let
 * in, and why the deployment turned them away if it did, reach that server through the `authInfo`
 * the SDK passes along untouched. The workspace's core is reached only by a tool call that needs it,
 * so an agent connects and lists its tools while its core is being made or updated, and a call that
 * needs the core is told to try again.
 */
export const makeMcp = (budgets: Budgets) => {
	const requests = new WeakMap<AuthInfo, McpRequest>();
	const handler = createMcpHandler(
		(context) => {
			const request = context.authInfo === undefined ? undefined : requests.get(context.authInfo);
			if (request === undefined) {
				throw new Error("An MCP request reached the server without access.");
			}
			return serverFor(request, budgets);
		},
		// Always stream, so a long wait starts its response at once and keep-alive frames flow.
		{ responseMode: "sse", keepAliveMs: budgets.keepAliveMs },
	);
	// `call` is `request`'s, built from the request as the runtime handed it to the edge.
	return async (
		request: Request,
		call: EdgeCall & { readonly access: Access },
		refused: Refusal | undefined,
	): Promise<Response> => {
		const authInfo: AuthInfo = { token: "", clientId: call.access.actor.id, scopes: [] };
		const served: McpRequest = {
			call,
			core: coreOnFirstUse(() => call.core(call.access.workspace)),
			refused,
			session: sessionOf(request),
		};
		requests.set(authInfo, served);
		const messages = await messagesIn(request);
		// A caller refused all has no call waiting, and reaches no core.
		if (refused === undefined || refused.kind === "new asks") {
			await tellCancelled(served, cancelledIn(messages));
		}
		const response = await handler.fetch(request, { authInfo });
		return connects(messages) && response.ok ? withSession(response) : response;
	};
};
