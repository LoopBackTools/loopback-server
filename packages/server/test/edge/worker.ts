// The edge's tests run against the edge as a deployment exports it, beside the core it calls.
import { REVISION } from "@loopbacktools/contract/schema";
import { Core } from "../../src/core/index.ts";
import { createEdge } from "../../src/edge/index.ts";
import { PORTS } from "./deployment.ts";

export default createEdge(PORTS);
export { Core, Person, Space } from "../../src/core/index.ts";

/** A core one revision behind the edge, as one is until its own deploy lands. */
export class OldCore extends Core {
	override async revision() {
		return REVISION - 1;
	}
}

/**
 * A core that answers an event socket's upgrade with the headers the edge forwarded it, as JSON, so a
 * test can read what the edge passed on.
 */
export class EchoCore extends Core {
	override async fetch(request: Request) {
		return Response.json(Object.fromEntries(request.headers));
	}
}
