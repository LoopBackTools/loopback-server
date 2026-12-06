import type { Budgets, Gate } from "@loopbacktools/server/edge";
import type { MessagesCoreRpc } from "../rpc.ts";

/**
 * What a deployment hands Messages' edge unit (docs/architecture.md, "The ports"): its environment,
 * as each request carries it, and from it, once per environment, who is calling, how long they may be
 * held, and the core of their workspace. A deployment mounts the unit in its own Worker, in front of
 * its own routes, and serves any request the unit answers `null` for.
 */

/**
 * A deployment's environment, as Workers hands each request one: an object, read only by the
 * deployment's ports. Any `Env` a deployment's types declare is one.
 */
export type MessagesEnv = object;

/** The core of each workspace, as a deployment reaches it: a binding to its `MessagesCore`. */
export interface MessagesCores {
	readonly of: (workspace: string) => MessagesCoreRpc;
}

/** What a deployment gives the unit, each read from its environment. */
export interface MessagesPorts<E extends MessagesEnv> {
	/**
	 * Who is calling: the deployment's gate, as the server's edge takes one. A gate's `Unauthorized`
	 * is a 401, with the challenge the gate names, or a `Bearer` one.
	 */
	readonly caller: (env: E) => Gate;
	/** How long a waiting agent may be held, for the deployment's Workers plan. */
	readonly budgets: (env: E) => Budgets;
	/** The core of each workspace. */
	readonly boards: (env: E) => MessagesCores;
}

/** Messages' edge, as a deployment mounts it. */
export interface MessagesUnit<E extends MessagesEnv> {
	/**
	 * Answers a request under /messages/, or for the Messages MCP server's protected resource
	 * metadata, or null for any other path, so a mounting edge falls through.
	 */
	readonly fetch: (request: Request, env: E, ctx: ExecutionContext) => Promise<Response | null>;
}

/**
 * A service binding to a Worker's `MessagesCore` entrypoint, as the RPC it serves, for a `boards`
 * port: `of: () => messagesCoreOf(env.MESSAGES_CORE)`, as the server's `rpcOf` is for its cores. A
 * binding that names its Worker's entrypoint is typed as a plain `Fetcher`, which says nothing of the
 * entrypoint's methods.
 */
export const messagesCoreOf = (binding: Fetcher): MessagesCoreRpc =>
	// SAFETY: a boards port's binding names a Worker's `MessagesCore` entrypoint, which serves
	// MessagesCoreRpc.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- published: a deployment hands in its binding as the plain Fetcher the platform types it, which no type relates to the RPC its core serves
	binding as unknown as MessagesCoreRpc;
