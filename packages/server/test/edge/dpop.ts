import { base64url, calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from "jose";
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
 * `iat`, `jti`, `typ`, `exp` and the header's `jwk` are the caller's to set when they are what is
 * under test: a clock a few seconds fast is an `iat` ahead of the gate's, and a `jwk` a device
 * would never send is a client's malformed key. Left out, a proof is fresh: `iat` is now, `jti` is a
 * new UUID, `typ` is `dpop+jwt`, it carries no `exp`, and its `jwk` is the key's public one.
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
	/** An `exp`, in seconds since the epoch, which a proof needn't carry. None unless given. */
	readonly exp?: number;
	/** The header's `jwk`, in place of the key's public one, whatever key signs the proof. */
	readonly jwk?: JWK;
}

/**
 * One DPoP proof, signed by `key`: header `{ typ: "dpop+jwt", alg: key.alg, jwk }`, its `jwk` the
 * key's public one unless another is given.
 */
export const dpopProof = async (key: DpopKey, claims: DpopProofClaims): Promise<string> => {
	const payload: JWTPayload = {
		htm: claims.htm,
		htu: claims.htu,
		jti: claims.jti ?? crypto.randomUUID(),
		iat: claims.iat ?? Math.floor(Date.now() / 1000),
	};

	if (claims.exp !== undefined) {
		payload.exp = claims.exp;
	}

	if (claims.accessToken !== undefined) {
		payload["ath"] = base64url.encode(
			new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(claims.accessToken)),
			),
		);
	}

	return new SignJWT(payload)
		.setProtectedHeader({
			typ: claims.typ ?? "dpop+jwt",
			alg: key.alg,
			jwk: claims.jwk ?? key.publicJwk,
		})
		.sign(key.privateKey);
};

/**
 * Public keys that are no point on P-256, as a client's malformed proof might carry in its `jwk`
 * under ES256, each named: RFC 9449's example key's `x` with a `y` that is no point's on the curve,
 * a P-384 key, and a P-384 key's coordinates labelled P-256. Node's WebCrypto refuses each as a
 * `DataError`, and the Workers runtime's as an `OperationError`.
 */
export const keysOffP256 = async (): Promise<ReadonlyArray<readonly [string, JWK]>> => {
	const { publicKey } = await generateKeyPair("ES384", { extractable: true });
	const { x, y } = await exportJWK(publicKey);

	if (x === undefined || y === undefined) {
		throw new Error("dpop: WebCrypto exported a P-384 public key without its coordinates");
	}

	return [
		[
			"a point off the curve",
			{
				kty: "EC",
				crv: "P-256",
				x: "l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs",
				y: base64url.encode(new Uint8Array(32).fill(7)),
			},
		],
		["a P-384 key", { kty: "EC", crv: "P-384", x, y }],
		["a P-384 key labelled P-256", { kty: "EC", crv: "P-256", x, y }],
	];
};

/**
 * A public key as a client's malformed proof might carry it, without its `crv`, which its RFC 7638
 * thumbprint is taken over: Node's WebCrypto refuses to import it, and the Workers runtime imports
 * it, on the curve ES256 names.
 */
export const withoutCurve = (jwk: JWK): JWK =>
	Object.fromEntries(Object.entries(jwk).filter(([member]) => member !== "crv"));
