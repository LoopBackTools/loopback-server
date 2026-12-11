import type { Access, EdgeEnv } from "@loopbacktools/server/edge";
import type { MessagesCoreRpc } from "../rpc/wire.ts";

/**
 * What a deployment hands Messages' mount (docs/architecture.md, "The ports"), beside what its edge
 * hands every mount: the core of each caller's workspace, read from the deployment's environment once
 * per environment, as the edge reads its own ports. Who is calling, and how long they may wait, are
 * the edge's: its gate let the caller in, and its budgets hold every call it serves.
 */

/** The core of each workspace, as a deployment reaches it: a binding to its `MessagesCore`. */
export interface MessagesCores {
	/**
	 * The core that holds `workspace`, for a caller the edge's gate let in to it, as `access` says,
	 * shaped as the edge's own `Cores.of`. It makes no core and calls none: the mount reaches it only
	 * for a call that needs it, so a caller connects to the MCP server, and lists its tools, whatever
	 * becomes of it. A deployment that can't reach it throws, as `RetryLater` while it is made or
	 * updated, or `NotConfigured`, which the edge answers as it answers its own. It answers the
	 * binding as it carries the core's calls (`MessagesCoreRpc`, `@loopbacktools/messages/wire`): the
	 * mount reads every call through its adapter (`messagesCalls`).
	 *
	 * `requestId` is the id of the request the core is asked for, as the edge hands it the mount
	 * (`Mount.serve`'s `requestId`): the one every edge line names it by and its client is told in an
	 * incident, its Ray where it came with one. It is for the lines: an adapter the deployment reads
	 * the core through itself, as a router that waits for a core to serve and pages a defect it meets
	 * there, writes those lines with no sight of the mount's or the edge's, so a line it writes for
	 * this request names this id. Nothing else reads it.
	 */
	readonly of: (workspace: string, access: Access, requestId: string) => MessagesCoreRpc;
}

/** What a deployment gives Messages' mount, read from its environment. */
export interface MessagesMountPorts<E extends EdgeEnv> {
	/** The core of each workspace. */
	readonly cores: (env: E) => MessagesCores;
}

/**
 * A service binding to a Worker's `MessagesCore` entrypoint, as the RPC it serves, for a `cores`
 * port: `of: () => messagesCoreOf(env.MESSAGES_CORE)`, as the server's `rpcOf` is for its cores. A
 * binding that names its Worker's entrypoint is typed as a plain `Fetcher`, which says nothing of the
 * entrypoint's methods.
 */
export const messagesCoreOf = (binding: Fetcher): MessagesCoreRpc =>
	// SAFETY: a cores port's binding names a Worker's `MessagesCore` entrypoint, which serves
	// MessagesCoreRpc.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- published: a deployment hands in its binding as the plain Fetcher the platform types it, which no type relates to the RPC its core serves
	binding as unknown as MessagesCoreRpc;
