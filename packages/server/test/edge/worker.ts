// The edge's tests run against the edge as a deployment exports it, beside the core it calls, its
// stores reading the clock a test holds for its workspace (`../core/clock.ts`).
import { type AskChange, REVISION } from "@loopbacktools/contract/schema";
import { type Clock, Effect, Layer } from "effect";
import { AskEvents, Core, Space as CoreSpace, withAskEvents } from "../../src/core/index.ts";
import { createEdge } from "../../src/edge/index.ts";
import { storeClock } from "../core/clock.ts";
import { PORTS } from "./deployment.ts";

export default createEdge(PORTS);
export { Core } from "../../src/core/index.ts";

/** The workspace's store, as the core exports it, reading the clock its workspace is held at. */
export class Space extends CoreSpace {
	protected override clock(): Clock.Clock {
		return storeClock(this.ctx);
	}
}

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

	protected override clock(): Clock.Clock {
		return storeClock(this.ctx);
	}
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
