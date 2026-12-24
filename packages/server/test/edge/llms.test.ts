import { describe, expect, it } from "vitest";
import { llmsTxt } from "../../src/edge/llms.ts";
import hostedCodex from "./llms.hosted-codex.txt?raw";
import oauth from "./llms.oauth.txt?raw";
import token from "./llms.token.txt?raw";

/**
 * A deployment's `/llms.txt`, for each way its agents sign in, byte for byte as reviewed: each client's
 * part of it comes from that client's own file, and moving one there changes nothing an agent reads.
 * A change to what an agent reads changes the file beside it, in the same commit, where review sees it.
 */
const REVIEWED = { oauth, token } as const;

describe("a deployment's llms.txt", () => {
	it.each(["oauth", "token"] as const)(
		"is the reviewed text, word for word, for agents that sign in with %s",
		(signIn) => {
			expect(llmsTxt("https://lb.example", signIn, "https://inbox.example/w/default")).toBe(
				REVIEWED[signIn],
			);
		},
	);

	it("tells Codex to use the plugin's own MCP server on hosted Loopback, which it is the address of", () => {
		const text = llmsTxt("https://app.loopback.tools", "oauth", "https://app.loopback.tools/w/w1");
		const from = text.indexOf("## Connect Codex\n");
		expect(text.slice(from, text.indexOf("\n## ", from))).toBe(hostedCodex);
	});
});
