import { Effect } from "effect";
import { base64url, calculateJwkThumbprint, EmbeddedJWK, errors, jwtVerify } from "jose";
import { z } from "zod";
import { Unauthorized } from "../ports.ts";

/**
 * RFC 9449's check at a resource: a token bound to a key (`cnf.jkt`, §6.1) is presented as
 * `Authorization: DPoP <token>`, with a proof in a `DPoP` header that the client holds that key,
 * made for this request and this token (§4.3, §7.1). The gate checks the proof and nothing else: it
 * keeps no `jti` and issues no nonce, so a proof is good, for its one method, URL and token, for the
 * minute its `iat` allows, and dies with its token in any case.
 */

/**
 * The one algorithm a proof may be signed with: ECDSA on P-256 with SHA-256, as a device's secure
 * element signs. `none` and the HMAC family are never among them (§4.2).
 */
const ALGORITHMS = ["ES256"];

/** The most a proof's `iat` may be behind the edge's clock, in seconds. */
const MOST_AGE_SECONDS = 60;

/** The most a proof's `iat` may be ahead of the edge's clock, in seconds. */
const MOST_AHEAD_SECONDS = 5;

/**
 * The challenge a refusal of a token presented as DPoP carries, or of a bound one presented as a
 * bearer token, as RFC 9449 §7.1 writes it: the error, RFC 6750 §3.1's `invalid_token` for the
 * token or `invalid_dpop_proof` for its proof, and the algorithms a proof may be signed with. Why
 * it was refused is the problem's message; an `error_description` would repeat it in fewer
 * characters than a message may hold.
 */
export const dpopChallenge = (error: "invalid_token" | "invalid_dpop_proof"): string =>
	`DPoP error="${error}", algs="${ALGORITHMS.join(" ")}"`;

/** A token a request presents, and the scheme it presents it under. */
export interface Presented {
	readonly scheme: "Bearer" | "DPoP";
	readonly token: string;
}

/**
 * The token a request presents, and its scheme: `Bearer`, or `DPoP` for a token bound to the
 * client's key (RFC 9449 §7.1), each named in any case (RFC 9110 §11.1). Only ever the
 * `Authorization` header, which Cloudflare redacts from its logs.
 */
export const presentedOf = (request: Request): Presented | undefined => {
	const [, scheme, token] =
		/^(Bearer|DPoP)\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "") ?? [];

	if (scheme === undefined || token === undefined) {
		return undefined;
	}

	return { scheme: scheme.toLowerCase() === "dpop" ? "DPoP" : "Bearer", token };
};

/** A compact JWS: three base64url parts. Two `DPoP` headers read as one value joined by ", ". */
const COMPACT_JWS = /^[\w-]+\.[\w-]+\.[\w-]+$/;

/** The claims a proof must carry (§4.2), each of its type. */
const ProofClaims = z.object({
	jti: z.string().min(1),
	htm: z.string(),
	htu: z.string(),
	iat: z.number(),
	ath: z.string(),
});

/** Why a proof is refused. */
const NO_PROOF = "A DPoP-bound token needs one DPoP proof, as one JWT in one `DPoP` header.";
const PROOF_INVALID = "The DPoP proof is not valid.";
const PROOF_ALG = "The DPoP proof must be signed with ES256.";
const PROOF_TYP = "The DPoP proof's `typ` must be `dpop+jwt`.";
const PROOF_CLAIMS = "The DPoP proof must carry `jti`, `htm`, `htu`, `iat` and `ath`.";
const PROOF_KEY = "The DPoP proof is signed by a key the token isn't bound to.";
const PROOF_METHOD = "The DPoP proof is for another method.";
const PROOF_URL = "The DPoP proof is for another URL.";
const PROOF_TOKEN = "The DPoP proof is for another token.";
const PROOF_OLD = `The DPoP proof was made more than ${MOST_AGE_SECONDS} seconds ago.`;
const PROOF_AHEAD = `The DPoP proof is dated more than ${MOST_AHEAD_SECONDS} seconds ahead of this server's clock.`;

/** A refusal of a proof, saying why. */
const refused = (reason: string) =>
	new Unauthorized({ reason, challenge: dpopChallenge("invalid_dpop_proof") });

/**
 * A URL as a proof's `htu` and a request's are compared: its origin and path, as `URL` normalizes
 * them (RFC 3986 §6.2.2 and §6.2.3, as RFC 9449 §4.3 asks), without its query or fragment, and its
 * origin `origin` when one is given; `undefined` for one that is no URL.
 */
const targetOf = (url: string, origin?: string): string | undefined => {
	if (!URL.canParse(url)) {
		return undefined;
	}

	const parsed = new URL(url);

	return `${origin ?? parsed.origin}${parsed.pathname}`;
};

/** A token's hash as a proof carries it in `ath`: the SHA-256 of its ASCII, base64url (§4.2). */
const athOf = async (token: string) =>
	base64url.encode(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
	);

/**
 * The key a proof is signed with: its header's `jwk`, as `EmbeddedJWK` takes it, only as a public
 * key, and under ES256 only as one on P-256. A key WebCrypto won't import as the client sent it, a
 * point that is not on P-256 among them, or one the client marked for no verifying (`key_ops`
 * without `verify`), is the proof's fault, as every other `jwk` jose refuses is: jose's
 * `JWSInvalid`, whatever name the runtime gives its own error. Workers and Node name a point off
 * the curve differently, `OperationError` and `DataError`.
 */
const proofKey: typeof EmbeddedJWK = async (protectedHeader, token) => {
	let key: CryptoKey;

	try {
		key = await EmbeddedJWK(protectedHeader, token);
	} catch (error) {
		// The only WebCrypto call here imports the client's key, so its error is about that key.
		if (error instanceof DOMException) {
			throw new errors.JWSInvalid("The proof's `jwk` is no key WebCrypto imports.", {
				cause: error,
			});
		}

		throw error;
	}

	if (!key.usages.includes("verify")) {
		throw new errors.JWSInvalid("The proof's `jwk` is no key for verifying.");
	}

	return key;
};

/**
 * jose's refusals of a proof: those the token's own check lists (`jwt.ts`), `JWTExpired`, for a
 * proof that carries an `exp` it is past, which that check answers in its own words first, and
 * `JWKInvalid`, for a `jwk` without a member its thumbprint is taken over, which the Workers runtime
 * imports without its `crv`. Anything else is no fault of the proof's, and dies, as it does for the
 * token.
 */
const REFUSALS = [
	errors.JWTClaimValidationFailed,
	errors.JWTExpired,
	errors.JWKInvalid,
	errors.JWTInvalid,
	errors.JWSInvalid,
	errors.JWSSignatureVerificationFailed,
	errors.JOSEAlgNotAllowed,
	errors.JOSENotSupported,
	errors.JWKSNoMatchingKey,
	errors.JWKSMultipleMatchingKeys,
];

/**
 * Checks that `request`, presenting `token` as DPoP, carries a proof of the key whose RFC 7638
 * thumbprint is `jkt`, the token's `cnf.jkt`, made for it, at `now` by the edge's clock (ms since
 * the epoch), or fails with the gate's refusal (`Unauthorized`, with the `invalid_dpop_proof`
 * challenge), saying why. The proof is the one `DPoP` header's one JWT: its `typ` is `dpop+jwt`
 * and its `alg` ES256, its `jwk` a public P-256 key whose thumbprint is `jkt`, and its signature
 * that key's; it carries `jti`, `htm`, `htu`, `iat` and `ath`; `htm` is the request's method; `htu`
 * is the URL the client called, without its query or fragment; `ath` is the token's hash; and its
 * `iat` is at most 60 seconds behind the edge's clock and 5 ahead, by the whole second. The URL
 * called is the request's own, or, with `publicOrigin`, the request's path at that origin, for a
 * deployment behind a hop that hands the gate another URL than the client called. A failure in
 * checking it that is no refusal of the proof's dies, as the token's own check does.
 */
export const verifyDpopRequest = Effect.fnUntraced(function* (
	request: Request,
	token: string,
	jkt: string,
	now: number,
	publicOrigin?: string,
): Effect.fn.Return<void, Unauthorized> {
	const proof = request.headers.get("DPoP");

	if (proof === null || !COMPACT_JWS.test(proof)) {
		return yield* refused(NO_PROOF);
	}

	// `typ`, `alg`, and the signature by the header's `jwk`, as `proofKey` takes it.
	const { payload, protectedHeader } = yield* Effect.tryPromise({
		try: () =>
			jwtVerify(proof, proofKey, {
				typ: "dpop+jwt",
				algorithms: ALGORITHMS,
				currentDate: new Date(now),
			}),
		catch: (error) => error,
	}).pipe(
		// jose's refusal, saying why; any other failure dies, which the edge answers 500 with an
		// incident id.
		Effect.catch((error) => {
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
			if (error instanceof errors.JOSEAlgNotAllowed) {
				return Effect.fail(refused(PROOF_ALG));
			}

			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
			if (error instanceof errors.JWTClaimValidationFailed && error.claim === "typ") {
				return Effect.fail(refused(PROOF_TYP));
			}

			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for these classes' own instances; a tag or name test would also take another class's error, or a copy
			if (REFUSALS.some((refusal) => error instanceof refusal)) {
				return Effect.fail(refused(PROOF_INVALID));
			}

			return Effect.die(error);
		}),
	);

	const { jwk } = protectedHeader;

	if (jwk === undefined) {
		return yield* refused(PROOF_KEY);
	}

	// The key's thumbprint, from the members of it the client wrote, which is part of reading it:
	// jose's refusal of one it can't take a thumbprint of is the proof's; any other failure dies.
	const thumbprint = yield* Effect.tryPromise({
		try: () => calculateJwkThumbprint(jwk, "sha256"),
		catch: (error) => error,
	}).pipe(
		Effect.catch((error) =>
			// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for these classes' own instances; a tag or name test would also take another class's error, or a copy
			REFUSALS.some((refusal) => error instanceof refusal)
				? Effect.fail(refused(PROOF_INVALID))
				: Effect.die(error),
		),
	);

	if (thumbprint !== jkt) {
		return yield* refused(PROOF_KEY);
	}

	const claims = ProofClaims.safeParse(payload);

	if (!claims.success) {
		return yield* refused(PROOF_CLAIMS);
	}

	const { htm, htu, iat, ath } = claims.data;

	if (htm !== request.method) {
		return yield* refused(PROOF_METHOD);
	}

	const target = targetOf(htu);

	if (target === undefined || target !== targetOf(request.url, publicOrigin)) {
		return yield* refused(PROOF_URL);
	}

	if (ath !== (yield* Effect.promise(() => athOf(token)))) {
		return yield* refused(PROOF_TOKEN);
	}

	// By the whole second, as jose reads the edge's clock for a token's times.
	const seconds = Math.floor(now / 1000);

	if (seconds - iat > MOST_AGE_SECONDS) {
		return yield* refused(PROOF_OLD);
	}

	if (iat - seconds > MOST_AHEAD_SECONDS) {
		return yield* refused(PROOF_AHEAD);
	}
});
