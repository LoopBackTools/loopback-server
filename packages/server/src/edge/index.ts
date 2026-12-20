/**
 * The Loopback edge, for a deployment to export as its Worker:
 * `export default createEdge({ gate, cores, budgets, inbox, people })`, with the core reached through
 * each workspace's binding, as `rpcOf` types it, and any mounts of the deployment's after the ports.
 * What differs between deployments is a port's value, and its mounts; everything else is here. The
 * edge it makes says which paths it serves, its own and its mounts' (`isEdgePath`, `workerFirst`).
 */
export { createEdge } from "./edge.ts";

export type { McpPart, Mount, MountRequest, MountServed, MountTasks } from "./mount.ts";

// What a mount's part of the MCP server builds its tools' waits and answers from, as the inbox's
// tools are built: a wait bound to the request (`MountRequest`), and the refusal an agent reads.
export { CallerGone, checkOn, type Departure, waitOn } from "./wait.ts";

export type { Departed, Wait } from "../rpc/types.ts";

export { type AgentRefusal, agentRefusal } from "@loopbacktools/contract";

// How a mount holds its calls to the end of their caller's credential, as the edge holds its own: it
// looks once a request is in, and each time a call goes to what it acts on.
export { type Looking, looking, stillIn } from "./looking.ts";

export {
	type Access,
	type Admit,
	type Admitted,
	APP_INBOX,
	Busy,
	type Cores,
	type EdgeEnv,
	type EdgePorts,
	type FeedbackRefused,
	type FeedbackReport,
	type FeedbackSink,
	type Gate,
	type Inbox,
	inboxAt,
	type InboxLink,
	inboxOriginOf,
	type Meter,
	type MeterScope,
	NO_PEOPLE,
	NotAccepted,
	type People,
	type Refusal,
	type RequestScope,
	rpcOf,
	TooMuch,
	Unauthorized,
	Unreachable,
} from "./ports.ts";

export {
	DEFAULT_SPACE,
	readTokens,
	type Tokens,
	tokensGate,
	tokensPeople,
} from "./gates/tokens.ts";

export { jwtGate, type GateAlgorithm, type JwtGateOptions } from "./gates/jwt.ts";

export {
	type Budgets,
	budgetsFor,
	holdFor,
	MAX_HOLD_MS,
	MAX_KEEP_ALIVE_MS,
	PLANS,
	waitFor,
	type WorkersPlan,
} from "./budgets.ts";

export { NoCore, NotConfigured, RETRY_AFTER_SECONDS, RetryLater } from "./problems.ts";

// The check an edge holds each workspace's core to before its first call, that the core speaks the
// edge's revision of its contract or a later one: Loopback's own, or a mount's, which names its own.
export {
	CORE_BEHIND,
	type RevisionCheck,
	revisionCheck,
	type RevisionCheckOptions,
	type Revisioned,
} from "./revision.ts";

export { unwrapTicket, uploadPath, type WrappedTicket, wrapTicket } from "./addresses.ts";

export type { EdgeCall } from "./call.ts";

export { AGENT_OPERATIONS, type AgentCaller } from "./agent.ts";

export { ASKING_OPERATIONS, OPENING_OPERATIONS, TASK_OPERATIONS } from "./mcp/tasks.ts";

export { HIDDEN_OPERATIONS, HOOK_OPERATIONS, QUIET_OPERATIONS } from "./plugin.ts";

export { PLUGIN_VERSIONS } from "@loopbacktools/contract";

export { INSTRUCTIONS } from "./instructions.ts";

// The commands the plugin's hook before Claude Code's own check puts to the person, and the rule that
// reads them in a shell command line: the one list the plugin's tests and README read.
export { OUTWARD_COMMANDS, outwardCall, outwardCommand } from "./outward.ts";

// The server's version, for a deployment that names the server it runs, as its lines and its checks
// of the release do.
export { VERSION } from "../log/generated/version.gen.ts";
