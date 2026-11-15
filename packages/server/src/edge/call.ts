import type { Caller, CoreRpc } from "../rpc.ts";
import type { Budgets } from "./budgets.ts";
import { makeMcp } from "./mcp/server.ts";
import type {
	Access,
	Admit,
	Admitted,
	Cores,
	EdgeEnv,
	EdgePorts,
	Gate,
	Inbox,
	Meter,
	RequestScope,
} from "./ports.ts";
import { makeRevisionCheck } from "./revision.ts";

/**
 * What the generated routes pass every handler: who is calling, the way to their workspace's core,
 * and what a handler needs to know of the request. Built per request; the handlers are not.
 */
export interface EdgeCall {
	/** Where the gate opened the request; `null` on the upload route, whose URL is the credential. */
	readonly access: Access | null;
	/** The access's space and actor, as the core is told; no one, in no space, for an upload. */
	readonly caller: Caller;
	/** The core that holds a workspace, checked to speak this edge's revision, and metered. */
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
}

/** A deployment's ports, read from one environment: what every request served from it shares. */
export interface Deployment {
	readonly gate: Gate;
	readonly cores: Cores;
	readonly budgets: Budgets;
	readonly inbox: Inbox;
	readonly admit: Admit | undefined;
	readonly meter: Meter | undefined;
	/** Whether a workspace's core speaks this edge's revision, asked once per workspace. */
	readonly checkRevision: (workspace: string, core: CoreRpc) => Promise<void>;
	/** The MCP endpoint, for this deployment's budgets: serves a request the gate let in. */
	readonly mcp: ReturnType<typeof makeMcp>;
}

/** Reads each of a deployment's ports from an environment, once, and builds what they shape. */
export const deploymentFrom = <E extends EdgeEnv>(ports: EdgePorts<E>, env: E): Deployment => {
	const gate = ports.gate(env);
	const cores = ports.cores(env);
	const budgets = ports.budgets(env);
	return {
		gate,
		cores,
		budgets,
		inbox: ports.inbox(env),
		admit: ports.admit?.(env),
		meter: ports.meter?.(env),
		checkRevision: makeRevisionCheck(),
		mcp: makeMcp(budgets),
	};
};

/** Who an upload is from: no one the edge knows. The URL is the credential, and the core checks it. */
export const ANONYMOUS: Caller = { space: "", actor: { id: "anonymous" } };

/** One request's call, in a deployment, for the caller the gate let in, or for no one. */
export const callFor = (
	deployment: Deployment,
	request: Request,
	scope: RequestScope,
	admitted: Admitted | null,
): EdgeCall => ({
	access: admitted?.access ?? null,
	caller:
		admitted === null ? ANONYMOUS : { space: admitted.access.space, actor: admitted.access.actor },
	core: async (workspace) => {
		const core = deployment.cores.of(workspace);
		await deployment.checkRevision(workspace, core);
		return deployment.meter === undefined ? core : deployment.meter(core, scope);
	},
	origin: new URL(request.url).origin,
	signal: request.signal,
	expiresAt: admitted?.expiresAt ?? Number.POSITIVE_INFINITY,
	requestId: scope.requestId,
	inbox: deployment.inbox,
	budgets: deployment.budgets,
});
