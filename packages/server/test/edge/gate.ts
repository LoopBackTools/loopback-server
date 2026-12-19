import { Cause, Exit, Predicate } from "effect";
import type { JWK } from "jose";
import { COMPOSITE_JOSE_ALG } from "../../src/composite.ts";
import type { Admitted } from "../../src/edge/ports.ts";
import rfc from "../composite/fixtures/rfc10073.json" with { type: "json" };

/**
 * What a gate did with a request, read from its exit, and a request that presents a token: for the
 * JWT gate's tests, which run on Node (jwt.test.ts), in the Workers runtime (jwt-composite.test.ts)
 * and in a Worker without the flag the joined signature needs (jwt-unsupported.test.ts).
 */

/** The URL the gate's requests are made to, as the gate sees it. */
export const WHOAMI = "https://edge.test/whoami";

/** The challenge a token presented as DPoP is refused with, and a bound one presented as Bearer. */
export const INVALID_TOKEN = 'DPoP error="invalid_token", algs="ES256"';

/** The challenge a token's DPoP proof is refused with. */
export const INVALID_PROOF = 'DPoP error="invalid_dpop_proof", algs="ES256"';

/** What a caller is told while the login's key set is out of reach. */
export const KEYS_OUT_OF_REACH =
	"This deployment's sign-in keys can't be read just now: try again in a moment.";

const base64url = (base64: string) =>
	base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** RFC 10073's own public key, as a login publishes it under `kid`: a good one that needs no runtime to make. */
export const rfcKey = (kid: string): JWK => ({
	kty: "AKP",
	alg: COMPOSITE_JOSE_ALG,
	kid,
	pub: base64url(rfc.publicKey),
});

/** RFC 10073's own signature, as a token carries one. It's that key's, over another message. */
export const RFC_SIGNATURE = base64url(rfc.signature);

/**
 * A request presenting `credential` under `scheme`, with each of `proofs` in a `DPoP` header of its
 * own.
 */
export const presenting = (
	scheme: string,
	credential: string,
	proofs: ReadonlyArray<string>,
	{ url = WHOAMI, method = "GET" }: { url?: string; method?: string } = {},
) => {
	const headers = new Headers({ Authorization: `${scheme} ${credential}` });

	for (const proof of proofs) {
		headers.append("DPoP", proof);
	}

	return new Request(url, { method, headers });
};

/** What the gate refused with, or died of. */
export const refusal = (exit: Exit.Exit<unknown, unknown>) => {
	if (Exit.isSuccess(exit)) {
		throw new Error("expected a failure");
	}

	return Cause.squash(exit.cause);
};

/** What the gate died with, when its one failure is a defect, which `run` answers as a fault. */
export const defectOf = (exit: Exit.Exit<unknown, unknown>): Error => {
	if (Exit.isSuccess(exit)) {
		throw new Error("expected the gate to die");
	}

	const [reason, ...others] = exit.cause.reasons;

	if (others.length > 0) {
		throw new Error(`expected the gate to die once, not ${exit.cause.reasons.length} times`);
	}

	if (reason === undefined || !Cause.isDieReason(reason) || !Predicate.isError(reason.defect)) {
		throw new Error(`expected the gate to die with an error, not ${String(reason?._tag)}`);
	}

	return reason.defect;
};

/** What the gate did with a token: let it in until `expiresAt`, in ms, or refused it. */
export const outcomeOf = (exit: Exit.Exit<Admitted, unknown>) =>
	Exit.isSuccess(exit) ? { admitted: exit.value.expiresAt } : { refused: refusal(exit) };
