import { deploymentFrom } from "./deployment.ts";
import type { Deployment } from "./deployment.ts";
import { appOf } from "./http.ts";
import type { EdgeEnv, EdgePorts } from "./ports.ts";

/** The Worker an edge is: a `fetch` for each request, in the environment the runtime hands it. */
interface EdgeWorker<E> {
	fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
}

/**
 * The edge a deployment exports as its Worker: the contract's routes in front of each workspace's
 * core, behind the deployment's gate. Its app is built here, once per isolate; each port is read
 * once for each environment the Worker is handed, and what it gives is kept for every request after.
 */
export const createEdge = <E extends EdgeEnv>(ports: EdgePorts<E>): EdgeWorker<E> => {
	const deployments = new WeakMap<object, Deployment>();

	const app = appOf((env) => {
		let deployment = deployments.get(env);

		if (deployment === undefined) {
			// SAFETY: the app's environment is the one `fetch` was handed, which is an `E`.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the app's routes take the env as the EdgeEnv they read; making the deployment in fetch, where the env is an E, would read every port for requests no route asks a deployment of
			deployment = deploymentFrom(ports, env as E);
			deployments.set(env, deployment);
		}

		return deployment;
	});

	return {
		fetch: async (request, env, ctx) => app.fetch(request, env, ctx),
	};
};
