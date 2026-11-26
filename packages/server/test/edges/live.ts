// Written by `pnpm pin:edge` (scripts/pin-edge.ts). Repin it rather than edit it.

/**
 * The edge a core must stay readable by: the one deployments run, which a core is moved onto a
 * release ahead of. Its schemas are what it serves a core's REST answers against.
 */
export const LIVE_EDGE = "0.8.0-dev.0.r4.g4f563ae";

export * as schemas from "./0.8.0-dev.0.r4.g4f563ae/schemas.gen.js";
