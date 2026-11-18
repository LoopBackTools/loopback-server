import { Cause, Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { DEFAULT_SPACE, tokensGate } from "../../src/edge/gates/tokens.ts";
import { NotConfigured } from "../../src/edge/problems.ts";
import type { Admitted } from "../../src/edge/ports.ts";

const TOKENS = { owner: "a".repeat(31) + "b", ada: "c".repeat(31) + "d" };
const SETTING = JSON.stringify(TOKENS);
const ADA = {
	workspace: "default",
	space: "default",
	actor: { id: "ada", name: "ada" },
	role: "owner",
} as const;

const asking = (token: string | null) =>
	new Request("https://edge.test/whoami", {
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
	});

const admit = (setting: string, token: string | null) =>
	Effect.runPromiseExit(tokensGate(setting).authenticate(asking(token)));

/** What an exit failed with: the declared error, or the defect. */
const failure = (exit: Exit.Exit<Admitted, unknown>) => {
	if (Exit.isSuccess(exit)) throw new Error("expected a failure");
	return Cause.squash(exit.cause);
};

describe("a deployment's tokens", () => {
	it("lets each person in with their own token, to the one space, never expiring, with no claims", async () => {
		const owner = await admit(SETTING, TOKENS.owner);
		expect(owner).toEqual(
			Exit.succeed({
				access: {
					workspace: DEFAULT_SPACE,
					space: DEFAULT_SPACE,
					actor: { id: "owner", name: "owner" },
					role: "owner",
				},
				expiresAt: Infinity,
				claims: {},
			}),
		);
		const ada = await admit(SETTING, TOKENS.ada);
		expect(ada).toEqual(Exit.succeed({ access: ADA, expiresAt: Infinity, claims: {} }));
		expect(Exit.isSuccess(ada) && ada.value.access.workspace === ada.value.access.space).toBe(true);
	});

	it("names every token's person an owner", async () => {
		for (const token of Object.values(TOKENS)) {
			const admitted = await admit(SETTING, token);
			expect(Exit.isSuccess(admitted) && admitted.value.access.role === "owner").toBe(true);
		}
	});

	it("refuses a token not in the map, and a request with none", async () => {
		for (const token of ["b".repeat(64), `${TOKENS.ada}x`, null]) {
			const error = failure(await admit(SETTING, token));
			expect(error).toMatchObject({ _tag: "Unauthorized" });
		}
		expect(failure(await admit(SETTING, null))).toMatchObject({
			reason: "A bearer token is required.",
		});
		expect(failure(await admit(SETTING, "b".repeat(64)))).toMatchObject({
			reason: "The token is not valid.",
		});
	});

	it("serves no authorization servers", async () => {
		expect(await Effect.runPromise(tokensGate(SETTING).authorizationServers)).toEqual([]);
	});

	const good = "c".repeat(31) + "d";
	it.each([
		["an empty map", "{}", "LOOPBACK_TOKENS has no one in it"],
		["a list instead of a map", JSON.stringify([good]), "LOOPBACK_TOKENS must be a JSON object"],
		["something that isn't JSON", `owner=${good}`, "LOOPBACK_TOKENS must be a JSON object"],
		["a person with no name", JSON.stringify({ "": good }), "a person with no name"],
		["a token that isn't text", JSON.stringify({ ada: 12_345 }), '"ada"'],
		["a short token", JSON.stringify({ ada: "short-but-not-32-chars" }), '"ada"'],
		["one character repeated", JSON.stringify({ ada: "a".repeat(40) }), '"ada"'],
		["two people sharing a token", JSON.stringify({ ada: good, owner: good }), '"ada" and "owner"'],
		["a token where a name goes", JSON.stringify({ [good]: "owner" }), "as long as a token"],
	])(
		"answers every request with NotConfigured for a map it can't trust: %s",
		async (_case, setting, names) => {
			for (const token of [good, null]) {
				const error = failure(await admit(setting, token));
				expect(error).toBeInstanceOf(NotConfigured);
				const { message } = error as NotConfigured;
				expect(message).toContain(names);
				expect(message).not.toContain(good);
				expect(message).not.toContain("short-but-not-32-chars");
				expect(message).not.toContain("a".repeat(40));
			}
		},
	);
});
