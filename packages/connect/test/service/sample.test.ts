import { RetryLater, Unauthorized as NotSignedIn } from "@loopbacktools/server/edge";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { callersOf } from "../../dev/callers.ts";
import { CannotSay, Unauthorized } from "../../src/edge/index.ts";

const request = new Request("https://loopback.test/connect/v1/devices");

/** What the sample says of a call for which its gate answers `answer`. */
const said = async (answer: Effect.Effect<never, NotSignedIn>) =>
	Effect.runPromiseExit(
		callersOf({ authenticate: () => answer, authorizationServers: Effect.succeed([]) })(request),
	);

describe("who a self-hosted call is from", () => {
	it("is asked to try again where the gate's sign-in is out of reach, and is let in by nothing else", async () => {
		expect(await said(Effect.die(new RetryLater()))).toEqual(Exit.fail(new CannotSay()));
		expect(
			await said(Effect.fail(new NotSignedIn({ reason: "no token", challenge: "Bearer" }))),
		).toEqual(Exit.fail(new Unauthorized({ challenge: "Bearer" })));

		const fault = new Error("something else");
		expect(await said(Effect.die(fault))).toEqual(Exit.die(fault));
	});
});
