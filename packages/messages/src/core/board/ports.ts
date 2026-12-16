import type { Layer } from "effect";
import type { ThreadCounts } from "../thread-counts.ts";
import { Board } from "./object.ts";

/**
 * The `Board` a deployment exports in place of the core's to count its boards' new threads:
 * `export const Board = withThreadCounts((env: Env) => …)`, where `ports(env)` is the layer that
 * serves the count port (`ThreadCounts`), built from the Worker's own `env`, as the server's stores are
 * given theirs (`withPorts` in packages/server/src/core/space/ports.ts). The core hands `ports` the
 * Worker's `env` as it came, typed as its deployment types it.
 */
export const withThreadCounts = (ports: (env: never) => Layer.Layer<ThreadCounts>): typeof Board =>
	class extends Board {
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
		constructor(ctx: DurableObjectState, env: unknown) {
			// SAFETY: `ports` is the deployment's own, typed by its Env, and the env is the one the
			// platform hands the deployment's class, so it is the deployment's Env.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: ports takes the env as never so a deployment's (env: Env) => … is one
			super(ctx, env, ports(env as never));
		}
	};
