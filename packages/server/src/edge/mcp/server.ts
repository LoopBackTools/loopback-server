import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type {
	AuthInfo,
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
import type { Schema } from "effect";
import type { CoreCalls, Wait } from "../../rpc/types.ts";
import { AGENT_OPERATIONS, coreOnFirstUse, hookText, NO_DECISION } from "../agent.ts";
import type { AgentCaller, Terminal } from "../agent.ts";
import { takeIn } from "../bodies.ts";
import type { Budgets } from "../budgets.ts";
import type { EdgeCall } from "../call.ts";
import { boxes, recognised } from "../clients/profiles.ts";
import { registerTools } from "../generated/mcp.gen.ts";
import type { ToolCall, Tools } from "../generated/mcp.gen.ts";
import type { ToolDeps } from "../generated/mcp-runtime.gen.ts";
import { INSTRUCTIONS } from "../instructions.ts";
import { INBOX_TOOLS } from "../mount.ts";
import type { Declared, McpPart, MountRequest, MountTasks } from "../mount.ts";
import type { Access, Refusal } from "../ports.ts";
import {
	HIDDEN,
	HIDDEN_OPERATIONS,
	HOOK_OPERATIONS,
	isHookOperation,
	QUIET_OPERATIONS,
	versionRefused,
} from "../plugin.ts";
import { NotConfigured } from "../problems.ts";
import { edgeRuntime, logUnhandled, logUnsaid, run } from "../run.ts";
import { checkOn, waitOn } from "../wait.ts";
import { VERSION } from "../../log/generated/version.gen.ts";
import { callName, servingSessions, sessionOf } from "./cancel.ts";
import type { Skills, SkillsFor } from "./skills.ts";
import { inboxOwns, partsTasks, TASK_POLICY, taskStoreFor } from "./tasks.ts";
import type { TaskPart } from "./tasks.ts";
import {
	EVERY_TOOL,
	failedFor,
	progressTo,
	refusingInvalid,
	sdkEnded,
	toolLayer,
} from "./tools.ts";
import type { Validated } from "./tools.ts";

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
 * What marks, beside `REFUSED`, a refused call of `terminal_answered` whose hook reads its answer as
 * its own (`reply: "none"`): it is answered exactly `{}`, as a hook may read any other answer as a
 * hook that failed.
 */
const READ_BY_HOOK: unique symbol = Symbol("read by its hook");

/**
 * The layer the inbox's own tools are given over every tool's (`EVERY_TOOL`), and no mount's tool is.
 *
 * What its input lists is narrowed (`narrowListing`): a diagram's syntax is Mermaid alone. What
 * validates its arguments is the schema itself, which still takes dot.
 *
 * A call of the plugin's that names a version this server doesn't serve is refused before its other
 * arguments are read, which may be a later version's. A refused call of a hook's is none (`quiet`):
 * one of a tool a settings hook calls (`QUIET_OPERATIONS`), unless it names its prompt (`promptId`),
 * as only the mod's does, which reads the refusal; and those of its mod's own, `terminal_answered` and
 * `session_project`, that name no version, as from a plugin before versions, whose hook Claude Code
 * shows an error of. The mod's calls, which name theirs, read the refusal. Every other refusal is
 * thrown, as every tool's is (`refusingInvalid`).
 */
const INBOX_LAYER = toolLayer({
	validate: (tool, validate) => async (value, options) => {
		const v = versionOf(value);

		const refuse = (refused: Refused): Validated => {
			const readByHook =
				tool === "terminal_answered" && Predicate.isObject(value) && value["reply"] === "none";

			if (readByHook) {
				return { value: { [REFUSED]: true, [READ_BY_HOOK]: true } };
			}

			const quiet = QUIET_OPERATIONS.includes(tool) ? !namesPrompt(value) : v === undefined;

			if (isHookOperation(tool) && quiet) {
				return { value: { [REFUSED]: true } };
			}

			throw new Error(agentRefusal(refused));
		};

		const unserved = isHookOperation(tool) ? versionRefused(v) : undefined;

		return unserved === undefined
			? refusingInvalid(tool, validate, refuse)(value, options)
			: refuse(unserved);
	},
	listed: (tool, json) => {
		const narrowed = narrowListing(json);

		if (!Predicate.isObject(narrowed)) {
			throw new TypeError(`The JSON Schema of ${tool}'s input is not an object.`);
		}

		return narrowed;
	},
});

/** A tool's registration as `McpServer.registerTool` takes it: the SDK's own, with Standard Schemas. */
type ToolConfig<InputArgs, OutputArgs> = Omit<
	Parameters<McpServer["registerTool"]>[1],
	"inputSchema" | "outputSchema"
> & { inputSchema?: InputArgs; outputSchema?: OutputArgs };

/**
 * The MCP server the edge builds for each request, as the SDK requires, which serves every tool
 * registered on it with the layer the edge gives every tool (`EVERY_TOOL`), the inbox's and each
 * mount's part's, and the inbox's own tools with the inbox's over it (`INBOX_LAYER`), and serves only
 * the inbox's tools the deployment has what they need for.
 *
 * `McpServer` converts a tool's schemas each time it lists them, and keeps the result only for the
 * life of the server, which here is one request: every `tools/list` would convert every tool's
 * schema again, on CPU a request is billed for. So each schema, a tool's input and the output
 * `submit_feedback` publishes for its receipt, is registered as its stand-in, which converts once and
 * keeps the result for every server after. Every other inbox tool answers in text, and publishes none.
 *
 * A tool is the inbox's by its name: one of the contract's agent operations (`INBOX_TOOLS`). The edge
 * refused, as it was made, a mount that declares an inbox tool's name (`mountDeclarations`), and no
 * name is registered twice here, a tool the server withheld included: a part that registers one
 * anyway is a deployment set up wrong (`NotConfigured`), and is never served the inbox's layer.
 *
 * The inbox's layer, beside its own validation and listing: a tool only the plugin's settings hooks
 * call is listed with `_meta.ui.visibility` (`HIDDEN`), and a tool named in `withheld` is registered,
 * as the generated tools register every one, and removed at once, through the SDK's own
 * `RegisteredTool.remove`: it isn't listed, and a call to it is answered as a call to a tool there is
 * none of. `submit_feedback` is, on a deployment with no feedback sink, and so are the plugin's tools,
 * for a client that is a website.
 *
 * The tool emitter should convert once itself: work out each tool schema's JSON Schema once per
 * module and keep it. When the emitted schemas carry their own, the stand-ins are deleted.
 */
export class LoopbackMcpServer extends McpServer {
	readonly #withheld: ReadonlyArray<string>;

	readonly #hidesHooks: boolean;

	/** Every tool's name registered on the server so far, one it removed included. */
	readonly #named = new Set<string>();

	/** Every tool's name registered on the server so far, in order, one it removed included. */
	registered(): ReadonlyArray<string> {
		return [...this.#named];
	}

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
		if (this.#named.has(name)) {
			throw new NotConfigured(
				`Two tools are named ${name}: each tool the MCP server serves, the inbox's and its mounts', has its own name.`,
			);
		}

		this.#named.add(name);
		const inbox = INBOX_TOOLS.has(name);
		const layer = inbox ? INBOX_LAYER : EVERY_TOOL;

		const listed =
			inbox && (HIDDEN_OPERATIONS.includes(name) || (this.#hidesHooks && isHookOperation(name)))
				? { ...config, _meta: { ...config._meta, ...HIDDEN } }
				: { ...config };

		const withInput =
			config.inputSchema === undefined
				? listed
				: { ...listed, inputSchema: layer.standInFor(name, config.inputSchema) };

		const tool = super.registerTool<OutputArgs, InputArgs>(
			name,
			config.outputSchema === undefined
				? withInput
				: { ...withInput, outputSchema: layer.standInFor(name, config.outputSchema) },
			cb,
		);

		if (inbox && this.#withheld.includes(name)) {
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

/** A mount whose part of the MCP server a request's caller is served: its name, and its part. */
export interface ServedPart {
	readonly mount: string;
	readonly mcp: McpPart;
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
 * after (`session`), and its calls of the inbox's tools are named by it (`callName`, in
 * `./cancel.ts`). The skills are the catalog for the mounts the caller is served (`./skills.ts`),
 * loaded before the request is served. What the edge hands each part of the server, the inbox's own
 * tools as each mount's, is `handed`, and the mounts whose parts the caller is served are `parts`, in
 * the deployment's order.
 */
interface McpRequest {
	readonly call: McpCall;
	readonly core: () => Promise<CoreCalls>;
	readonly refused: Refusal | undefined;
	readonly session: string | undefined;
	readonly skills: Skills;
	/** The client's `User-Agent`, where Codex's MCP client says its version (`codexVersion`). */
	readonly userAgent: string | undefined;
	/** Writes a message of the server's own on the response stream (`streaming`), between the SDK's. */
	readonly outlet: Outlet;
	readonly handed: MountRequest;
	readonly parts: ReadonlyArray<ServedPart>;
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

/** A request's per-request client capabilities that say it can answer a box with a form. */
const formElicitationSchema = z.object({ elicitation: z.object({ form: z.object({}) }) });

/**
 * The MCP client a request's user-agent names, `<client> <version>`, where a client says itself in
 * every request's (`recognised`): a client of the 2025 era names itself only as it connects, so a
 * call says nothing of it otherwise.
 */
const namedBy = (userAgent: string | undefined): string | undefined => {
	const known = recognised(userAgent);

	return known === undefined ? undefined : `${known.profile.name} ${known.version}`;
};

/**
 * The client's own terminal for one call (`Terminal`): a box there for a client whose request says it
 * can answer one, in its per-request capabilities, or for a client whose box is tested, from the
 * version its profile names (`boxes`). The box is an elicitation with an empty form, whose Allow,
 * Deny and Cancel are the answer, with the id the edge gives it, which routes the answer, that comes
 * on a request of its own, to the store (`answered`).
 */
const terminalOf = (request: McpRequest, context: ServerContext): Terminal => ({
	elicits: (profile) => {
		const envelope: MetaObject = context.mcpReq.envelope ?? {};

		return (
			formElicitationSchema.safeParse(envelope["io.modelcontextprotocol/clientCapabilities"])
				.success || boxes(profile, request.userAgent, context.mcpReq._meta ?? {})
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

/** The program that made a tool call, as the call says it, or its request's user-agent (`namedBy`). */
const programOf = (userAgent: string | undefined, context: ServerContext): string | undefined =>
	clientOf(context) ?? namedBy(userAgent);

/**
 * The wait one tool call hands its core (`waitOn`), any part's: for the plan's wait, while the
 * caller's credential lasts, hearing the caller go from the request's signal and the SDK's end of
 * the call, and telling a client that asked for progress `progress`, every lap. Named `named` for an
 * inbox call a 2025-era client's cancel reaches (`callName`), and for no other.
 */
const toolWait = (
	held: Pick<EdgeCall, "signal" | "budgets" | "expiresAt">,
	context: ServerContext,
	progress: string,
	named?: string,
): Wait => waitOn(held, progressTo(context, progress), [sdkEnded(context)], named);

/**
 * One tool call, from the request it came in and what the client said with it. Its wait is the one
 * the edge hands every part's tool call (`toolWait`): it hears the caller has gone from either
 * signal, the request the edge received and the SDK's for the call, and ends before the caller's
 * credential does. A mount's is that alone (`MountRequest.wait`); the inbox's is named too, for a
 * 2025-era client, by its session and the call's id (`callName`), so the client's cancel on a
 * request of its own reaches it.
 */
const agentOf = (request: McpRequest, context: ServerContext): AgentCaller => {
	const { call, core, handed, session } = request;
	const client = programOf(request.userAgent, context);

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
		wait: (keptMs = 0) =>
			toolWait(
				{ ...handed, expiresAt: handed.expiresAt - keptMs },
				context,
				"Waiting for the person to reply",
				session === undefined ? undefined : callName(session, context.mcpReq.id),
			),
		failed: handed.failed,
		unsaid: (cause) => logUnsaid(cause, call.requestId),
		refuse: (said) => refusingWith(said)(),
	};
};

/**
 * An operation of the plugin's, answering a call refused before it was made (`REFUSED`) `quiet`: no
 * decision from a deciding hook, and nothing from one that tells.
 */
const quietly =
	<Input extends object, Answer>(
		operation: (agent: AgentCaller, input: Input) => Answer,
		quiet: string,
	) =>
	(agent: AgentCaller, input: Input) =>
		REFUSED in input
			? hookText(READ_BY_HOOK in input ? NO_DECISION : quiet)
			: operation(agent, input);

/**
 * The tools' handlers, the same object for every server: each call brings its caller. The contract's
 * agent operations, the plugin's own answering a refused call nothing. Each of those is named here, so
 * one the contract adds is ruled on (`HOOK_OPERATIONS`, which a test holds this to).
 */
const TOOLS = {
	...AGENT_OPERATIONS,
	review_plan: quietly(AGENT_OPERATIONS.review_plan, NO_DECISION),
	ask_permission: quietly(AGENT_OPERATIONS.ask_permission, NO_DECISION),
	permission_denied: quietly(AGENT_OPERATIONS.permission_denied, ""),
	terminal_answered: quietly(AGENT_OPERATIONS.terminal_answered, ""),
	session_project: quietly(AGENT_OPERATIONS.session_project, ""),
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
 * What each mount declares its part serves, by the mount's name (`Mount.tools`, `Mount.extensions`),
 * checked as the edge was made (`mountDeclarations`).
 */
type Declarations = ReadonlyMap<string, Declared>;

/** The extensions a server serves, by their ids, each with what it was registered with. */
const extensionsOf = (server: McpServer) => ({
	...server.server.getCapabilities().extensions,
});

/**
 * Registers a mount's part on the request's server (`register`), and asserts it registered only what
 * its mount declares, `declared`: each tool it added among its `tools`, each extension it added among
 * its `extensions`, and none the server served before registered again, which would replace what
 * another part attached. The edge checked every declaration as it was made (`mountDeclarations`), so
 * a part that breaks one is a deployment set up wrong (`NotConfigured`), naming what it registered.
 */
const registeredAsDeclared = (
	server: LoopbackMcpServer,
	mount: string,
	declared: Declared,
	register: () => void,
): void => {
	const tools = new Set(server.registered());
	const extensions = extensionsOf(server);

	register();

	const undeclared = [
		...server
			.registered()
			.filter((name) => !tools.has(name) && !declared.tools.includes(name))
			.map((name) => `the tool ${name}, which it doesn't declare`),
		...Object.entries(extensionsOf(server)).flatMap(([id, settings]) => {
			const before = extensions[id];

			if (before === undefined) {
				return declared.extensions.includes(id) ? [] : [`${id}, which it doesn't declare`];
			}

			// The SDK keeps an extension's settings as registered, and replaces them only when one is
			// registered again.
			return before === settings ? [] : [`${id} again, which the server serves already`];
		}),
	];

	if (undeclared.length > 0) {
		throw new NotConfigured(
			`The mount "${mount}" registers ${undeclared.join("; ")}: a mount declares each tool and extension its part serves.`,
		);
	}
};

/**
 * The server for one request: the contract's agent operations, as the tools generated from it, and
 * then each served mount's part's tools, in the deployment's order. The gate has let the caller in,
 * and every inbox tool is open to everyone it lets in, but `submit_feedback`, which is no tool where
 * the deployment has nowhere to send feedback, and the plugin's tools, which are none for a client
 * that is a website: it runs none of the plugin's hooks.
 *
 * A request that declares the Tasks extension has its asks answered as tasks, as is any mount's tool
 * that answers with one. The server serves one Tasks extension, made for each request, over every
 * part's tasks (`partsTasks`): the inbox's, over a store that calls the request's core as the
 * request's caller, and each mount's, over its part's own store. Each part keeps its tasks to its
 * own principal: the extension binds a task to the caller as the gate let them in, the workspace, the
 * space and the actor, and hands that on to each part's store as it was, never a principal of the
 * inbox's in its place. A mount's store holds each task to it, or to one its own core keeps; the
 * inbox's to the space the caller's token opened, whose core holds its asks and refuses a task of
 * another space, so its store reads no principal.
 *
 * A mount's part is handed the server once the inbox's tools are registered, and registers its own
 * tools and extensions, as its mount declared them (`Mount.tools`, `Mount.extensions`): one it didn't
 * declare, and an extension the server served already, registered again, are a deployment set up
 * wrong (`NotConfigured`, `registeredAsDeclared`). It never registers a tool the inbox has
 * (`LoopbackMcpServer`).
 *
 * A caller the deployment turned away is served the same server, so its agent connects, lists the
 * same tools and follows the tasks it opened before. A refusal is the inbox's: a mount's tools are
 * served as to any caller the mount serves. A refusal of all answers each valid inbox tool call with
 * the refusal, as an agent reads it, from a handler that reaches no core, but for the hooks'
 * (`hooksAlone`): `review_plan` and `ask_permission` are served as under a refusal of new asks, and
 * `permission_denied`, `terminal_answered` and `session_project` answered nothing. Its client's
 * cancels still reach the core, passed on before this server is built (`servingSessions`). A refusal
 * of new asks is answered so only by a call that would open a new ask, which its handler learns from
 * the core, asked only to continue, and by `open_inbox`, which reaches no core: a call that rejoins
 * its ask, and every other tool, `update_ask` with a review's next round included, are served as for
 * any caller, so a conversation already started carries on. The refusal is the deployment's own, its
 * code and its words for the person, and not a failure.
 */
const serverFor = (request: McpRequest, declared: Declarations): McpServer => {
	const server = new LoopbackMcpServer(
		{ name: "loopback", version: VERSION },
		{ instructions: INSTRUCTIONS },
		[
			// With nowhere to send feedback, the deployment has no tool for it.
			...(request.call.feedback === undefined ? ["submit_feedback"] : []),
			// A website runs no hooks, so it has no tool of the plugin's.
			...(request.call.website ? HOOK_OPERATIONS : []),
		],
		// A client whose hooks call a hidden tool has its model shown none of the plugin's.
		recognised(request.userAgent)?.profile.hooksCallHidden === true,
	);

	// Loopback's tools and skills change only with a release, and it publishes no change between
	// releases, so a client's `subscriptions/listen` is acknowledged and closed at once rather than
	// held open for hours. Declared before the first tool and the skills' resources: the SDK fills in
	// `listChanged: true` only when it is unset.
	server.server.registerCapabilities({
		tools: { listChanged: false },
		resources: { listChanged: false },
	});
	const { call, core, refused, handed } = request;
	const { workspace, space, actor } = call.access;
	const principal = JSON.stringify([workspace, space, actor.id]);

	const inbox: TaskPart = {
		name: "the inbox",
		owns: inboxOwns,
		store: taskStoreFor({ caller: call.caller, core, failed: handed.failed, check: handed.check }),
	};

	const parts = request.parts.map(({ mount, mcp }) => ({
		mount,
		mcp,
		tasks: {
			name: `the mount "${mount}"`,
			owns: (taskId: string) => mcp.owns(taskId),
			store: mcp.store(handed),
		} satisfies TaskPart,
	}));

	const { extension, tasksFor } = partsTasks(
		[inbox, ...parts.map(({ tasks }) => tasks)],
		handed.failed,
		// The core keeps a task as long as its ask, which is until the space is erased; a mount's part
		// says how long it keeps each of its own.
		{ principal: () => principal, defaultTtlMs: null },
	);

	// Before the tools: they are registered to answer with its tasks.
	extension.attach(server);

	// The same skills for every caller a set of mounts serves, those turned away included, as the
	// tools are.
	request.skills.attach(server);

	const tasks: MountTasks = tasksFor(inbox);

	const deps: ToolDeps<AgentCaller & { readonly tasks: MountTasks }, ToolCall> = {
		permits: () => true,
		context: (context) => {
			const agent = { ...agentOf(request, context), tasks };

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

	for (const part of parts) {
		registeredAsDeclared(
			server,
			part.mount,
			declared.get(part.mount) ?? { tools: [], extensions: [] },
			() => part.mcp.register(server, tasksFor(part.tasks), handed),
		);
	}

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
 * What an edge's mounts bring its MCP server, checked as the edge was made: the skills each set of
 * them serves (`skillsOf`), and the tools and extensions each declares (`mountDeclarations`).
 */
export interface McpMounts {
	readonly skills: SkillsFor;
	readonly declared: Declarations;
}

/**
 * What the edge hands each part of its server for one request, the inbox's own tools as each mount's
 * (`MountRequest`): the request's id, signals and credential's end, the deployment's budgets, what a
 * call's program calls itself, and the waits and failures every tool call is served with (`./tools.ts`).
 */
const handedFor = (
	call: McpCall,
	budgets: Budgets,
	streamEnded: AbortSignal,
	userAgent: string | undefined,
): MountRequest => {
	const { requestId, signal, expiresAt } = call;
	const held = { signal, budgets, expiresAt };

	return {
		requestId,
		signal,
		streamEnded,
		expiresAt,
		budgets,
		client: (context) => programOf(userAgent, context),
		failed: failedFor(requestId),
		wait: (context, progress) => toolWait(held, context, progress),
		check: () => checkOn(held, [{ signal: streamEnded, means: "stream" }]),
	};
};

/** A POST's body, parsed, or nothing when it is no JSON. */
const parsed = (bytes: Uint8Array): Schema.Json | undefined => {
	try {
		// oxlint-disable-next-line typescript/no-unsafe-assignment -- conflict: JSON.parse returns any, and what it parses is JSON
		const body: Schema.Json = JSON.parse(new TextDecoder().decode(bytes));

		return body;
	} catch {
		return undefined;
	}
};

/**
 * The answer to a request whose body couldn't be taken in: a JSON-RPC error, as the MCP SDK answers a
 * body it won't take, which a client shows its agent: one that broke off is no JSON (-32700, JSON-RPC
 * 2.0's parse error), and the others are refused by the server (-32000). It names no request, as none
 * was read.
 */
const unreadAnswer = ({ status, message }: { readonly status: number; readonly message: string }) =>
	Response.json(
		{ jsonrpc: "2.0", error: { code: status === 400 ? -32_700 : -32_000, message }, id: null },
		{ status },
	);

/**
 * The MCP endpoint, for a deployment's budgets and the edge's mounts: built once for each
 * environment, by the deployment that environment reads as. Each request is served by a server built
 * for it, and who the gate let in, why the deployment turned them away if it did, and which mounts'
 * parts they are served (`parts`, each a mount that serves them, in the deployment's order) reach that
 * server through the `authInfo` the SDK passes along untouched. The workspace's core is reached only
 * by a tool call that needs it, so an agent connects and lists its tools while its core is being made
 * or updated, and a call that needs the core is told to try again.
 */
export const mcpOf = (budgets: Budgets, mounts: McpMounts) => {
	const requests = new WeakMap<AuthInfo, McpRequest>();

	const handler = createMcpHandler(
		(context) => {
			const request = context.authInfo === undefined ? undefined : requests.get(context.authInfo);

			if (request === undefined) {
				throw new Error("An MCP request reached the server without access.");
			}

			// The SDK answers a server that couldn't be built as it answers any it can't serve, a JSON-RPC
			// internal error, and keeps what failed to itself: so the edge logs it, once, under the
			// request's id, as a deployment set up wrong, such as a mount's part serving a tool or an
			// extension it didn't declare, or else what died.
			try {
				return serverFor(request, mounts.declared);
			} catch (error) {
				logUnhandled(error, request.call.requestId);

				throw error;
			}
		},
		// Always stream, so a long wait starts its response at once and keep-alive frames flow.
		{ responseMode: "sse", keepAliveMs: budgets.keepAliveMs },
	);

	// `callOf` makes `asked`'s call, from the request as the runtime handed it to the edge, and
	// `partsOf` the parts its caller is served of those its body needs: each is asked once the body is in, so a caller
	// whose credential ran out meanwhile is refused at the request, with the 401 that sends an MCP
	// client to sign in again, where a tool's refusal would only be read by its agent.
	return async (
		asked: Request,
		callOf: () => McpCall,
		refused: Refusal | undefined,
		partsOf: (body: Schema.Json | undefined) => Promise<ReadonlyArray<ServedPart>>,
	): Promise<Response> => {
		const taken = await takeIn(asked, budgets.bodyMs);

		if ("refused" in taken) {
			return unreadAnswer(taken.refused);
		}

		const { request, bytes } = taken;
		const body = request.method === "POST" ? parsed(bytes) : undefined;
		const call = callOf();

		// The answer to a box in the client's terminal is the store's, never the SDK's, which would drop it:
		// the call that raised the box is held on another request, perhaps in another isolate.
		const answer = boxReplySchema.safeParse(body);

		if (answer.success) {
			const { id, result } = answer.data;
			const end = result === undefined ? "cancel" : BOX_ENDS[result.action];
			const reached = await call.core(call.access.workspace);
			await reached.elicitationAnswered(call.caller, id, end);

			return new Response(null, { status: 202 });
		}

		const parts = await partsOf(body);
		const authInfo: AuthInfo = { token: "", clientId: call.access.actor.id, scopes: [] };
		const ended = new AbortController();
		const outlet = outletOf();
		const session = sessionOf(request);

		const userAgent = request.headers.get("user-agent") ?? undefined;

		const served: McpRequest = {
			call,
			core: coreOnFirstUse(() => call.core(call.access.workspace)),
			refused,
			session,
			skills: await mounts.skills(parts.map(({ mount }) => mount)),
			userAgent,
			outlet,
			handed: handedFor(call, budgets, ended.signal, userAgent),
			parts,
		};

		requests.set(authInfo, served);

		const response = await servingSessions(
			body,
			{
				session,
				cancel: async (named) => (await served.core()).cancelCall(call.caller, named),
				requestId: call.requestId,
			},
			// The SDK answers a body that is no JSON itself, so it is handed one only when there is one.
			() => handler.fetch(request, { authInfo, ...(body !== undefined && { parsedBody: body }) }),
		);

		return streaming(response, ended, outlet);
	};
};
