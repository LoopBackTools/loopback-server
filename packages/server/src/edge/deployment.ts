import type { Caller } from "../rpc.ts";
import type { Budgets } from "./budgets.ts";
import type { EdgeCall } from "./call.ts";
import { mcpOf } from "./mcp/server.ts";
import type {
	Admit,
	Admitted,
	Cores,
	EdgeEnv,
	EdgePorts,
	Gate,
	Inbox,
	Meter,
	People,
	RequestScope,
} from "./ports.ts";
import { revisionCheck } from "./revision.ts";
import type { RevisionCheck } from "./revision.ts";
import { calling } from "./run.ts";

/** A deployment's ports, read from one environment: what every request served from it shares. */
export interface Deployment {
	readonly gate: Gate;
	readonly cores: Cores;
	readonly budgets: Budgets;
	readonly inbox: Inbox;
	readonly people: People;
	readonly admit: Admit | undefined;
	readonly meter: Meter | undefined;
	/**
	 * Whether a workspace's core speaks this edge's revision: asked once for a workspace a gate vouched
	 * for, and on each call for one read from an address.
	 */
	readonly checkRevision: RevisionCheck;
	/** The MCP endpoint, for this deployment's budgets: serves a request the gate let in. */
	readonly mcp: ReturnType<typeof mcpOf>;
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
		people: ports.people(env),
		admit: ports.admit?.(env),
		meter: ports.meter?.(env),
		checkRevision: revisionCheck(),
		mcp: mcpOf(budgets),
	};
};

/** Who an upload is from: no one the edge knows. The URL is the credential, and the core checks it. */
export const ANONYMOUS: Caller = { space: "", actor: { id: "anonymous" }, role: "member" };

/**
 * Who the core is told is calling, for a caller the gate let in: their space, who they are and their
 * role, and, where the gate asks for a recent sign-in, until when theirs is recent enough.
 */
const callerOf = (admitted: Admitted): Caller => {
	const { access, freshUntil } = admitted;
	const caller: Caller = { space: access.space, actor: access.actor, role: access.role };

	return freshUntil === undefined ? caller : { ...caller, freshUntil };
};

/** One request's call, in a deployment, for the caller the gate let in, or for no one. */
export const callFor = (
	deployment: Deployment,
	request: Request,
	scope: RequestScope,
	admitted: Admitted | null,
): EdgeCall => ({
	access: admitted?.access ?? null,
	caller: admitted === null ? ANONYMOUS : callerOf(admitted),
	core: async (workspace) => {
		// What the gate verified vouches for its own workspace only; any other is read from an address.
		const access =
			admitted !== null && admitted.access.workspace === workspace ? admitted.access : null;

		// Each call that fails over RPC is named, for the line the edge writes of it.
		const core = calling(deployment.cores.of(workspace, access), workspace, access !== null);
		await deployment.checkRevision(workspace, core, access);

		return deployment.meter === undefined
			? core
			: deployment.meter(core, { ...scope, workspace, admitted });
	},
	origin: new URL(request.url).origin,
	signal: request.signal,
	expiresAt: admitted?.expiresAt ?? Number.POSITIVE_INFINITY,
	requestId: scope.requestId,
	inbox: deployment.inbox,
	people: deployment.people,
	budgets: deployment.budgets,
});
