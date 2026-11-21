import { describe, expect, it } from "vitest";
import { AGENT_OPERATIONS, coreOnFirstUse } from "../../src/edge/agent.ts";
import type { AgentCaller } from "../../src/edge/agent.ts";
import { APP_INBOX } from "../../src/edge/ports.ts";
import type { CoreRpc } from "../../src/rpc.ts";

describe("a core reached on first use", () => {
	it("is reached once, however many times the call asks for it", async () => {
		// SAFETY: the core is only handed back by the lazy reach, and never called.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
		const core = { revision: async () => 3 } as CoreRpc;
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

describe("an agent's link to its inbox", () => {
	/** An agent call from the owner's agent, which needs no core to link the inbox. */
	const agent: AgentCaller = {
		surface: "http",
		access: {
			workspace: "acme",
			space: "default",
			actor: { id: "owner" },
			role: "owner",
			as: "agent",
		},
		caller: { space: "default", actor: { id: "owner" }, role: "owner" },
		core: () => Promise.reject(new Error("Linking the inbox reaches no core.")),
		origin: "https://loopback.test",
		inbox: APP_INBOX,
		wait: { budgetMs: 0, keepAliveMs: 0, progress: async () => {} },
		failed: (error) => {
			throw error;
		},
	};

	it("links an ask in the inbox with its owner", () => {
		// Over HTTP, as this caller came, the address is the body's `url`.
		const linked = AGENT_OPERATIONS.open_inbox(agent, { askId: "ask-1" });
		expect(linked.body).toEqual({ url: "https://loopback.test/w/default/asks/ask-1?owner=owner" });
		// The inbox itself names no owner.
		expect(AGENT_OPERATIONS.open_inbox(agent, {}).body).toEqual({
			url: "https://loopback.test/w/default",
		});
	});
});
