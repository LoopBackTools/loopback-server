// The edge's tests run against the edge as a deployment exports it, beside the core it calls.
import { type AskChange, REVISION } from "@loopbacktools/contract/schema";
import { Effect, Layer } from "effect";
import { AskEvents, Core, withAskEvents } from "../../src/core/index.ts";
import { createEdge } from "../../src/edge/index.ts";
import { PORTS } from "./deployment.ts";

export default createEdge(PORTS);
export { Core, Space } from "../../src/core/index.ts";

/** Every batch the deployment's ask-events port has taken, in order, from every store. */
const recording: { readonly published: AskChange[][] } = { published: [] };

/** An ask-events port that keeps each batch it is handed. */
const recorder = Layer.succeed(
	AskEvents,
	AskEvents.of({
		publish: (changes) =>
			Effect.sync(() => {
				recording.published.push([...changes]);
			}),
	}),
);

/**
 * A person's store as a host that takes the changes to its asks exports it: `withAskEvents`, given
 * a port that records what it takes, for a test to read through the store.
 */
export class Person extends withAskEvents(() => recorder) {
	readonly recording = recording;
}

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
