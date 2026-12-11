import type { Layer } from "effect";
import type { Attention } from "../domain/attention.ts";
import type { AskEvents } from "../domain/events.ts";
import { Space } from "./object.ts";
import type { HostPorts } from "./object.ts";
import { Person } from "./person.ts";

/** Both kinds of store, as a deployment exports them in place of the core's. */
export interface PortedStores {
	readonly Person: typeof Person;
	readonly Space: typeof Space;
}

/**
 * Both kinds of store, given their host's ports: `provide(env)` is the layer that serves the
 * ask-events port, the attention port, or both, built from the Worker's own `env`. A deployment
 * exports them as `Person` and `Space` in place of the core's:
 * `export const { Person, Space } = withPorts((env: Env) => …)`. Each class is
 * `class extends Person { constructor(ctx, env) { super(ctx, env, provide(env)) } }`, and so for
 * `Space`. The core hands `provide` the Worker's `env` as it came, typed as its deployment types it.
 */
export function withPorts<Ports extends AskEvents | Attention>(
	provide: (env: never) => Layer.Layer<Ports>,
): PortedStores;

export function withPorts(provide: (env: never) => HostPorts): PortedStores {
	return {
		Person: class extends Person {
			// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
			constructor(ctx: DurableObjectState, env: unknown) {
				// SAFETY: `provide` is the deployment's own, typed by its Env, and the env is the one the
				// platform hands the deployment's class, so it is the deployment's Env.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: provide takes the env as never so a deployment's (env: Env) => … is one, and typing it otherwise would change withPorts' API
				super(ctx, env, provide(env as never));
			}
		},
		Space: class extends Space {
			// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: as Person's, above
			constructor(ctx: DurableObjectState, env: unknown) {
				// SAFETY: as Person's, above.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: as Person's, above
				super(ctx, env, provide(env as never));
			}
		},
	};
}
