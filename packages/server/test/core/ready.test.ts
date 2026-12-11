import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { core, unboundCore } from "./binding.ts";
import { personStores, workspaceStub } from "./stores.ts";

/**
 * A core's readiness, through the binding as a host reaches the core (`ready`): it answers once the
 * workspace's store answers and the people's stores can be reached, and makes no person's store and
 * registers no one, so a host can wait on it for a workspace no one has opened, and its erasure has
 * no store to erase for whoever asked.
 */

/** Who the workspace's store holds, and whose store it has recorded it is, read in place. */
const registryOf = (space: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) => ({
		identity: state.storage.sql.exec("SELECT space, person FROM identity").toArray(),
		people: state.storage.sql.exec("SELECT person FROM people").toArray(),
	}));

/** How many people's stores the core has made. */
const stores = async () => (await listDurableObjectIds(personStores())).length;

/**
 * What a call failed with. An RPC promise is settled into a plain one before anything inspects it:
 * reading a property of an RPC promise pipelines another call, which fails too, unhandled.
 */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: what a call rejects with is unknown, as use-unknown-in-catch-callback-variable has its callback take it, and naming it anything else is an assertion no-unsafe-type-assertion refuses
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
	call.then(
		() => {
			throw new Error("The call succeeded.");
		},
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
		(error: unknown) => error,
	);

describe("a core's readiness", () => {
	it("answers on a workspace no call has reached, which then knows only its own name, with no one registered and no person's store made", async () => {
		const space = crypto.randomUUID();
		const before = await stores();

		await expect(core().ready(space)).resolves.toBeUndefined();

		expect(await registryOf(space)).toEqual({ identity: [{ space, person: "" }], people: [] });
		expect(await stores()).toBe(before);
	});

	it("fails as StoreUnreachable while its Worker's class for the people's stores isn't bound yet, making none", async () => {
		const space = crypto.randomUUID();
		const before = await stores();

		// Answered, never thrown, and raised by the adapter in the caller.
		expect(await failureOf(unboundCore().ready(space))).toMatchObject({
			call: "ready",
			error: { code: "StoreUnreachable", message: "A store didn't answer. The callee logged why." },
		});
		expect(await stores()).toBe(before);
	});
});
