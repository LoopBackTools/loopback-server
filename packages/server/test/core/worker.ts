// The core's tests run against the core exactly as a deployment exports it.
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
