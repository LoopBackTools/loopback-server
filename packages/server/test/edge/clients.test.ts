import { describe, expect, it } from "vitest";
import { boxes, profileOf, recognised, unknownClient } from "../../src/edge/clients/profiles.ts";

const CODEX_UA = "codex-mcp-client/0.173.0 (Mac OS 26.1.0; arm64) iTerm.app/3.6.5";

describe("a hook call's client", () => {
	it("is Claude Code's when the call names none, as the released Claude Code plugin's calls name none", () => {
		expect(profileOf(undefined)?.name).toBe("claude-code");
		expect(profileOf("claude-code")?.name).toBe("claude-code");
	});

	it("is the profile its name has", () => {
		expect(profileOf("codex")?.name).toBe("codex");
	});

	it("has no profile for a name the server doesn't know, which is refused, saying the names it knows", () => {
		expect(profileOf("cursor")).toBeUndefined();
		expect(profileOf("")).toBeUndefined();
		expect(profileOf("Codex")).toBeUndefined();

		expect(unknownClient("cursor")).toEqual({
			code: "plugin.client_unsupported",
			message:
				'Loopback has no profile for the client "cursor", so it can\'t serve its plugin\'s hooks. It serves "claude-code" and "codex".',
		});
	});
});

describe("a client its requests' user-agent names", () => {
	it("is Codex's from its MCP client's user-agent, with its version", () => {
		expect(recognised(CODEX_UA)).toEqual({ profile: profileOf("codex"), version: "0.173.0" });
	});

	it("is none from any other user-agent, or none at all, which a listing reads as the default", () => {
		expect(recognised("claude-code/2.1.335 (external, cli)")).toBeUndefined();
		expect(recognised("node")).toBeUndefined();
		expect(recognised(undefined)).toBeUndefined();
	});
});

describe("the box in a client's own terminal", () => {
	const codex = profileOf("codex");
	const claude = profileOf("claude-code");

	if (codex === undefined || claude === undefined) {
		throw new Error("Both profiles are known.");
	}

	it("is offered from the least version of the client whose box is tested, by its user-agent", () => {
		expect(boxes(codex, CODEX_UA, {})).toBe(true);
		expect(boxes(codex, "codex-mcp-client/0.174.2", {})).toBe(true);
		expect(boxes(codex, "codex-mcp-client/1.0.0", {})).toBe(true);
		expect(boxes(codex, "codex-mcp-client/0.172.9", {})).toBe(false);
		expect(boxes(codex, "codex-mcp-client/0.99.0", {})).toBe(false);
	});

	it("reads the version from the call's turn metadata where the user-agent says none", () => {
		expect(boxes(codex, undefined, { "x-codex-turn-metadata": { codex_version: "0.173.0" } })).toBe(
			true,
		);
		expect(boxes(codex, undefined, { "x-codex-turn-metadata": { codex_version: "0.172.0" } })).toBe(
			false,
		);
		expect(boxes(codex, undefined, { "x-codex-turn-metadata": { codex_version: 173 } })).toBe(
			false,
		);
		expect(boxes(codex, undefined, {})).toBe(false);
	});

	it("is offered to no client whose box isn't tested, whatever it says", () => {
		expect(boxes(claude, CODEX_UA, { "x-codex-turn-metadata": { codex_version: "0.173.0" } })).toBe(
			false,
		);
	});
});

describe("each client's profile", () => {
	it("says how its permission hook waits, and whether its hooks can call a tool hidden from its model", () => {
		const claude = profileOf("claude-code");

		expect(claude).toMatchObject({ title: "Claude Code", hooksCallHidden: false });
		expect(claude?.holdsOnce).toBeUndefined();
		expect(claude?.box).toBeUndefined();
		expect(profileOf("codex")).toMatchObject({
			title: "Codex",
			holdsOnce: { holdMs: 3_490_000, handBackGapMs: 5000 },
			box: "0.173.0",
			hooksCallHidden: true,
		});
	});
});
