import { Effect } from "effect";
import type { JWK } from "jose";
import { base64url, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { COMPOSITE_JOSE_ALG } from "../../src/composite.ts";
import { jwtGate } from "../../src/edge/gates/jwt.ts";
import { Unauthorized } from "../../src/edge/ports.ts";
import { NotConfigured } from "../../src/edge/problems.ts";
import { defectOf, outcomeOf, presenting, RFC_SIGNATURE, rfcKey } from "./gate.ts";

/**
 * `jwtGate` told to take the joined signature in a Worker that can't check one, as it runs without
 * the flag `webcrypto_modern_algorithms`. Answered as a refusal, that one missing flag would turn
 * away every person and agent at once, and a client told 401 may throw its sign-in away.
 */

const ISSUER = "https://login.test";
const AUDIENCE = "https://edge.test/mcp";

const ed = await generateKeyPair("EdDSA", { extractable: true });

/** A good key of the new kind, and one of the old. */
const KEYS: ReadonlyArray<JWK> = [
	rfcKey("composite-1"),
	{ ...(await exportJWK(ed.publicKey)), kid: "ed-1", alg: "EdDSA" },
];

const authenticate = (request: Request) =>
	Effect.runPromiseExit(
		jwtGate({
			jwksUrl: `${ISSUER}/.well-known/jwks.json`,
			fetcher: { fetch: async () => Response.json({ keys: KEYS }) },
			issuer: ISSUER,
			audience: AUDIENCE,
			spaceClaim: "workspace",
			as: () => "person",
			algorithms: [COMPOSITE_JOSE_ALG, "EdDSA"],
		}).authenticate(request),
	);

/** A token that names a joined key, as far as this runtime can tell: it can't check who signed it. */
const joined = (kid: string) =>
	[
		base64url.encode(JSON.stringify({ alg: COMPOSITE_JOSE_ALG, kid })),
		base64url.encode(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: "person-1" })),
		RFC_SIGNATURE,
	].join(".");

describe("a JWT gate in a Worker that can't check the joined signature", () => {
	it.each(["Bearer", "DPoP"])(
		"dies as a fault of its deployment, naming the flag, and refuses nobody: %s",
		async (scheme) => {
			const died = defectOf(await authenticate(presenting(scheme, joined("composite-1"), [])));

			expect(died).toBeInstanceOf(NotConfigured);
			expect(died.message).toContain("webcrypto_modern_algorithms");
		},
	);

	it("still admits a token of the kind it can check", async () => {
		const token = await new SignJWT({ workspace: "acme" })
			.setProtectedHeader({ alg: "EdDSA", kid: "ed-1" })
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setSubject("person-1")
			.setExpirationTime("5m")
			.sign(ed.privateKey);

		expect(outcomeOf(await authenticate(presenting("Bearer", token, [])))).toEqual({
			admitted: expect.any(Number),
		});
	});

	it("still refuses a token that names a key its login never published", async () => {
		expect(outcomeOf(await authenticate(presenting("Bearer", joined("composite-2"), [])))).toEqual({
			refused: new Unauthorized({ reason: "The token is not valid." }),
		});
	});
});
