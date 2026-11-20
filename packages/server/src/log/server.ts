import { VERSION } from "./generated/version.gen.ts";
import type { Service } from "./line.ts";

/**
 * The server's own services, as its lines name them: the core, as every deployment runs it under
 * whatever script name it's given, and the edge, inside the deployment's Worker. Both name this
 * release of the server as their version.
 */
export const CORE: Service = { name: "loopback-core", version: VERSION };
export const EDGE: Service = { name: "loopback-edge", version: VERSION };
