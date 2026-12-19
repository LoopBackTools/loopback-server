import { describe, expect, it } from "vitest";
import {
	COMPOSITE_JOSE_ALG,
	generateCompositeKeyPair,
	importCompositePrivateKey,
	importCompositePublicKey,
} from "../../src/composite.ts";
import rfc from "./fixtures/rfc10073.json" with { type: "json" };

/**
 * A runtime that can't do ML-DSA-87, as a Worker without the flag `webcrypto_modern_algorithms` is.
 * It must never be taken for one that met a bad key: every true signature would look forged.
 */

const base64url = (base64: string) =>
	base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const jwk = (pub: string) => ({ kty: "AKP", alg: COMPOSITE_JOSE_ALG, pub }) as const;

describe("where the runtime can't do ML-DSA-87", () => {
	it("says so for a good key, and for a new one", async () => {
		expect(await importCompositePublicKey(jwk(base64url(rfc.publicKey)))).toBe("unsupported");
		expect(await importCompositePrivateKey(base64url(rfc.privateKey))).toBe("unsupported");
		expect(await generateCompositeKeyPair()).toBe("unsupported");
	});

	it("still refuses a bad key as one", async () => {
		expect(await importCompositePublicKey(jwk("AAAA"))).toBeNull();
		expect(await importCompositePrivateKey("AAAA")).toBeNull();
	});
});
