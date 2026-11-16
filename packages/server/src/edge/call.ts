import type { Caller, CoreRpc } from "../rpc.ts";
import type { Budgets } from "./budgets.ts";
import type { Access, Inbox, Refusal } from "./ports.ts";

/**
 * What the generated routes pass every handler: who is calling, the way to their workspace's core,
 * and what a handler needs to know of the request. Built per request; the handlers are not.
 */
export interface EdgeCall {
	/** Where the gate opened the request; `null` on the upload route, whose URL is the credential. */
	readonly access: Access | null;
	/** The access's space and actor, as the core is told; no one, in no space, for an upload. */
	readonly caller: Caller;
	/**
	 * The core that holds a workspace, checked to speak this edge's revision, and metered. The cores
	 * port is told the access only for the access's own workspace: any other, as an upload address or
	 * an event ticket names, is one no gate vouched for.
	 */
	readonly core: (workspace: string) => Promise<CoreRpc>;
	/** The edge's own origin, which the inbox and upload addresses are on. */
	readonly origin: string;
	/** Aborts when the caller goes. */
	readonly signal: AbortSignal;
	/** When the credential that let the caller in runs out, in ms since the epoch: a wait ends before. */
	readonly expiresAt: number;
	readonly requestId: string;
	readonly inbox: Inbox;
	readonly budgets: Budgets;
	/**
	 * Why the deployment refused the caller new asks, when it did. The call is served, and an
	 * operation that opens an ask only continues what is started, and is refused otherwise.
	 */
	readonly refusedNewAsks?: Refusal;
}
