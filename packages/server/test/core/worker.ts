// The core's tests run against the core exactly as a deployment exports it.
import { Effect } from "effect";
import { Person, Space } from "../../src/core/index.ts";
import { Meter } from "./meter.ts";

export { default, Core, Person, Space } from "../../src/core/index.ts";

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

/** A person's store whose SQL is metered from its first statement, for tests of the rows written. */
export class MeteredPerson extends Person {
	readonly meter: Meter;

	constructor(ctx: DurableObjectState, env: unknown) {
		// Installed before the store's own constructor, whose runtime captures `sql.exec`.
		const meter = new Meter(ctx.storage.sql);
		super(ctx, env);
		this.meter = meter;
	}
}
