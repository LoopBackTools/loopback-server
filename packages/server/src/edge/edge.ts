import { OLDEST_SERVED } from "@loopbacktools/contract";
import type { ServedRevisions } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { withoutStrayBody } from "../body.ts";
import { deploymentFrom } from "./deployment.ts";
import type { Deployment } from "./deployment.ts";
import { appOf, OWN_PATHS } from "./http.ts";
import { skillsOf } from "./mcp/skills.ts";
import { edgePaths, mountDeclarations, mountHeaders } from "./mount.ts";
import type { EdgePaths, Mount } from "./mount.ts";
import type { EdgeEnv, EdgePorts } from "./ports.ts";

/**
 * The Worker an edge is: a `fetch` for each request, in the environment the runtime hands it, and the
 * paths it serves, for a deployment's router: `workerFirst`, each as a `run_worker_first` pattern,
 * its own routes' and then each mount's, and `isEdgePath(pathname)`, whether one of them takes a
 * path, which works handed on alone, as `paths.filter(edge.isEdgePath)` hands it.
 */
interface EdgeWorker<E> {
	fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
	readonly isEdgePath: (pathname: string) => boolean;
	readonly workerFirst: ReadonlyArray<string>;
}

/**
 * An edge's Worker, as a deployment exports it as its default. A binding to the default entrypoint
 * reaches each own property of an object default export, and nothing its class has (SC-RPC-1,
 * `test/core/served.ts`): `fetch`, its one own property, it reaches as a request, and the paths are
 * the class's getters, so it reaches no call of the edge's. `isEdgePath` is a getter of the paths'
 * own predicate, which needs no `this`, so it works handed on alone.
 */
class Edge<E> implements EdgeWorker<E> {
	readonly fetch: EdgeWorker<E>["fetch"];
	readonly #paths: EdgePaths;

	constructor(fetch: EdgeWorker<E>["fetch"], paths: EdgePaths) {
		this.fetch = fetch;
		this.#paths = paths;
	}

	get workerFirst(): ReadonlyArray<string> {
		return this.#paths.workerFirst;
	}

	get isEdgePath(): (pathname: string) => boolean {
		return this.#paths.isEdgePath;
	}
}

/** The revisions of the inbox's contract an edge serves: every one from the oldest it still does. */
const SERVED: ServedRevisions = { oldest: OLDEST_SERVED, latest: REVISION };

/**
 * The edge a deployment exports as its Worker: the contract's routes in front of each workspace's
 * core, behind the deployment's gate, and each of its mounts' paths behind the same gate, with each
 * mount's part of the MCP server beside the inbox's on the edge's one `/mcp`. Its app and its paths
 * are built here, once per isolate, and a mistake in the mounts is refused here: in their paths
 * (`edgePaths`), their skills' folders (`skillsOf`), the tools and extensions they declare
 * (`mountDeclarations`) and the headers their paths speak (`mountHeaders`). Each port is read once for each environment the Worker is handed, and what it
 * gives is kept for every request after, and each mount is asked, request by request, what it serves
 * the caller.
 */
export const createEdge = <E extends EdgeEnv>(
	ports: EdgePorts<E>,
	mounts: ReadonlyArray<Mount<E>> = [],
): EdgeWorker<E> => edgeServing(SERVED, ports, mounts);

/**
 * `createEdge`'s edge, serving `revisions` of the inbox's contract. The edge a deployment makes serves
 * those its code does; a test makes one whose latest is later than a client's, as every edge's is to an
 * app installed before it.
 */
export const edgeServing = <E extends EdgeEnv>(
	revisions: ServedRevisions,
	ports: EdgePorts<E>,
	mounts: ReadonlyArray<Mount<E>> = [],
): EdgeWorker<E> => {
	const deployments = new WeakMap<object, Deployment>();
	const paths = edgePaths(OWN_PATHS, mounts);
	const mcpMounts = { skills: skillsOf(mounts), declared: mountDeclarations(mounts) };
	const headers = mountHeaders(mounts);

	const app = appOf(
		(env) => {
			let deployment = deployments.get(env);

			if (deployment === undefined) {
				// SAFETY: the app's environment is the one `fetch` was handed, which is an `E`.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the app's routes take the env as the EdgeEnv they read; making the deployment in fetch, where the env is an E, would read every port for requests no route asks a deployment of
				deployment = deploymentFrom(ports, env as E, mounts, mcpMounts);
				deployments.set(env, deployment);
			}

			return deployment;
		},
		paths.mountAt,
		headers,
		revisions,
	);

	return new Edge(
		async (request, env, ctx) => app.fetch(withoutStrayBody(request), env, ctx),
		paths,
	);
};
