import type { Caller, CoreCalls } from "../rpc/types.ts";
import type { Budgets } from "./budgets.ts";
import type { Looking } from "./looking.ts";
import type { Access, FeedbackSink, Inbox, People, Refusal } from "./ports.ts";

/**
 * What the generated routes pass every handler: who is calling, the way to their workspace's core,
 * and what a handler needs to know of the request. Built per request, once the whole of it is in; the
 * handlers are not.
 *
 * A call acts for its caller only while the credential that let them in lasts. So a call is made only
 * for a caller still let in, and everything it acts through, its core, the people, the feedback sink
 * and the inbox's addresses, looks again as it is called (`Looking`), however long the call has waited
 * since. The deployment keeps each of them to itself (`Deployment.call`), so a handler has no other
 * way to one.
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
	readonly core: (workspace: string) => Promise<Looking<CoreCalls>>;
	/** The edge's own origin, which the inbox and upload addresses are on. */
	readonly origin: string;
	/**
	 * Aborts when the caller goes: the signal of the request as the runtime handed it to the edge,
	 * never of one a library rebuilt it into, whose signal follows the runtime's only as that library
	 * wires it. The runtime aborts it on a client's disconnect only with the `enable_request_signal`
	 * compatibility flag, or a compatibility date of 2026-11-17 or later. On MCP the SDK's signal for
	 * the call is heard too (`waitOn`).
	 */
	readonly signal: AbortSignal;
	/** When the credential that let the caller in runs out, in ms since the epoch: a wait ends before. */
	readonly expiresAt: number;
	readonly requestId: string;
	/**
	 * The revision of the contract the caller is answered in, as every answer to the request names it
	 * (`answeredRevision`): the caller's own where the edge serves it. What `GET /version` answers.
	 */
	readonly revision: number;
	readonly inbox: Looking<Inbox>;
	/**
	 * Who the deployment's groups can hold and its threads be shared with, in the workspace an
	 * access opens.
	 */
	readonly people: Looking<People>;
	/**
	 * Where agents' feedback goes (`submit_feedback`), or none, when the deployment has nowhere to
	 * send it: the tool is then unlisted, and its route not found.
	 */
	readonly feedback: Looking<FeedbackSink> | undefined;
	readonly budgets: Budgets;
	/**
	 * When the deploy of this edge was made, as it names it on every answer (`Loopback-Build`), and
	 * none where its environment doesn't say: the caller's `edgeBuild`, and what `GET /version`
	 * answers.
	 */
	readonly build: string | undefined;
	/**
	 * Why the deployment refused the caller new asks, when it did, or all, on the route of a hook's
	 * call that puts a decision to the person. The call is served, and an operation that opens an ask
	 * only continues what is started, and is refused otherwise.
	 */
	readonly refusedNewAsks?: Refusal;
	/**
	 * Why the deployment refused the caller all, on the route of a hook that only tells: the call is
	 * served, answered nothing, and no core hears of it (`AgentCaller.refusedAll`).
	 */
	readonly refusedAll?: Refusal;
}
