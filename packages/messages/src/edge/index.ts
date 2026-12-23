import { TOOL_NAMES } from "./generated/mcp.gen.ts";

/**
 * Messages as a mount of the edge's (`@loopbacktools/messages/edge`, docs/architecture.md, "The
 * ports"): a deployment hands `messagesMount` to `createEdge`, after its ports, and the edge serves
 * it behind its own gate. Its paths, `/messages/*`, are the contract's routes under /messages/v1 and
 * a board's live socket; its part of the edge's one MCP server is the contract's five tools beside the
 * inbox's (./tools.ts), with MCP Events (./events.ts); each in front of the core of each caller's
 * workspace.
 *
 * Who is calling is the edge's to say: each call goes to the core as the caller the gate let in, and
 * comes back as what the core answered, or as its refusal, at its status, as JSON with its code,
 * and over MCP as the agent refusal an agent reads (`refused`). What only a name does is refused a
 * person's own credential before the core, which
 * never hears whose credential a call came through (`asName`). A request that died is the edge's to
 * answer and to log, as it answers its own routes': a 503 asking for a retry while the workspace's
 * core is made or updated, a 500 naming a setting the deployment lacks, as a core with no
 * `MESSAGES_KEY`, or a 500 with an incident id; over MCP, the same as the refusal an agent reads
 * (`MountRequest.failed`).
 */

export { messagesMount } from "./mount.ts";

export { messagesCoreOf } from "./ports.ts";

export type { MessagesCores, MessagesMountPorts } from "./ports.ts";

/** The names of the mount's tools, as the contract's generated tools list them, in their order. */
export const MESSAGES_TOOLS: ReadonlyArray<string> = TOOL_NAMES;
