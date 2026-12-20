import type { Gate } from "@loopbacktools/server/edge";
import { RetryLater, tokensGate, Unauthorized as NotSignedIn } from "@loopbacktools/server/edge";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { callersOf } from "../../dev/callers.ts";
import { CannotSay, Unauthorized } from "../../src/edge/index.ts";

const request = new Request("https://loopback.test/connect/v1/devices");

/** What the sample says of a call for which its gate answers `answer`. */
const said = async (answer: ReturnType<Gate["authenticate"]>) =>
	Effect.runPromiseExit(
		callersOf({ authenticate: () => answer, authorizationServers: Effect.succeed([]) })(request),
	);

describe("who a self-hosted call is from", () => {
	it("is a person by the one token of their own, which is their sign-in, and never their agents", async () => {
		const inbox = "ada-inbox-0123456789abcdef0123456789abcdef01";
		const agents = "ada-agents-0123456789abcdef0123456789abcdef01";

		const by = async (token: string) =>
			Effect.runPromiseExit(
				callersOf(tokensGate(JSON.stringify({ ada: { inbox, agents } })))(
					new Request(request, { headers: { Authorization: `Bearer ${token}` } }),
				),
			);

		expect(await by(inbox)).toEqual(
			Exit.succeed({ person: "ada", may: "everything", signIn: "ada", expiresAt: Infinity }),
		);
		expect(await by(agents)).toEqual(Exit.fail(new Unauthorized({})));
	});

	it("is good for as long as the gate says the token is", async () => {
		const access = {
			workspace: "ada",
			space: "ada",
			actor: { id: "ada" },
			role: "member",
			as: "person",
		} as const;

		const answer = {
			access,
			expiresAt: 1_700_000_300_000,
			freshUntil: "unbounded",
			claims: {},
		} as const;

		expect(await said(Effect.succeed(answer))).toEqual(
			Exit.succeed({
				person: "ada",
				may: "everything",
				signIn: "ada",
				expiresAt: answer.expiresAt,
			}),
		);
	});

	it("is asked to try again where the gate's sign-in is out of reach, and is let in by nothing else", async () => {
		expect(await said(Effect.die(new RetryLater()))).toEqual(Exit.fail(new CannotSay()));
		expect(
			await said(Effect.fail(new NotSignedIn({ reason: "no token", challenge: "Bearer" }))),
		).toEqual(Exit.fail(new Unauthorized({ challenge: "Bearer" })));

		const fault = new Error("something else");
		expect(await said(Effect.die(fault))).toEqual(Exit.die(fault));
	});
});
