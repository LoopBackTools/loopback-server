import { base64url, calculateJwkThumbprint, exportJWK, SignJWT } from "jose";
import type { JWK, JWTPayload } from "jose";

/**
 * A DPoP key and its proofs (RFC 9449): a double of the device, never of the gate.
 *
 * Loopback Code holds a P-256 key it can't export, and signs one proof per request with it
 * (NativeAuth's `DPoPCredential`): `typ` `dpop+jwt`, `alg` ES256, `htu` the URL it calls without
 * its query and fragment, and `ath` the token's SHA-256, base64url. This plays only that half, as
 * FounderMail's device double does: an ES256 key whose private half can't be exported, and a compact
 * JWT shaped as RFC 9449 §4.2 says, signed with jose and built from nothing of the gate's, which then
 * judges it for itself. A rig that built its proofs from the code under test would agree with it
 * whatever it did.
 *
 * `iat`, `jti` and `typ` are the caller's to set when they are what is under test: a clock a few
 * seconds fast is an `iat` ahead of the gate's. Left out, a proof is fresh: `iat` is now, `jti` is a
 * new UUID and `typ` is `dpop+jwt`.
 */

/**
 * The JWS algorithm a device key signs with. ES256 is the app's, and the only one the gate takes;
 * EdDSA is here to show a proof in any other is refused, whatever its key.
 */
export type DpopAlgorithm = "ES256" | "EdDSA";

/** A device key: the private half for signing, and the public JWK and RFC 7638 thumbprint it is known by. */
export interface DpopKey {
	readonly alg: DpopAlgorithm;
	readonly privateKey: CryptoKey;
	readonly publicJwk: JWK;
	/** The SHA-256 JWK thumbprint, base64url: what a token bound to the key carries as `cnf.jkt`. */
	readonly jkt: string;
}

/**
 * A fresh key, non-extractable as a device's secure element keeps its own: P-256 unless another
 * algorithm is asked for, and then Ed25519.
 */
export const createDpopKey = async (alg: DpopAlgorithm = "ES256"): Promise<DpopKey> => {
	// Narrowed by its shape, not by the runtime's global names: these tests run on Node and in the
	// Workers runtime, whose `generateKey` overloads differ, and only `CryptoKey` is common to both.
	const params = alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
	const pair = await crypto.subtle.generateKey(params, false, ["sign", "verify"]);

	if (!("privateKey" in pair)) {
		throw new Error(`dpop: WebCrypto generated one ${alg} key where a pair was asked for`);
	}

	// The bare public members RFC 7518 §6.2.1 (EC) or RFC 8037 §2 (OKP) names, and none of
	// WebCrypto's `key_ops` or `ext`, so the header's `jwk` is what a device's would be. A pair's
	// public half is always exportable; `false` above holds the private half in.
	const { kty, crv, x, y } = await exportJWK(pair.publicKey);

	const publicJwk: JWK | null =
		alg === "ES256"
			? kty === "EC" && crv === "P-256" && x !== undefined && y !== undefined
				? { kty, crv, x, y }
				: null
			: kty === "OKP" && crv === "Ed25519" && x !== undefined
				? { kty, crv, x }
				: null;

	if (publicJwk === null) {
		throw new Error(`dpop: WebCrypto exported a ${alg} public key without its members`);
	}

	return {
		alg,
		privateKey: pair.privateKey,
		publicJwk,
		jkt: await calculateJwkThumbprint(publicJwk, "sha256"),
	};
};

/** What one proof is for. `htu` is the URL without query or fragment (RFC 9449 §4.2). */
export interface DpopProofClaims {
	readonly htm: string;
	readonly htu: string;
	/** The token the proof goes with: the proof then carries `ath`, its SHA-256 (§4.2). */
	readonly accessToken?: string;
	/** Seconds since the epoch. Defaults to now. */
	readonly iat?: number;
	readonly jti?: string;
	/** The header's `typ`. Defaults to `dpop+jwt`. */
	readonly typ?: string;
}

/** One DPoP proof, signed by `key`: header `{ typ: "dpop+jwt", alg: key.alg, jwk }`. */
export const dpopProof = async (key: DpopKey, claims: DpopProofClaims): Promise<string> => {
	const payload: JWTPayload = {
		htm: claims.htm,
		htu: claims.htu,
		jti: claims.jti ?? crypto.randomUUID(),
		iat: claims.iat ?? Math.floor(Date.now() / 1000),
	};

	if (claims.accessToken !== undefined) {
		payload["ath"] = base64url.encode(
			new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(claims.accessToken)),
			),
		);
	}

	return new SignJWT(payload)
		.setProtectedHeader({ typ: claims.typ ?? "dpop+jwt", alg: key.alg, jwk: key.publicJwk })
		.sign(key.privateKey);
};
