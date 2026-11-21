import { env } from "cloudflare:workers";
import type { Core } from "../../src/core/core.ts";

/**
 * The core as an edge reaches it: `CORE`, a service binding to this Worker's own `Core` entrypoint,
 * so every call crosses a real binding. A binding that names its Worker by string is typed as a
 * plain `Fetcher`, so it is named here as the entrypoint it binds.
 */
// SAFETY: the test project binds CORE to this Worker's own Core entrypoint.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
export const core = () => env.CORE as Service<Core>;

/**
 * The core as a Workers for Platforms dispatch reaches it: `CORE_DEFAULT`, a service binding to
 * this Worker's default export. Dispatch can't name an entrypoint, so this is the only way in.
 */
// SAFETY: the test project binds CORE_DEFAULT to this Worker's default export, which is Core.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
export const coreByDefault = () => env.CORE_DEFAULT as Service<Core>;

/**
 * A core made moments ago, as an edge reaches it: `UNBOUND_CORE`, a service binding to this Worker's
 * `UnboundCore` entrypoint, whose Worker's `Person` class isn't bound yet.
 */
// SAFETY: the test project binds UNBOUND_CORE to this Worker's UnboundCore entrypoint, a Core.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
export const unboundCore = () => env.UNBOUND_CORE as Service<Core>;
