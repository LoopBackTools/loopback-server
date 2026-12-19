import { base64url, decodeProtectedHeader, errors, UnsecuredJWT } from "jose";
import type { createRemoteJWKSet, JWK, JWTClaimVerificationOptions } from "jose";
import { Predicate } from "effect";
import {
	COMPOSITE_JOSE_ALG,
	importCompositePublicKey,
	isCompositePublicJwk,
	verifyCompactJws,
} from "../../composite.ts";
import type { CompositePublicJwk, CompositePublicKey } from "../../composite.ts";
import { NotConfigured } from "../problems.ts";

/**
 * The half of the JWT gate that jose can't do: a token signed with the joined signature of RFC 10073
 * (`@loopbacktools/server/composite`). It finds the token's key, checks the signature, and hands the
 * claims to jose, which checks them as it checks every other token's. Nothing here reads a claim.
 */

/** The login's key set, as jose fetches and keeps it. */
type KeySet = ReturnType<typeof createRemoteJWKSet>;

/** What a deployment is told that takes these tokens where the runtime can't check one. */
const UNSUPPORTED = `The JWT gate is set to take ${COMPOSITE_JOSE_ALG} tokens, which this runtime can't check: give the Worker the compatibility flag webcrypto_modern_algorithms.`;

/** The protected header of an unsecured JWT, in which jose takes claims whose signature isn't its to check. */
const UNSECURED = base64url.encode(JSON.stringify({ alg: "none" }));

/** Whether a token's header says that it's signed with the joined signature. A token with no header that can be read doesn't. */
export const saysJoined = (token: string): boolean => {
	try {
		return decodeProtectedHeader(token).alg === COMPOSITE_JOSE_ALG;
	} catch {
		return false;
	}
};

/**
 * Whether a key's marks let it check signatures, read as jose reads the marks of the keys it picks
 * from: each may be left out, and one that's there has to be `sig` for `use`, operations named once
 * each with `verify` among them for `key_ops`, and a boolean for `ext`.
 */
const checksSignatures = ({ use, key_ops: operations, ext }: JWK): boolean =>
	(use === undefined || use === "sig") &&
	(operations === undefined ||
		(Array.isArray(operations) &&
			operations.every(Predicate.isString) &&
			new Set(operations).size === operations.length &&
			operations.includes("verify"))) &&
	(ext === undefined || Predicate.isBoolean(ext));

/**
 * Checks joined tokens against a login's key set, the one the gate's other tokens are checked
 * against, so both kinds share what is fetched and how often.
 *
 * A token's key is the one joined key the set holds under the token's `kid` that may check
 * signatures (`checksSignatures`), whatever the token's header says. Keys are told apart as jose
 * tells them apart for every other token: one of another kind, or marked for something else, isn't
 * looked at, though it has the same `kid`, and where two are left there is no key. Nor is there where
 * the one that's left has another length. A `kid` is only a name here: the login publishes the whole
 * set, and the signature is checked with the key that was found, so a wrong name opens nothing, and
 * the key's thumbprint isn't asked of it.
 *
 * It fails with jose's own errors, so the gate answers each as it does for any other token: no such
 * key, a bad signature, a claim that doesn't hold, a key set out of reach. A runtime that can't check
 * the signature is `NotConfigured`, never a refusal.
 */
export const joinedVerifier = (keys: KeySet) => {
	/** The last key a token was checked with, kept ready: a login signs with one at a time. */
	let ready: { readonly pub: string; readonly key: CompositePublicKey } | undefined;

	const under = (kid: string): CompositePublicJwk | undefined => {
		const [jwk, ...others] =
			keys
				.jwks()
				?.keys.filter((key) => key.kid === kid && checksSignatures(key))
				.filter(isCompositePublicJwk) ?? [];

		return others.length === 0 ? jwk : undefined;
	};

	/** The key under `kid`, fetching the set when jose would: once it's old, or lacks the key and wasn't fetched just now. */
	const find = async (kid: string) => {
		if (!keys.fresh) {
			await keys.reload();
		}

		const held = under(kid);

		if (held !== undefined || keys.coolingDown) {
			return held;
		}

		await keys.reload();

		return under(kid);
	};

	const keyOf = async (kid: string | undefined): Promise<CompositePublicKey> => {
		const jwk = Predicate.isString(kid) ? await find(kid) : undefined;

		if (jwk === undefined) {
			throw new errors.JWKSNoMatchingKey();
		}

		if (ready?.pub === jwk.pub) {
			return ready.key;
		}

		const key = await importCompositePublicKey(jwk);

		if (key === "unsupported") {
			throw new NotConfigured(UNSUPPORTED);
		}

		if (key === null) {
			throw new errors.JWKSNoMatchingKey();
		}

		ready = { pub: jwk.pub, key };

		return key;
	};

	return async (token: string, claims: JWTClaimVerificationOptions) => {
		const verified = await verifyCompactJws(token, await keyOf(decodeProtectedHeader(token).kid));

		if (verified === null) {
			throw new errors.JWSSignatureVerificationFailed();
		}

		// jose's own check of the claims, which `jwtVerify` makes once it has checked a signature. The
		// signature of these was checked above, so they go to it as a token that carries none.
		return UnsecuredJWT.decode(`${UNSECURED}.${base64url.encode(verified.payload)}.`, claims);
	};
};
