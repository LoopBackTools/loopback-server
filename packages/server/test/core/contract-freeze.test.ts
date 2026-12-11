import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { Core } from "../../src/core/core.ts";
import { HOST_CALLS } from "../../src/rpc/types.ts";
import r4 from "./contract.r4.json" with { type: "json" };
import hosts from "./host-calls.json" with { type: "json" };
import r5 from "./contract.r5.json" with { type: "json" };
import r6 from "./contract.r6.json" with { type: "json" };

/**
 * What the core serves over RPC, held to what its callers call. A core is deployed before its edge
 * and serves edges at its own revision or older, back to `OLDEST_SERVED`, so a method such an edge
 * calls is never taken away, and this revision's are recorded in `contract.r<N>.json`: changing them
 * means updating the record, in the same revision only until it ships. A host's calls
 * (`HOST_CALLS`) are no edge's, and an older host, after a rollback of it, calls them of a newer
 * core: they are recorded in `host-calls.json`, which may gain a call and never loses one. The
 * revision records, as shipped, hold the host's calls of their day; each is read without them.
 */

/** The host's calls, by name. */
const hostCalls: ReadonlySet<string> = new Set(HOST_CALLS);

/** Whether a method is an edge's to call: not a host's call. */
const forEdges = (name: string) => !hostCalls.has(name);

/** Every method `Core` serves, by name. */
const methods = Object.getOwnPropertyNames(Core.prototype)
	.filter((name) => name !== "constructor")
	.toSorted();

/** The methods `Core` serves an edge, by name. */
const served = methods.filter(forEdges);

/** A revision's recorded methods, by revision. */
interface Recorded {
	readonly [revision: number]: { readonly methods: ReadonlyArray<string> };
}

/**
 * Each revision's recorded methods, by revision. A new revision of the contract fails the first test
 * below until its record is written here.
 */
const recorded: Recorded = {
	4: r4,
	5: r5,
	6: r6,
};

/** The oldest revision whose edges this core still serves: the first, 4. */
const OLDEST_SERVED = 4;

describe("the core's RPC", () => {
	it(`is recorded for this revision of the contract, ${REVISION}, as it is`, () => {
		expect(recorded[REVISION]?.methods.filter(forEdges), `contract.r${REVISION}.json`).toEqual(
			served,
		);
	});

	it.each(
		Object.keys(recorded)
			.map(Number)
			.filter((revision) => revision >= OLDEST_SERVED),
	)("still serves every method an edge at revision %i calls", (revision) => {
		expect(
			recorded[revision]?.methods.filter(forEdges).filter((name) => !served.includes(name)),
		).toEqual([]);
	});
});

describe("the host's calls", () => {
	it("are recorded as they are, a new one as it is added: host-calls.json", () => {
		expect([...HOST_CALLS].toSorted()).toEqual(hosts.calls.toSorted());
	});

	it("still include every call a host ever made, and the core serves each", () => {
		expect(hosts.calls.filter((call) => !hostCalls.has(call))).toEqual([]);
		expect(hosts.calls.filter((call) => !methods.includes(call))).toEqual([]);
	});
});
