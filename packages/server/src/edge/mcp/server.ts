import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type {
	AuthInfo,
	CallToolResult,
	MetaObject,
	RegisteredTool,
	ServerContext,
	StandardSchemaWithJSON,
	ToolCallback,
} from "@modelcontextprotocol/server";
import { agentRefusal, narrowListing } from "@loopbacktools/contract";
import type { Refused } from "@loopbacktools/contract";
import { z } from "zod";
import { Predicate } from "effect";
import type { CoreRpc } from "../../rpc.ts";
import { AGENT_OPERATIONS, CODEX_NO_DECISION, coreOnFirstUse, hookText } from "../agent.ts";
import type { AgentCaller, Terminal } from "../agent.ts";
import type { Budgets } from "../budgets.ts";
import type { EdgeCall } from "../call.ts";
import { registerTools } from "../generated/mcp.gen.ts";
import type { ToolCall, Tools } from "../generated/mcp.gen.ts";
import { TasksExtension } from "../generated/mcp-runtime.gen.ts";
import type { ToolDeps } from "../generated/mcp-runtime.gen.ts";
import { INSTRUCTIONS } from "../instructions.ts";
import type { Access, Refusal } from "../ports.ts";
import {
	HIDDEN,
	HIDDEN_OPERATIONS,
	HOOK_OPERATIONS,
	isHookOperation,
	QUIET_OPERATIONS,
	versionRefused,
} from "../plugin.ts";
import { RETRY_AFTER_SECONDS } from "../problems.ts";
import {
	edgeRuntime,
	incident,
	logUnhandled,
	logUnsaid,
	notConfigured,
	retryLater,
	run,
} from "../run.ts";
import { checkOn, waitOn } from "../wait.ts";
import type { Departure } from "../wait.ts";
import { VERSION } from "../../log/generated/version.gen.ts";
import { callName, servingSessions, sessionOf } from "./cancel.ts";
import { skills } from "./skills.ts";
import type { Skills } from "./skills.ts";
import { TASK_POLICY, taskStoreFor } from "./tasks.ts";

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

/**
 * Each schema's stand-in, by the schema it stands in for. The generated tools pass the same schema
 * objects to every server, so a stand-in made for the first server serves every server after it in
 * the isolate, and goes when its schema does.
 */
const STAND_INS = new WeakMap<StandardSchemaWithJSON, StandardSchemaWithJSON>();

/** Whether the server would convert `schema` through its own `~standard.jsonSchema`. */
const convertible = <S>(schema: S): schema is S & StandardSchemaWithJSON => {
	if (!Predicate.isObjectKeyword(schema)) {
		return false;
	}

	if (!("~standard" in schema)) {
		return false;
	}

	const standard = schema["~standard"];

	return (
		Predicate.isObjectOrArray(standard) &&
		"validate" in standard &&
		Predicate.isFunction(standard.validate) &&
		"jsonSchema" in standard &&
		Predicate.isObjectOrArray(standard.jsonSchema)
	);
};

/** A schema's validation, and one thing wrong with what it was given. */
type Validate = StandardSchemaWithJSON["~standard"]["validate"];

type Issue = NonNullable<Awaited<ReturnType<Validate>>["issues"]>[number];

/** One thing wrong with a call's arguments, as the SDK words it: where, then what. */
const worded = ({ path, message }: Issue): string =>
	path === undefined || path.length === 0
		? message
		: `${path.map((step) => String(Predicate.isObject(step) && "key" in step ? step.key : step)).join(".")}: ${message}`;

/** The version of the plugin's calls a call names, before anything of it is checked. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a call's arguments, of any kind a client sends, and no declared type takes every one
const versionOf = <Value>(value: Value) =>
	Predicate.isObject(value) && "v" in value ? value.v : undefined;

/**
 * Whether a call names the prompt it is a try of, before anything of it is checked. Only the plugin's
 * mod names one, and reads what it is answered.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a call's arguments, of any kind a client sends, and no declared type takes every one
const namesPrompt = <Value>(value: Value) => Predicate.isObject(value) && "promptId" in value;

/**
 * What marks the arguments a refused call of the plugin's is handed on with, in place of its own, so
 * its handler answers it nothing (`quietly`): the hook that made it is never answered an error, which
 * Claude Code would show, or drop, and its own prompt decides. No call's arguments can hold it.
 */
const REFUSED: unique symbol = Symbol("refused");

/**
 * What marks a refused call of the Codex plugin's Stop beside `REFUSED`: it is answered exactly `{}`,
 * as Codex reads any other answer of a Stop hook, the empty text's aside, as a hook that failed.
 */
const CODEX_STOP: unique symbol = Symbol("codex stop");

/**
 * What a tool's arguments are checked by: its schema's own validation, but that what it refuses is
 * thrown as the refusal an agent reads (`agentRefusal`), in the SDK's words. The SDK answers a thrown
 * error's message, as it is, as the tool's error, where issues handed back to it would become text of
 * its own, with no code in it.
 *
 * A call of the plugin's that names a version this server doesn't serve is refused before its other
 * arguments are read, which may be a later version's. A refused call of a hook's is none (`quiet`):
 * one of a tool a settings hook calls (`QUIET_OPERATIONS`), unless it names its prompt (`promptId`),
 * as only the mod's does, which reads the refusal; and those of its mod's own, `terminal_answered` and
 * `session_project`, that name no version, as from a plugin before versions, whose hook Claude Code
 * shows an error of. The mod's calls, which name theirs, read the refusal.
 */
const refusingInvalid =
	(tool: string, validate: Validate): Validate =>
	async (value, options) => {
		const v = versionOf(value);

		const refuse = (refused: Refused) => {
			const codexStop =
				tool === "terminal_answered" && Predicate.isObject(value) && value["client"] === "codex";

			if (codexStop) {
				return { value: { [REFUSED]: true, [CODEX_STOP]: true } };
			}

			const quiet = QUIET_OPERATIONS.includes(tool) ? !namesPrompt(value) : v === undefined;

			if (isHookOperation(tool) && quiet) {
				return { value: { [REFUSED]: true } };
			}

			throw new Error(agentRefusal(refused));
		};

		const unserved = isHookOperation(tool) ? versionRefused(v) : undefined;

		if (unserved !== undefined) {
			return refuse(unserved);
		}

		const checked = await validate(value, options);

		return checked.issues === undefined || checked.issues.length === 0
			? checked
			: refuse({
					code: "request.invalid",
					message: `Input validation error: Invalid arguments for tool ${tool}: ${checked.issues.map(worded).join(", ")}`,
				});
	};

/**
 * A Standard Schema that is `schema`, the arguments of `tool`, in every way but two. Its JSON Schema,
 * for each direction and target, is worked out the first time it is asked for and kept, frozen, and
 * arguments it doesn't take are refused as an agent reads a refusal (`refusingInvalid`). Its vendor
 * and version are the schema's own. Options other than the target, which the SDK never passes, go
 * straight to the schema, since what they change can't be told apart here. A schema is one tool's
 * alone, as the tools are generated.
 *
 * Anything else the server is handed, such as a raw shape of fields or a schema that can't give its
 * own JSON Schema, is left as it is, for the server to wrap, convert or refuse as it always has.
 */
const standInFor = <S extends StandardSchemaWithJSON | undefined>(tool: string, schema: S): S => {
	if (!convertible(schema)) {
		return schema;
	}

	const known = STAND_INS.get(schema);

	if (known !== undefined) {
		// SAFETY: the stand-in for an `S` is made only here, from that `S`, and the server reads
		// nothing of a tool's schema but `~standard`, which the stand-in carries in full.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in is not an S, only its ~standard; handing the server the schema itself would work out its JSON Schema again on every list, which the stand-in is there to stop
		return known as S;
	}

	const converted = new Map<string, Converted>();

	// What a tool lists of its input is narrowed (`narrowListing`): a diagram's syntax is Mermaid
	// alone. What validates the arguments is the schema itself, which still takes dot.
	const listed = (io: keyof Converter, options: ConversionOptions): Converted => {
		const json = schema["~standard"].jsonSchema[io](options);

		if (io !== "input") {
			return json;
		}

		const narrowed = narrowListing(json);

		if (!Predicate.isObject(narrowed)) {
			throw new TypeError(`The JSON Schema of ${tool}'s input is not an object.`);
		}

		return narrowed;
	};

	const convert =
		(io: keyof Converter) =>
		(options: ConversionOptions): Converted => {
			if (options.libraryOptions !== undefined) {
				return listed(io, options);
			}

			const key = `${io} ${options.target}`;
			let json = converted.get(key);

			if (json === undefined) {
				json = frozen(listed(io, options));
				converted.set(key, json);
			}

			return json;
		};

	const standIn: StandardSchemaWithJSON = {
		"~standard": {
			version: schema["~standard"].version,
			vendor: schema["~standard"].vendor,
			validate: refusingInvalid(tool, (value, options) =>
				schema["~standard"].validate(value, options),
			),
			jsonSchema: { input: convert("input"), output: convert("output") },
		},
	};

	STAND_INS.set(schema, standIn);

	// SAFETY: the server reads nothing of a tool's schema but `~standard`, which the stand-in carries
	// in full.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in is not an S, only its ~standard; handing the server the schema itself would work out its JSON Schema again on every list, which the stand-in is there to stop
	return standIn as S;
};

/** A tool's registration as `McpServer.registerTool` takes it: the SDK's own, with Standard Schemas. */
type ToolConfig<InputArgs, OutputArgs> = Omit<
	Parameters<McpServer["registerTool"]>[1],
	"inputSchema" | "outputSchema"
> & { inputSchema?: InputArgs; outputSchema?: OutputArgs };

/** What a call handed back to Codex's own prompt is (`codexDeciding`), beside its `{}`. */
const UNDECIDED = { outcome: "undecided" } as const;

/**
 * `ask_permission`'s answers, with the one Codex reads as no decision, exactly `{}`, named `undecided`
 * beside it in `structuredContent`, which Codex reads past. Only a call of Codex's plugin is answered
 * `{}`: Claude Code's no decision is no text. The tool declares no output schema, so every other answer
 * stays text alone, as Claude Code's hook reads it.
 */
const namingUndecided = <InputArgs extends StandardSchemaWithJSON | undefined>(
	cb: ToolCallback<InputArgs>,
): ToolCallback<InputArgs> =>
	// SAFETY: the wrapper takes the arguments the SDK gives a tool's callback and answers what the callback
	// answered, its text alone or with `structuredContent`, which every tool answer may carry.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK's callback type is a union of its two shapes, which a wrapper of the same arguments and answer is one of
	(async (...given: Parameters<ToolCallback<InputArgs>>) => {
		// SAFETY: a tool's callback answers a `CallToolResult`, whichever of the SDK's two shapes it has.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK's callback type is a union of its two shapes; this calls whichever it is with what it was given
		const result = await (cb as (...args: typeof given) => Promise<CallToolResult>)(...given);
		const [only] = result.content;

		return result.isError !== true &&
			result.content.length === 1 &&
			only?.type === "text" &&
			only.text === "{}"
			? { ...result, structuredContent: UNDECIDED }
			: result;
	}) as ToolCallback<InputArgs>;

/**
 * The MCP server the edge builds for each request, as the SDK requires, which converts each tool's
 * schemas to JSON Schema once per isolate rather than once per request, and serves only the tools
 * the deployment has what they need for.
 *
 * `McpServer` converts a tool's schemas each time it lists them, and keeps the result only for the
 * life of the server, which here is one request: every `tools/list` would convert every tool's
 * schema again, on CPU a request is billed for. So each schema, a tool's input and the output
 * `submit_feedback` publishes for its receipt, is registered as its stand-in, which converts once and
 * keeps the result for every server after. Every other tool answers in text, and publishes none.
 *
 * A tool named in `withheld` is registered, as the generated tools register every one, and removed
 * at once, through the SDK's own `RegisteredTool.remove`: it isn't listed, and a call to it is
 * answered as a call to a tool there is none of. `submit_feedback` is, on a deployment with no
 * feedback sink, and so are the plugin's tools, for a client that is a website.
 *
 * The tool emitter should convert once itself: work out each tool schema's JSON Schema once per
 * module and keep it. When the emitted schemas carry their own, the stand-ins are deleted.
 */
export class LoopbackMcpServer extends McpServer {
	readonly #withheld: ReadonlyArray<string>;

	readonly #hidesHooks: boolean;

	/**
	 * `hidesHooks` keeps every one of the plugin's hook tools from the model (`HIDDEN`), for a client
	 * whose hooks still call a hidden tool, as Codex's do. It hides, and protects nothing: the client
	 * says who it is. Claude Code's mod can't call a hidden tool, so its listing hides only what its
	 * settings hooks alone call (`HIDDEN_OPERATIONS`).
	 */
	constructor(
		serverInfo: ConstructorParameters<typeof McpServer>[0],
		options?: ConstructorParameters<typeof McpServer>[1],
		withheld: ReadonlyArray<string> = [],
		hidesHooks = false,
	) {
		super(serverInfo, options);
		this.#withheld = withheld;
		this.#hidesHooks = hidesHooks;
	}

	override registerTool<
		OutputArgs extends StandardSchemaWithJSON,
		InputArgs extends StandardSchemaWithJSON | undefined = undefined,
	>(
		name: string,
		config: ToolConfig<InputArgs, OutputArgs>,
		cb: ToolCallback<InputArgs>,
	): RegisteredTool {
		const listed =
			HIDDEN_OPERATIONS.includes(name) || (this.#hidesHooks && isHookOperation(name))
				? { ...config, _meta: { ...config._meta, ...HIDDEN } }
				: { ...config };

		const withInput =
			config.inputSchema === undefined
				? listed
				: { ...listed, inputSchema: standInFor(name, config.inputSchema) };

		const tool = super.registerTool<OutputArgs, InputArgs>(
			name,
			config.outputSchema === undefined
				? withInput
				: { ...withInput, outputSchema: standInFor(name, config.outputSchema) },
			name === "ask_permission" ? namingUndecided(cb) : cb,
		);

		if (this.#withheld.includes(name)) {
			tool.remove();
		}

		return tool;
	}
}

/**
 * What a `/mcp` request's call holds beside every route's: the access the gate let it in with, and
 * whether its client is a website's (`Admitted.website`), which is listed none of the plugin's tools.
 */
type McpCall = EdgeCall & { readonly access: Access; readonly website: boolean };

/**
 * One `/mcp` request, as the gate let it in: its call, its workspace's core, reached the first time
 * anything serving the request needs it, and why the deployment turned its caller away, from all or
 * from new asks, if it did. The call was built from the request the edge received, so its `signal`
 * is the runtime's. The SDK serves the server a request of its own, a clone on the 2025 era, and
 * gives each call a signal of its own, which follows the runtime's only as the SDK wires it, and
 * also aborts when the call's response stream is cancelled.
 *
 * A client of the 2025 era names the session the edge gave it as it connected, on every request
 * after (`session`), and its tool calls are named by it (`callName`, in `./cancel.ts`). The skills
 * are the isolate's one catalog (`./skills.ts`), loaded before the request is served.
 */
interface McpRequest {
	readonly call: McpCall;
	readonly core: () => Promise<CoreRpc>;
	readonly refused: Refusal | undefined;
	readonly session: string | undefined;
	readonly skills: Skills;
	/**
	 * Aborts once the client cancels the response stream (`streaming`), which a task's check
	 * hears as its client gone: `tasks/get` reaches the task store with no SDK end of its own.
	 */
	readonly streamEnded: AbortSignal;
	/** The client's `User-Agent`, where Codex's MCP client says its version (`codexVersion`). */
	readonly userAgent: string | undefined;
	/** Writes a message of the server's own on the response stream (`streaming`), between the SDK's. */
	readonly outlet: Outlet;
}

/**
 * Where the edge writes messages of its own on a call's response stream, beside the SDK's: a box in the
 * client's terminal (`elicitation/create`) and its withdrawal (`notifications/cancelled`). The SDK
 * writes each message as one whole SSE event, so one of the edge's never lands inside one of its.
 */
interface Outlet {
	readonly send: (message: ServerMessage) => void;
}

/** A message of the edge's own on a call's response stream: a box, or its withdrawal. */
type ServerMessage =
	| {
			readonly jsonrpc: "2.0";
			readonly id: string;
			readonly method: "elicitation/create";
			readonly params: {
				readonly message: string;
				readonly requestedSchema: {
					readonly type: "object";
					readonly properties: Readonly<Record<string, never>>;
				};
			};
	  }
	| {
			readonly jsonrpc: "2.0";
			readonly method: "notifications/cancelled";
			readonly params: { readonly requestId: string; readonly reason: string };
	  };

/** Codex's turn's metadata on an agent's call, which says its version. */
const codexTurnSchema = z.object({ codex_version: z.string() });

/** A request's per-request client capabilities that say it can answer a box with a form. */
const formElicitationSchema = z.object({ elicitation: z.object({ form: z.object({}) }) });

/** The least version of Codex whose box in its terminal is tested with Loopback's, by Codex's plugin. */
export const CODEX_ELICITS_FROM = "0.173.0";

/** A version's numbers, `0.173.0` as `[0, 173, 0]`, where it reads as one. */
const versionNumbers = (version: string | undefined): ReadonlyArray<number> | undefined => {
	const read = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");

	return read === null ? undefined : [Number(read[1]), Number(read[2]), Number(read[3])];
};

/** Whether `version` is `floor` or later; a version that doesn't read as one isn't. */
const atLeast = (version: string | undefined, floor: string): boolean => {
	const [given, least] = [versionNumbers(version), versionNumbers(floor)];

	if (given === undefined || least === undefined) {
		return false;
	}

	const differs = given.findIndex((part, at) => part !== least[at]);

	return differs === -1 || (given[differs] ?? 0) > (least[differs] ?? 0);
};

/**
 * Codex's own version, as its MCP client says it on every request: `codex-mcp-client/<version>` in its
 * `User-Agent`, or its turn's metadata on an agent's call. The client's word: it chooses what the server
 * does for it, and protects nothing.
 */
const codexVersion = (userAgent: string | undefined, meta: MetaObject): string | undefined => {
	const said = /codex-mcp-client\/(\d+\.\d+\.\d+)/.exec(userAgent ?? "")?.[1];

	if (said !== undefined) {
		return said;
	}

	const turn = codexTurnSchema.safeParse(meta["x-codex-turn-metadata"]);

	return turn.success ? turn.data.codex_version : undefined;
};

/**
 * The MCP client Codex's is, `codex <version>`, from its user-agent: a client of the 2025 era names
 * itself only as it connects, so a call says nothing of it, but Codex's says it in every request.
 */
const codexClient = (userAgent: string | undefined): string | undefined => {
	const version = /codex-mcp-client\/(\d+\.\d+\.\d+)/.exec(userAgent ?? "")?.[1];

	return version === undefined ? undefined : `codex ${version}`;
};

/**
 * The client's own terminal for one call (`Terminal`): a box there for a client whose request says it
 * can answer one, in its per-request capabilities, or for Codex's plugin's hook, from the Codex version
 * whose box is tested (`CODEX_ELICITS_FROM`). The box is an elicitation with an empty form, whose
 * Allow, Deny and Cancel are the answer, with the id the edge gives it, which routes the answer, that
 * comes on a request of its own, to the store (`answered`).
 */
const terminalOf = (request: McpRequest, context: ServerContext): Terminal => ({
	elicits: (client) => {
		const envelope: MetaObject = context.mcpReq.envelope ?? {};

		if (
			formElicitationSchema.safeParse(envelope["io.modelcontextprotocol/clientCapabilities"])
				.success
		) {
			return true;
		}

		return (
			client === "codex" &&
			atLeast(codexVersion(request.userAgent, context.mcpReq._meta ?? {}), CODEX_ELICITS_FROM)
		);
	},
	raise: (id, message) => {
		request.outlet.send({
			jsonrpc: "2.0",
			id,
			method: "elicitation/create",
			params: { message, requestedSchema: { type: "object", properties: {} } },
		});
	},
	withdraw: (id) => {
		request.outlet.send({
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: id, reason: "Decided, or handed back to the terminal." },
		});
	},
});

const clientInfoSchema = z.object({ name: z.string(), version: z.string().optional() });

/** The MCP client that sent this request, when the request says. */
const clientOf = (context: ServerContext): string | undefined => {
	const envelope: MetaObject = context.mcpReq.envelope ?? {};
	const meta: MetaObject = context.mcpReq._meta ?? {};

	const parsed = clientInfoSchema.safeParse(
		envelope["io.modelcontextprotocol/clientInfo"] ?? meta["io.modelcontextprotocol/clientInfo"],
	);

	if (!parsed.success) {
		return undefined;
	}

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

		if (progressToken === undefined) {
			return;
		}

		await context.mcpReq.notify({
			method: "notifications/progress",
			params: { progressToken, progress: step, message: "Waiting for the person to reply" },
		});
	};

/**
 * A call that failed tells the agent what to do when a setting is the cause, or when the workspace's
 * core is being made or updated and calling again is safe; otherwise only the incident to quote,
 * logged under the request's id (`logUnhandled`): never Loopback's internals. Each is a refusal an
 * agent reads (`agentRefusal`), with the code its route answers (`answerUnhandled`).
 */
const failedFor =
	(requestId: string) =>
	(cause: unknown): never => {
		logUnhandled(cause, requestId);
		const later = retryLater(cause);

		if (later !== undefined) {
			throw new Error(
				agentRefusal({
					code: "core.retry_later",
					message: later.message,
					retryAfterSeconds: RETRY_AFTER_SECONDS,
				}),
			);
		}

		const missing = notConfigured(cause);

		throw new Error(
			agentRefusal(
				missing === undefined
					? { code: "server.defect", message: incident(requestId) }
					: { code: "server.not_configured", message: missing.message },
			),
		);
	};

/**
 * The SDK's end of a tool call, as a departure: it aborts the call's signal when it closes the call,
 * as it does once the response stream is cancelled, which is how a runtime stops streaming to a
 * client that has gone without touching the request's signal. A cancellation sent on another request
 * never reaches a server built for one request, so while the call waits, nothing else aborts it.
 */
const sdkEnded = (context: ServerContext): Departure => ({
	signal: context.mcpReq.signal,
	means: "sdk",
});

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
	const client = clientOf(context) ?? codexClient(request.userAgent);

	const reached: Pick<
		AgentCaller,
		"surface" | "access" | "caller" | "core" | "origin" | "inbox" | "feedback" | "run" | "client"
	> = {
		surface: "mcp",
		access: call.access,
		caller: call.caller,
		core,
		origin: call.origin,
		inbox: call.inbox,
		feedback: call.feedback,
		run: (effect) => run(edgeRuntime, call.signal, call.requestId, effect),
	};

	return {
		...(client === undefined ? reached : { ...reached, client }),
		terminal: terminalOf(request, context),
		wait: waitOn(
			{ signal: call.signal, budgets, expiresAt: call.expiresAt },
			progressTo(context),
			[sdkEnded(context)],
			session === undefined ? undefined : callName(session, context.mcpReq.id),
		),
		failed: failedFor(call.requestId),
		unsaid: (cause) => logUnsaid(cause, call.requestId),
		refuse: (said) => refusingWith(said)(),
	};
};

/** An operation of the plugin's, answering a call refused before it was made (`REFUSED`) nothing. */
const quietly =
	<Input extends object, Answer>(operation: (agent: AgentCaller, input: Input) => Answer) =>
	(agent: AgentCaller, input: Input) =>
		REFUSED in input
			? hookText(CODEX_STOP in input ? CODEX_NO_DECISION : "")
			: operation(agent, input);

/**
 * The tools' handlers, the same object for every server: each call brings its caller. The contract's
 * agent operations, the plugin's own answering a refused call nothing. Each of those is named here, so
 * one the contract adds is ruled on (`HOOK_OPERATIONS`, which a test holds this to).
 */
const TOOLS = {
	...AGENT_OPERATIONS,
	review_plan: quietly(AGENT_OPERATIONS.review_plan),
	ask_permission: quietly(AGENT_OPERATIONS.ask_permission),
	permission_denied: quietly(AGENT_OPERATIONS.permission_denied),
	terminal_answered: quietly(AGENT_OPERATIONS.terminal_answered),
	session_project: quietly(AGENT_OPERATIONS.session_project),
} satisfies Tools<AgentCaller>;

const handlers = () => TOOLS;

/**
 * How a call that would open a new ask, and `open_inbox`, are answered for a caller refused new asks,
 * and every call but the deciding hooks' for one refused all: with the refusal as an agent reads it (`agentRefusal`),
 * thrown from its handler and answered as the tool error a thrown message is, exactly that text.
 */
const refusingWith = (refused: Refusal) => (): never => {
	throw new Error(agentRefusal(refused));
};

/**
 * The tools as a caller refused all is served them, as a hook shows a refusal in the terminal as its
 * error. The hooks that put a decision to the person, `review_plan` and `ask_permission`, are served
 * as to a caller refused new asks: a call that would open a new ask is answered no decision, so
 * Claude Code's own prompt decides. The hooks that only tell, `permission_denied`,
 * `terminal_answered` and `session_project`, are answered nothing, and no core hears of them
 * (`AgentCaller.refusedAll`).
 * Every other tool is answered with the refusal (`agentRefusal`) before any core hears of it.
 * Each tool is named here, so one the contract adds is ruled on before it is served.
 */
const hooksAlone = (refused: Refusal): typeof TOOLS => {
	const refuse = refusingWith(refused);

	return {
		ask_question: refuse,
		request_review: refuse,
		request_action: refuse,
		send_update: refuse,
		update_ask: refuse,
		close_ask: refuse,
		search_asks: refuse,
		read_ask: refuse,
		open_inbox: refuse,
		create_upload: refuse,
		submit_feedback: refuse,
		review_plan: TOOLS.review_plan,
		ask_permission: TOOLS.ask_permission,
		permission_denied: TOOLS.permission_denied,
		terminal_answered: TOOLS.terminal_answered,
		session_project: TOOLS.session_project,
	};
};

/**
 * The server for one request: the contract's agent operations, as the tools generated from it. The
 * gate has let the caller in, and every tool is open to everyone it lets in, but `submit_feedback`,
 * which is no tool where the deployment has nowhere to send feedback, and the plugin's tools, which
 * are none for a client that is a website: it runs none of the plugin's hooks.
 *
 * A request that declares the Tasks extension has its asks answered as tasks. The extension is made
 * for each request, over a store that calls the request's core as the request's caller, so a task is
 * bound to the space the caller's token opened: its principal names the workspace and the space.
 *
 * A caller the deployment turned away is served the same server, so its agent connects, lists the
 * same tools and follows the tasks it opened before. A refusal of all answers each valid tool call with the refusal, as an agent reads it, from a
 * handler that reaches no core, but for the hooks' (`hooksAlone`): `review_plan` and
 * `ask_permission` are served as under a refusal of new asks, and `permission_denied`,
 * `terminal_answered` and `session_project` answered nothing. Its client's cancels still reach the
 * core, passed on before this server is built (`servingSessions`). A refusal of new asks is answered so
 * only by a call that would open a new ask, which its handler learns from the core, asked only to
 * continue, and by `open_inbox`, which reaches no core: a call that rejoins its ask, and every other tool, `update_ask` with a review's next
 * round included, are served as for any caller, so a conversation already started carries on. The
 * refusal is the deployment's own, its code and its words for the person, and not a failure.
 */
const serverFor = (request: McpRequest, budgets: Budgets): McpServer => {
	const server = new LoopbackMcpServer(
		{ name: "loopback", version: VERSION },
		{ instructions: INSTRUCTIONS },
		[
			// With nowhere to send feedback, the deployment has no tool for it.
			...(request.call.feedback === undefined ? ["submit_feedback"] : []),
			// A website runs no hooks, so it has no tool of the plugin's.
			...(request.call.website ? HOOK_OPERATIONS : []),
		],
		// Codex's hooks call a hidden tool, so its model is shown none of the plugin's.
		codexClient(request.userAgent) !== undefined,
	);

	// Loopback's tools and skills change only with a release, and it publishes no change between
	// releases, so a client's `subscriptions/listen` is acknowledged and closed at once rather than
	// held open for hours. Declared before the first tool and the skills' resources: the SDK fills in
	// `listChanged: true` only when it is unset.
	server.server.registerCapabilities({
		tools: { listChanged: false },
		resources: { listChanged: false },
	});
	const { call, core, refused } = request;
	const principal = JSON.stringify([call.access.workspace, call.access.space]);

	const tasks = new TasksExtension(
		taskStoreFor({
			caller: call.caller,
			core,
			failed: failedFor(call.requestId),
			check: () =>
				checkOn({ signal: call.signal, budgets, expiresAt: call.expiresAt }, [
					{ signal: request.streamEnded, means: "stream" },
				]),
		}),
		// The core keeps a task as long as its ask, which is until the space is erased.
		{ principal: () => principal, defaultTtlMs: null },
	);

	// Before the tools: they are registered to answer with its tasks.
	tasks.attach(server);

	// The same skills for every caller, those turned away included, as the tools are.
	request.skills.attach(server);

	const deps: ToolDeps<AgentCaller & { readonly tasks: TasksExtension }, ToolCall> = {
		permits: () => true,
		context: (context) => {
			const agent = { ...agentOf(request, context, budgets), tasks };

			if (refused === undefined) {
				return agent;
			}

			const walled = {
				...agent,
				refuseNewAsk: refusingWith(refused),
				refused,
			};

			return refused.kind === "new asks" ? walled : { ...walled, refusedAll: true };
		},
		// Every call has a context: a request without access is turned away before a server is built,
		// so this is never sent.
		noContext: () => ({
			content: [{ type: "text", text: "A bearer token is required." }],
			isError: true,
		}),
		tasks: TASK_POLICY,
	};

	const walled = refused === undefined || refused.kind === "new asks" ? null : hooksAlone(refused);
	registerTools(server, walled === null ? handlers : () => walled, deps);

	return server;
};

/**
 * `response` with its body passed on as it streams, the edge's own messages written between the SDK's
 * as `outlet` gets them, and `ended` aborted once the client cancels it: how a runtime stops a stream to
 * a client that has gone, which the request's signal may not say. A message for a stream that has no
 * body, or that has ended, goes nowhere.
 */
const streaming = (response: Response, ended: AbortController, outlet: OutletOf): Response => {
	// SAFETY: a response's body is a byte stream, whose every chunk is a Uint8Array; the platform's
	// types give it as `ReadableStream<any>`.
	const stream = response.body as ReadableStream<Uint8Array> | null;

	if (stream === null) {
		return response;
	}

	const reader = stream.getReader();
	const encoder = new TextEncoder();
	let open = true;

	const body = new ReadableStream<Uint8Array>({
		start: (controller) => {
			outlet.attach((message) => {
				if (open) {
					controller.enqueue(
						encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`),
					);
				}
			});

			const pump = async () => {
				try {
					for (;;) {
						// oxlint-disable-next-line no-await-in-loop -- each chunk is passed on before the next is read, in order
						const { done, value } = await reader.read();

						if (done) {
							open = false;
							controller.close();

							return;
						}

						controller.enqueue(value);
					}
				} catch (error) {
					open = false;
					controller.error(error);
				}
			};

			void pump();
		},
		cancel: async (reason) => {
			open = false;
			ended.abort();
			await reader.cancel(reason);
		},
	});

	return new Response(body, response);
};

/**
 * An outlet a call's tools write to before its response stream exists (`Outlet`): what it is sent
 * then is held, and written as the stream starts.
 */
interface OutletOf extends Outlet {
	readonly attach: (write: (message: ServerMessage) => void) => void;
}

const outletOf = (): OutletOf => {
	let write: ((message: ServerMessage) => void) | undefined;
	const held: Array<ServerMessage> = [];

	return {
		send: (message) => {
			if (write === undefined) {
				held.push(message);
			} else {
				write(message);
			}
		},
		attach: (writer) => {
			write = writer;

			for (const message of held.splice(0)) {
				writer(message);
			}
		},
	};
};

/**
 * The client's answer to a box in its terminal (`terminalOf`), which comes as a request of its own: a
 * JSON-RPC response to the box's id, and nothing else, as `method` would make it a request. Its result
 * says what the person chose; an error answer has none.
 */
const boxReplySchema = z.strictObject({
	jsonrpc: z.literal("2.0"),
	id: z.string().startsWith("lb-elicit-"),
	result: z.object({ action: z.enum(["accept", "decline", "cancel"]) }).optional(),
	error: z.object({}).optional(),
});

/**
 * What a box's answer decides: Allow is `accept`, Deny `decline`, and Cancel, Esc or an error a deny
 * too, `cancel`, so that nothing runs by accident.
 */
const BOX_ENDS = { accept: "allow", decline: "deny", cancel: "cancel" } as const;

/**
 * The MCP endpoint, for a deployment's budgets: built once for each environment, by the deployment
 * that environment reads as. Each request is served by a server built for it, and who the gate let
 * in, and why the deployment turned them away if it did, reach that server through the `authInfo`
 * the SDK passes along untouched. The workspace's core is reached only by a tool call that needs it,
 * so an agent connects and lists its tools while its core is being made or updated, and a call that
 * needs the core is told to try again.
 */
export const mcpOf = (budgets: Budgets) => {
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
		call: McpCall,
		refused: Refusal | undefined,
	): Promise<Response> => {
		// The answer to a box in the client's terminal is the store's, never the SDK's, which would drop it:
		// the call that raised the box is held on another request, perhaps in another isolate.
		if (request.method === "POST") {
			const answer = boxReplySchema.safeParse(
				await request
					.clone()
					.json()
					.catch(() => undefined),
			);

			if (answer.success) {
				const { id, result } = answer.data;
				const end = result === undefined ? "cancel" : BOX_ENDS[result.action];
				const reached = await coreOnFirstUse(() => call.core(call.access.workspace))();
				await reached.elicitationAnswered(call.caller, id, end);

				return new Response(null, { status: 202 });
			}
		}

		const authInfo: AuthInfo = { token: "", clientId: call.access.actor.id, scopes: [] };
		const ended = new AbortController();
		const outlet = outletOf();

		const served: McpRequest = {
			call,
			core: coreOnFirstUse(() => call.core(call.access.workspace)),
			refused,
			session: sessionOf(request),
			skills: await skills(),
			streamEnded: ended.signal,
			userAgent: request.headers.get("user-agent") ?? undefined,
			outlet,
		};

		requests.set(authInfo, served);

		const response = await servingSessions(
			request,
			{
				session: served.session,
				cancel: async (named) => (await served.core()).cancelCall(call.caller, named),
				requestId: call.requestId,
			},
			() => handler.fetch(request, { authInfo }),
		);

		return streaming(response, ended, outlet);
	};
};
