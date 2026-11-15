import { describe, expect, it } from "vitest";
import { coreOnFirstUse } from "../../src/edge/agent.ts";
import type { CoreRpc } from "../../src/rpc.ts";

describe("a core reached on first use", () => {
	it("is reached once, however many times the call asks for it", async () => {
		const core = { revision: async () => 3 } as unknown as CoreRpc;
		let reached = 0;
		const lazy = coreOnFirstUse(async () => {
			reached += 1;
			return core;
		});
		expect(reached).toBe(0);
		const [first, second] = await Promise.all([lazy(), lazy()]);
		expect(first).toBe(core);
		expect(second).toBe(core);
		expect(await lazy()).toBe(core);
		expect(reached).toBe(1);
	});

	it("keeps a failure: the next ask gets the same rejection, without reaching again", async () => {
		const behind = new Error("The core is behind.");
		let reached = 0;
		const lazy = coreOnFirstUse(() => {
			reached += 1;
			return Promise.reject(behind);
		});
		await expect(lazy()).rejects.toBe(behind);
		await expect(lazy()).rejects.toBe(behind);
		expect(reached).toBe(1);
	});
});
