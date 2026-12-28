import type { Schema } from "effect";
import { EVENTS } from "../log/events.ts";
import { EDGE } from "../log/server.ts";
import { buildOf } from "../restart.ts";
import { coreCalls } from "../rpc/calls.ts";
import type { Caller } from "../rpc/types.ts";
import type { Budgets } from "./budgets.ts";
import type { EdgeCall } from "./call.ts";
import { looking, stillIn } from "./looking.ts";
import { needs } from "./mcp/needs.ts";
import { mcpOf } from "./mcp/server.ts";
import type { McpMounts } from "./mcp/server.ts";
import type { McpPart, Mount, MountOpens, MountServed } from "./mount.ts";
import type {
	Admit,
	Admitted,
	Cores,
	EdgeEnv,
	EdgePorts,
	FeedbackSink,
	Gate,
	Inbox,
	Meter,
	People,
	RequestScope,
} from "./ports.ts";
import { revisionCheck } from "./revision.ts";
import type { RevisionCheck } from "./revision.ts";
import { logUnhandled } from "./run.ts";

/** What a deployment's calls are made of: the ports a call acts through, and what shapes it. */
interface Calling {
	readonly cores: Cores;
	readonly budgets: Budgets;
	readonly inbox: Inbox;
	readonly people: People;
	readonly meter: Meter | undefined;
	/** Where agents' feedback goes, or none, when the deployment has nowhere to send it. */
	readonly feedback: FeedbackSink | undefined;
	/**
	 * Whether a workspace's core speaks this edge's revision: asked once for a workspace a gate vouched
	 * for, and on each call for one read from an address.
	 */
	readonly checkRevision: RevisionCheck;
	readonly build: string | undefined;
}

/**
 * A deployment, as one environment reads it: what every request served from it shares. The ports a
 * call acts through, its cores, its people, its feedback sink, its inbox's addresses and its meter,
 * are in `call` alone, so a route reaches one only through a call, which looks whether its caller is
 * still let in.
 */
export interface Deployment {
	readonly gate: Gate;
	/** Where the person's inbox is, for what the edge says of itself and the origins it lets in. */
	readonly inbox: Pick<Inbox, "home">;
	readonly admit: Admit | undefined;
	/**
	 * How long a request's body may take to come in (`Budgets.bodyMs`): read before the request's call is
	 * made, as that is made only once the whole of the request is in.
	 */
	readonly bodyMs: number;
	/**
	 * One request's call, for the caller the gate let in, or for no one (`callsOf`). It is made once the
	 * whole of the request is in: for a caller whose credential has run out by then it isn't, and
	 * `Unauthorized` is thrown. `revision` is the one every answer to the request says.
	 */
	readonly call: (
		request: Request,
		scope: RequestScope,
		admitted: Admitted | null,
		revision: number,
	) => EdgeCall;
	/**
	 * The MCP endpoint, for this deployment's budgets and the edge's mounts: serves a request the gate
	 * let in, with the parts of the mounts that serve the caller.
	 */
	readonly mcp: ReturnType<typeof mcpOf>;
	/**
	 * The edge's mounts, by their names, in the order the deployment gave them: what each serves a
	 * caller the gate let in, in this environment (`serving`).
	 */
	readonly mounts: ReadonlyMap<string, Serving>;
	/**
	 * How each mount that opens a browser's socket for a ticket's holder does it in this environment,
	 * by its name, read as it is first needed and then kept (`Mount.opens`).
	 */
	readonly opens: ReadonlyMap<string, () => MountOpens>;
	/**
	 * When the deploy of this edge was made, its version metadata's timestamp (`buildOf`), if its
	 * environment says: what the edge names itself by on every answer (`Loopback-Build`), to the core
	 * on every call and socket upgrade, and at `GET /version`.
	 */
	readonly build: string | undefined;
}

/** What a mount serves a caller the gate let in, for one request, or `undefined` for nothing. */
interface Serving {
	/** At its paths. What the mount throws, as it is asked whom it serves, is thrown. */
	readonly paths: (admitted: Admitted, scope: RequestScope) => Promise<MountServed | undefined>;
	/**
	 * On `/mcp`, where it is one of several: nothing for a request whose `body` doesn't need its part
	 * (`needs`), which then isn't held up by whom it serves, nor for a caller it doesn't offer its part, nor
	 * where it can't say whom it serves, which is logged, so that the caller still has the rest.
	 */
	readonly part: (
		admitted: Admitted,
		scope: RequestScope,
		body: Schema.Json | undefined,
	) => Promise<McpPart | undefined>;
}

/** What `read` gives, read as it is first needed and then kept: one that throws is read again. */
const once = <A>(read: () => A): (() => A) => {
	let kept: { readonly value: A } | undefined;

	return () => {
		kept ??= { value: read() };

		return kept.value;
	};
};

/**
 * How a mount serves each caller in `env`: whom it serves and its cores are read from the environment
 * here, and the mount is handed the caller's call, whose core looks whether they are still let in, as
 * it is reached and at each call to it (`Looking`). It looks first itself, as the edge's own calls do
 * (`callsOf`): who a caller is comes before what they may do, so one whose credential ran out during
 * the request is answered the edge's 401, and the mount is asked nothing. It looks once more when the
 * mount has said whom it serves, which may have taken it a while.
 */
const serving = <E extends EdgeEnv>(
	mount: Mount<E>,
	env: E,
	budgets: Budgets,
	people: People,
): Serving => {
	const serves = once(() => mount.serves?.(env));
	const offers = once(() => mount.offers?.(env));
	const cores = once(() => mount.cores(env));

	// Kept for no one: what it answers is of this caller alone. Only `true` lets them in, so neither an
	// answer nobody waited for nor one of another type does.
	const isServed = async (admitted: Admitted) => {
		stillIn(admitted);

		const whom = serves();
		const is = whom === undefined || (await whom(admitted)) === true;

		stillIn(admitted);

		return is;
	};

	const isOffered = (admitted: Admitted) => {
		const whom = offers();

		return whom === undefined || whom(admitted) === true;
	};

	const served = (admitted: Admitted, scope: RequestScope) => {
		const look = () => {
			stillIn(admitted);
		};

		let reached: object | undefined;

		return mount.serve({
			...scope,
			admitted,
			budgets,
			core: async () => {
				look();

				reached ??= await cores()(admitted.access, scope.requestId);

				return looking(reached, look);
			},
			people: looking(people, look),
		});
	};

	return {
		paths: async (admitted, scope) =>
			(await isServed(admitted)) ? served(admitted, scope) : undefined,
		part: async (admitted, scope, body) => {
			// Whose a task is, a part says by the task's id alone.
			if (!needs(body, mount, (taskId) => served(admitted, scope).mcp.owns(taskId))) {
				return undefined;
			}

			let is = false;

			try {
				is = isOffered(admitted) && (await isServed(admitted));
			} catch (error) {
				// Who a caller is comes first here too: one whose credential ran out is refused the request.
				stillIn(admitted);
				logUnhandled(error, scope.requestId);
			}

			return is ? served(admitted, scope).mcp : undefined;
		},
	};
};

/**
 * Reads each of a deployment's ports from an environment, once, and builds what they shape, its
 * mounts among it, each in that environment, and its MCP endpoint, with what the mounts bring it
 * (`McpMounts`), which the edge checked as it was made.
 */
export const deploymentFrom = <E extends EdgeEnv>(
	ports: EdgePorts<E>,
	env: E,
	mounts: ReadonlyArray<Mount<E>>,
	mcpMounts: McpMounts,
): Deployment => {
	const gate = ports.gate(env);
	const cores = ports.cores(env);
	const budgets = ports.budgets(env);
	const inbox = ports.inbox(env);
	const people = ports.people(env);
	const build = buildOf(env);

	return {
		gate,
		inbox,
		admit: ports.admit?.(env),
		bodyMs: budgets.bodyMs,
		call: callsOf({
			cores,
			budgets,
			inbox,
			people,
			meter: ports.meter?.(env),
			feedback: ports.feedback?.(env),
			checkRevision: revisionCheck(),
			build,
		}),
		mcp: mcpOf(budgets, mcpMounts),
		mounts: new Map(mounts.map((mount) => [mount.name, serving(mount, env, budgets, people)])),
		opens: new Map(
			mounts.flatMap(({ name, opens }) =>
				opens === undefined ? [] : [[name, once(() => opens(env))] as const],
			),
		),
		build,
	};
};

/**
 * Who an upload is from: no one the edge knows. The URL is the credential, and the core checks it.
 * No one signed in, so their sign-in is never recent.
 */
export const ANONYMOUS: Caller = {
	space: "",
	actor: { id: "anonymous" },
	role: "member",
	freshUntil: "never",
};

/**
 * Who the core is told is calling, for a caller the gate let in: their space, who they are, their
 * role, and how recent their sign-in is, as the gate said each.
 */
const callerOf = ({ access, freshUntil }: Admitted): Caller => ({
	space: access.space,
	actor: access.actor,
	role: access.role,
	freshUntil,
});

/** The caller, coming through this edge at `build`, when it has one (`Caller.edgeBuild`). */
const through = (caller: Caller, build: string | undefined): Caller =>
	build === undefined ? caller : { ...caller, edgeBuild: build };

/**
 * How a deployment makes one request's call, for the caller the gate let in, or for no one, whose
 * address is the credential and is the core's to check. It looks first whether the caller is still let
 * in (`stillIn`), and so does each thing the call acts through, every time it is called.
 */
export const callsOf =
	({
		cores,
		budgets,
		inbox,
		people,
		meter,
		feedback,
		checkRevision,
		build,
	}: Calling): Deployment["call"] =>
	(request, scope, admitted, revision) => {
		const look = () => {
			if (admitted !== null) {
				stillIn(admitted);
			}
		};

		look();

		return {
			access: admitted?.access ?? null,
			caller: through(admitted === null ? ANONYMOUS : callerOf(admitted), build),
			core: async (workspace) => {
				// What the gate verified vouches for its own workspace only; any other is read from an
				// address.
				const access =
					admitted !== null && admitted.access.workspace === workspace ? admitted.access : null;

				// Every call is read through the core's adapter, which pages for what the core answered it
				// failed with, naming the request and the call, and the workspace only where a gate vouched
				// for it: one read from an address anyone can type is a stranger's word, and no line holds
				// it.
				const core = coreCalls(cores.of(workspace, access, scope.requestId), {
					service: EDGE,
					event: EVENTS.coreFailed,
					space: access === null ? undefined : workspace,
					requestId: scope.requestId,
				});

				await checkRevision(workspace, core, access);

				return looking(
					meter === undefined ? core : meter(core, { ...scope, workspace, admitted }),
					look,
				);
			},
			origin: new URL(request.url).origin,
			signal: request.signal,
			expiresAt: admitted?.expiresAt ?? Number.POSITIVE_INFINITY,
			requestId: scope.requestId,
			revision,
			inbox: looking(inbox, look),
			people: looking(people, look),
			feedback: feedback === undefined ? undefined : looking(feedback, look),
			budgets,
			build,
		};
	};
