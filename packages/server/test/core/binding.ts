import { env } from "cloudflare:workers";
import type { Core } from "../../src/core/core.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import type { CoreAdapter, CallingAs } from "../../src/rpc/calls.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";

/**
 * Who the tests are as a caller of the core, for the lines the core's adapter writes as it reads a
 * failure: a caller of their own, so no line of theirs is taken for the edge's.
 */
export const TEST_CALLER: CallingAs = {
	service: { name: "loopback-core-test" },
	event: "test.core_failed",
};

/**
 * The core's binding as it carries the calls, `rpc` and the answer's envelope included: what the core
 * answers a caller that reads the wire itself, or names no `rpc`.
 */
// SAFETY: the test project binds CORE to this Worker's own Core entrypoint, which serves CoreRpc.
// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
export const rawCore = () => env.CORE as unknown as CoreRpc;

/**
 * The core as an edge reaches it: `CORE`, a service binding to this Worker's own `Core` entrypoint,
 * so every call crosses a real binding, read through the adapter every caller reads a core through
 * (`coreCalls`), which names `rpc`, reads the answer, and raises what the core answered it failed
 * with as `CallFailed`.
 */
export const core = (): CoreAdapter => coreCalls(rawCore(), TEST_CALLER);

/** The core's binding typed as the entrypoint it binds, for a test of what the runtime makes of it. */
// SAFETY: as for rawCore.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
export const coreService = () => env.CORE as Service<Core>;

/** The core whose deployment hears each pause it takes, over the raw binding (`HookedCore`). */
// SAFETY: the test project binds HOOKED_CORE to this Worker's HookedCore entrypoint, a Core.
// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- as for rawCore
export const hookedCore = () => env.HOOKED_CORE as unknown as CoreRpc;

/**
 * A core made moments ago, as an edge reaches it: `UNBOUND_CORE`, a service binding to this Worker's
 * `UnboundCore` entrypoint, whose Worker's `Person` class isn't bound yet, read through the adapter.
 */
export const unboundCore = (): CoreAdapter =>
	// SAFETY: the test project binds UNBOUND_CORE to this Worker's UnboundCore entrypoint, a Core.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- as for rawCore
	coreCalls(env.UNBOUND_CORE as unknown as CoreRpc, TEST_CALLER);
