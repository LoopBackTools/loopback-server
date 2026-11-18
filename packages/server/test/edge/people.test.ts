import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, TOKENS } from "./helpers.ts";

/**
 * Who a workspace's groups can hold is the deployment's to say, through its `people` port: a
 * token-gated one names each person its `LOOPBACK_TOKENS` lets in, whose inbox's and agents'
 * tokens are one person.
 */

describe("the people a group can hold", () => {
	it("lists each named person once, as someone a group can hold", async () => {
		const named = Object.keys(JSON.parse(env.LOOPBACK_TOKENS) as object);
		expect(named).toEqual(["owner", "ada"]);
		const people = named.map((id) => ({ id, name: id }));
		for (const token of [
			TOKENS.owner.inbox,
			TOKENS.owner.agents,
			TOKENS.ada.inbox,
			TOKENS.ada.agents,
		]) {
			const listed = await api("/people", { token });
			expect(listed.status).toBe(200);
			expect(await listed.json()).toEqual({ people });
		}
	});
});
