import { describe, expect, it } from "vitest";
import type { JwtGateOptions } from "../../src/edge/index.ts";
import { HOOK_OPERATIONS } from "../../src/edge/plugin.ts";
import { callTool, connect, jwtDeployment, withoutMeta } from "./helpers.ts";
import type { Answer, Edge } from "./helpers.ts";

/**
 * A client whose code goes to a website, as a web OAuth client's does, runs none of the plugin's
 * hooks: the plugin's tools are neither listed for it nor callable, through the real `/mcp` of a
 * JWT-gated deployment whose gate reads the token's client as a website's (`website`). Every other
 * caller keeps them: one whose token says otherwise, one on a gate that reads no website, and one on
 * the token gate, which has no clients.
 */

/** How the test deployments' gate reads a website's client: the claim a login put in its token. */
const WEBSITE: Pick<JwtGateOptions, "website"> = {
	website: (claims) => claims["client"] === "website",
};

/** The tools every agent is listed: the contract's, the feedback tool among them, and no hook's. */
const AGENT_TOOLS = [
	"ask_question",
	"close_ask",
	"create_upload",
	"open_inbox",
	"read_ask",
	"request_action",
	"request_review",
	"search_asks",
	"send_update",
	"submit_feedback",
	"update_ask",
];

/** The tools an edge lists for a token, by name, sorted. */
const listed = async (edge: Edge, token: string) => {
	const client = await connect({ edge, token });
	const { tools } = await client.listTools();
	await client.close();

	return tools.map((tool) => tool.name).toSorted();
};

/** An answer, as a caller reads it, with the tool's name in it made `NAME`. */
const said = (answer: Answer, name: string) =>
	JSON.stringify({ result: withoutMeta(answer.result), error: answer.error }).replaceAll(
		name,
		"NAME",
	);

describe("the plugin's tools, for a client that is a website", () => {
	it("are not listed: a website's client is listed the agent's tools alone", async () => {
		const { edge, token } = await jwtDeployment({}, WEBSITE);
		const tools = await listed(edge, await token({ kind: "agent", client: "website" }));

		expect(tools).toEqual(AGENT_TOOLS);
	});

	it.each(HOOK_OPERATIONS)(
		"answer a website's call of %s as a call to a tool there is none of",
		async (name) => {
			const { edge, token } = await jwtDeployment({}, WEBSITE);
			const website = await token({ kind: "agent", client: "website" });

			const called = await callTool(name, {}, { edge, token: website });
			const unknown = await callTool("no_such_tool", {}, { edge, token: website });

			expect(said(called, name)).toBe(said(unknown, "no_such_tool"));
		},
	);

	it.each([
		["says nothing of its client", { kind: "agent" }],
		["names another client", { kind: "agent", client: "computer" }],
	])("stay listed on the same deployment for a token that %s", async (_, claims) => {
		const { edge, token } = await jwtDeployment({}, WEBSITE);
		const tools = await listed(edge, await token(claims));

		expect(tools).toEqual([...AGENT_TOOLS, ...HOOK_OPERATIONS].toSorted());
	});

	it("stay listed where the gate reads no website, whatever the token says", async () => {
		const { edge, token } = await jwtDeployment();
		const tools = await listed(edge, await token({ kind: "agent", client: "website" }));

		expect(tools).toEqual([...AGENT_TOOLS, ...HOOK_OPERATIONS].toSorted());
	});

	it("stay listed on the token gate, which no website's client reaches", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		await client.close();

		expect(tools.map((tool) => tool.name).toSorted()).toEqual(
			[...AGENT_TOOLS, ...HOOK_OPERATIONS].toSorted(),
		);
	});
});
