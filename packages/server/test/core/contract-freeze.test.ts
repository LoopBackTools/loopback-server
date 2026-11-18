import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { Core } from "../../src/core/core.ts";
import r2 from "./contract.r2.json" with { type: "json" };
import r3 from "./contract.r3.json" with { type: "json" };
import r4 from "./contract.r4.json" with { type: "json" };

/**
 * What the core serves an edge over RPC, held to the contract's revisions. A core is deployed before
 * its edge and serves edges at its own revision or older, back to `OLDEST_SERVED`, so a method such
 * an edge calls is never taken away, and this revision's are recorded in `contract.r<N>.json`:
 * changing them means updating the record, in the same revision only until it ships.
 */

/** The methods `Core` serves, by name. */
const served = Object.getOwnPropertyNames(Core.prototype)
	.filter((name) => name !== "constructor")
	.toSorted();

/**
 * Each revision's recorded methods, by revision. A new revision of the contract fails the first test
 * below until its record is written here.
 */
const recorded: Readonly<Record<number, { readonly methods: readonly string[] }>> = {
	2: r2,
	3: r3,
	4: r4,
};

/**
 * The oldest revision whose edges this core still serves. Revision 4 broke the agent surface on
 * purpose, before anything launched: its tools are reshaped rather than grown, and an edge before it
 * is never deployed beside a core at it. Revisions 2 and 3 stay recorded as what they were.
 */
const OLDEST_SERVED = 4;

describe("the core's RPC", () => {
	it(`is recorded for this revision of the contract, ${REVISION}, as it is`, () => {
		expect(recorded[REVISION]?.methods, `contract.r${REVISION}.json`).toEqual(served);
	});

	it.each(
		Object.keys(recorded)
			.map(Number)
			.filter((revision) => revision >= OLDEST_SERVED),
	)("still serves every method an edge at revision %i calls", (revision) => {
		expect(recorded[revision]?.methods.filter((name) => !served.includes(name))).toEqual([]);
	});
});
