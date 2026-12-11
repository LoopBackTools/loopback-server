import type { Role } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { Caller as EdgeCaller } from "../../src/rpc/index.ts";
import type { Caller } from "../../src/core/space/rpc.ts";

/** The tests' own code, naming no build, so no space ever finds it newer than itself. */
export const caller: Caller = { revision: REVISION };

/**
 * Who an edge's gate lets in, as the core's entrypoint is called: `person` acting in `space`, with
 * `role`, from a gate with no sign-in to bound, as the token gate is. The space is a fresh one unless
 * named, so a test never meets another's asks.
 */
export const callerFor = (
	person: string,
	space: string = crypto.randomUUID(),
	role: Role = "owner",
): EdgeCaller => ({ space, actor: { id: person }, role, freshUntil: "unbounded" });
