// The edge's tests run against the edge as a deployment exports it, beside the core it calls, its
// stores reading the clock a test holds for its workspace (`../core/clock.ts`).
import type { Me } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { AskChange } from "@loopbacktools/contract/schema";
import { exports } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import type { Clock } from "effect";
import {
	AskEvents,
	AskEventsUnavailable,
	Core,
	Space as CoreSpace,
	withAskEvents,
} from "../../src/core/index.ts";
import type { CallEnvelope, OperationName } from "../../src/core/space/rpc.ts";
import type { StoreNamespaces } from "../../src/core/spaces.ts";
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

/** What the test Worker records, and how a test steers it. */
interface Recording {
	readonly published: Array<Array<AskChange>>;
	accepting: boolean;
	unready: string | undefined;
	unreadyMarks: Readonly<Record<string, boolean>> | undefined;
	unreachable: string | undefined;
}

/**
 * Every batch the deployment's ask-events port has taken, in order, from every store, and whether it
 * takes the next: read each time the port is called, so a test turns it off and on between calls.
 * While `unready` holds words, a person's store fails as it gets ready, with an error quoting them,
 * which carries the marks `unreadyMarks` holds, as the platform marks a reset it says may be tried
 * again. While `unreachable` holds words, a person's store rejects every call, as the platform
 * rejects a call to an object it can't reach, with an error quoting them.
 */
const recording: Recording = {
	published: [],
	accepting: true,
	unready: undefined,
	unreadyMarks: undefined,
	unreachable: undefined,
};

/** An ask-events port that keeps each batch it is handed, or refuses it while it isn't accepting. */
const recorder = Layer.succeed(
	AskEvents,
	AskEvents.of({
		publish: (changes) =>
			Effect.suspend(() =>
				recording.accepting
					? Effect.sync(() => {
							recording.published.push([...changes]);
						})
					: Effect.fail(new AskEventsUnavailable({ reason: "The recording port is refusing." })),
			),
	}),
);

/**
 * What a reply's words begin with when its store is to fail as it reads them, as a store fails on a
 * foreign error: it reads them with `JSON.parse`, whose `SyntaxError` quotes them.
 */
export const GARBLED = "garbled ";

/** The words of a reply among a call's arguments that begin with `GARBLED`, if any do. */
const garbledIn = (args: ReadonlyArray<unknown>): string | undefined => {
	const found = new RegExp(String.raw`"(${GARBLED}[^"\\]*)"`).exec(JSON.stringify(args));

	return found?.[1];
};

/**
 * A person's store as a host that takes the changes to its asks exports it: `withAskEvents`, given
 * a port that records what it takes, for a test to read and steer through the store. A reply whose
 * words begin with `GARBLED` dies as the store reads it, with the `SyntaxError` that `JSON.parse` of
 * the words throws, which quotes them: a foreign error holding what someone wrote, deep in a store.
 */
export class Person extends withAskEvents(() => recorder) {
	readonly recording = recording;
	#garbled: string | undefined;

	override async call(method: OperationName, args: ReadonlyArray<unknown>, envelope: CallEnvelope) {
		const { unreachable } = recording;

		if (unreachable !== undefined) {
			throw new Error(`internal error; reference = ${unreachable}`);
		}

		this.#garbled = method === "reply" ? garbledIn(args) : undefined;

		return super.call(method, args, envelope);
	}

	protected override async ready(): Promise<void> {
		const { unready, unreadyMarks } = recording;

		if (unready !== undefined) {
			throw Object.assign(new Error(`The store isn't ready: ${unready}`), unreadyMarks);
		}

		await super.ready();
	}

	protected override reading(reader: Me) {
		const garbled = this.#garbled;
		this.#garbled = undefined;

		return garbled === undefined
			? super.reading(reader)
			: Effect.sync(
					// SAFETY: a test garbles the reader on purpose, as the JSON of a reader the store reads
					// as a Me, to see what the store does with it.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the garbled reader is handed on unchecked, which is the point: checking it would refuse what the test means the store to meet
					() => JSON.parse(garbled) as Me,
				);
	}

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
 * A core made moments ago, as it is for its first seconds: its Worker's `Person` class isn't bound
 * yet, and its `Space` is.
 */
export class UnboundCore extends Core {
	protected static override readonly stores: StoreNamespaces = {
		space: () => exports.Space,
		person: () => undefined,
	};
}

/** What a misplaced core's `LOOPBACK_STORE_LOCATION` is set to: no location at all. */
export const MISPLACED = "the-moon";

/** A core deployed with a `LOOPBACK_STORE_LOCATION` that is no location (`MISPLACED`). */
export class MisplacedCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, LOOPBACK_STORE_LOCATION: MISPLACED });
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
