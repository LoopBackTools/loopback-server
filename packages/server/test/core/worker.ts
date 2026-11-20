// The core's tests run against the core exactly as a deployment exports it.
import type { AskChange } from "@loopbacktools/contract/schema";
import { Clock, Effect, Layer } from "effect";
import {
	AskEvents,
	AskEventsUnavailable,
	Person,
	Space,
	withAskEvents,
} from "../../src/core/index.ts";
import { Meter } from "./meter.ts";

export { default, Core, Person, Space } from "../../src/core/index.ts";

/**
 * Where a test holds a store's clock: at `at` (ms since the epoch), until the test moves it, or at
 * none, which reads the system's clock. One for each store that has one, read by that store alone.
 */
export interface Held {
	at: number | undefined;
}

/**
 * The clock a store reads from `held`: held still at its moment, or the system's when it holds none.
 * Only the time of day is held: sleeps and elapsed time are the system's, as they are with the global
 * clock faked. A test moves it without faking the global clock, so no other test's body, even one
 * left running past its timeout, moves this store's time, and this test moves no one else's.
 */
const heldClock = (held: () => Held | undefined): Clock.Clock => {
	const system = Clock.Clock.defaultValue();
	const millis = () => held()?.at ?? system.currentTimeMillisUnsafe();
	const nanos = () => {
		const at = held()?.at;
		return at === undefined ? system.currentTimeNanosUnsafe() : BigInt(at) * 1_000_000n;
	};
	return {
		currentTimeMillisUnsafe: millis,
		currentTimeMillis: Effect.sync(millis),
		currentTimeNanosUnsafe: nanos,
		currentTimeNanos: Effect.sync(nanos),
		monotonicTimeNanosUnsafe: () => system.monotonicTimeNanosUnsafe(),
		monotonicTimeNanos: system.monotonicTimeNanos,
		sleep: (duration) => system.sleep(duration),
	};
};

/** A space whose SQL is metered from its first statement, for tests of the rows a call reads. */
export class MeteredSpace extends Space {
	readonly meter: Meter;

	constructor(ctx: DurableObjectState, env: unknown) {
		// Installed before the space's own constructor, whose runtime captures `sql.exec`.
		const meter = new Meter(ctx.storage.sql);
		super(ctx, env);
		this.meter = meter;
	}
}

/**
 * A workspace's store that runs `meanwhile`, once, when an inbox socket's accept has read its
 * reader's groups and before it holds the socket: where a change to a group can land while a socket
 * opens. Everything else is the workspace's store as it is.
 */
export class ParkedSpace extends Space {
	meanwhile: (() => Promise<unknown>) | undefined;

	protected override groupsOf(person: string) {
		return super.groupsOf(person).pipe(
			Effect.tap(() =>
				Effect.promise(async () => {
					const run = this.meanwhile;
					this.meanwhile = undefined;
					await run?.();
				}),
			),
		);
	}
}

/**
 * A person's store whose SQL is metered from its first statement, for tests of the rows written, and
 * whose clock a test can hold (`held`).
 */
export class MeteredPerson extends Person {
	readonly meter: Meter;
	readonly held: Held = { at: undefined };

	constructor(ctx: DurableObjectState, env: unknown) {
		// Installed before the store's own constructor, whose runtime captures `sql.exec`.
		const meter = new Meter(ctx.storage.sql);
		super(ctx, env);
		this.meter = meter;
	}

	// Read while the runtime is built, inside `super`, before `held` is: unheld until then.
	protected override clock(): Clock.Clock {
		return heldClock(() => this.held);
	}
}

/**
 * What the recording port has been handed, one array for each batch it took, and whether it takes
 * the next. One for every recording store in this runtime, read each time the port is called, never
 * when it is built, so a test turns it off and on between calls.
 */
export interface Recording {
	readonly published: AskChange[][];
	accepting: boolean;
}

const recording: Recording = { published: [], accepting: true };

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
 * A person's store whose host gives it the ask-events port: one that records what it takes. A test
 * can hold its clock (`held`).
 */
export class RecordingPerson extends withAskEvents(() => recorder) {
	/** What the recording port has been handed, for a test to read and steer. */
	readonly recording = recording;
	readonly held: Held = { at: undefined };

	// Read while the runtime is built, inside `super`, before `held` is: unheld until then.
	protected override clock(): Clock.Clock {
		return heldClock(() => this.held);
	}
}
