import type { Role } from "@loopbacktools/contract";
import { Clock, Effect, Predicate } from "effect";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { Unauthorized } from "../ports.ts";
import type { Admitted, Gate } from "../ports.ts";
import { credentialOf } from "./tokens.ts";

/**
 * How a JWT gate checks a token, and how it reads the caller from the token's claims: who they are,
 * the space they open, and whether the token is the person's own or one their agents hold.
 */
export interface JwtGateOptions {
	/** Where the login publishes the keys it signs tokens with, as a JSON Web Key Set. */
	readonly jwksUrl: string;
	/**
	 * How the key set is fetched, such as the login's service binding, so the request never leaves
	 * Cloudflare. Global `fetch` when there is none.
	 */
	readonly fetcher?: Pick<Fetcher, "fetch">;
	/** The `iss` every token must carry; MCP clients are sent here to sign in. */
	readonly issuer: string;
	/** The audiences a token may be for; it must carry at least one of them in `aud`. */
	readonly audience: string | ReadonlyArray<string>;
	/** The claim that names the space a token opens, which is also its workspace. A token without it opens nothing. */
	readonly spaceClaim: string;
	/** The claim that holds the caller's display name. `name` unless said otherwise. */
	readonly nameClaim?: string;
	/**
	 * The claim that holds the caller's role in the workspace, one of `owner`, `admin` and `member`,
	 * as the login decided it when it issued the token. `role` unless said otherwise. Absent, or
	 * anything but exactly one of those three, as a list of them is, the caller is a member.
	 */
	readonly roleClaim?: string;
	/**
	 * Whether a verified token is the person's own, as their inbox holds (`"person"`), or one their
	 * agents hold (`"agent"`), read from its claims. Only a person's may answer an ask, or snooze or
	 * archive one, so an agent can't answer its own: read a token as the person's only when the login
	 * says so, and as an agent's otherwise.
	 */
	// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type -- published: a deployment's own gate types its claims, and a type fixed to jose's JWTPayload would refuse a claim typed otherwise
	readonly as: (claims: Readonly<Record<string, unknown>>) => "person" | "agent";
	/**
	 * The most a token may have left to run as it is presented, in seconds: one whose `exp` is
	 * further off than that is refused. A host that removes a person once their credentials no
	 * longer let them in waits this long, so set it to the lifetime the login issues tokens with.
	 * Unset, any `exp` is taken. Every token must carry one, set or not.
	 */
	readonly maxLifetimeSeconds?: number;
}

const ROLES = ["owner", "admin", "member"] as const satisfies ReadonlyArray<Role>;

/** A claim of a token's, when it holds a string. */
const stringClaim = (payload: Readonly<JWTPayload>, name: string): string | undefined => {
	const read = z.string().safeParse(payload[name]);

	return read.success ? read.data : undefined;
};

/**
 * The role a claim holds, or `member` when it holds anything else. The gate reads the one value the
 * login signed and nothing more: a list is no role, and reading its highest would grant what the
 * login never decided.
 */
export const roleOf = (claim: string | undefined): Role =>
	ROLES.find((role) => role === claim) ?? "member";

/** The caller a token's claims name, read from the configured claims. */
const caller = z.object({
	sub: z.string().min(1),
	space: z.string().min(1),
});

/** The caller's display name, when the token carries a usable one; it never decides access. */
const nameOf = (claim: string | undefined): string | undefined =>
	claim !== undefined && claim.trim() !== "" ? claim : undefined;

/** The signature algorithms a token may use. `none` and the HMAC family are never among them. */
const ALGORITHMS = ["EdDSA", "ES256", "RS256"];

/** Failures that say the token is wrong, as opposed to the login's keys being out of reach. */
const refusals = [
	errors.JWTClaimValidationFailed,
	errors.JWTInvalid,
	errors.JWSInvalid,
	errors.JWSSignatureVerificationFailed,
	errors.JOSEAlgNotAllowed,
	errors.JOSENotSupported,
	errors.JWKSNoMatchingKey,
	errors.JWKSMultipleMatchingKeys,
];

/**
 * A gate for a deployment that serves a space per tenant behind any login that issues JWTs: a token
 * signed by one of the login's keys, from its issuer, for one of the audiences, opens the space its
 * claim names, as the person its `sub` names, or as one of their agents when `as` reads it so. The
 * workspace is the space. It checks the token and nothing else: who may call is decided when the
 * login issues a token, and `expiresAt` is the token's `exp`, so a call that waits can answer before
 * it. A token without an `exp` is refused, as is one running out later than `maxLifetimeSeconds`
 * from now when it is set: with no lookup per request, a token that never ran out would let its
 * holder in long after they left. Every claim of the verified token is handed on, for a
 * deployment's admission to read what the login put there. Keys are fetched from the key set and
 * cached by the isolate. A key set out of reach is not the caller's fault, so it fails the request
 * as a defect rather than refusing it.
 */
export const jwtGate = (options: JwtGateOptions): Gate => {
	const { fetcher, maxLifetimeSeconds } = options;

	const keys = createRemoteJWKSet(
		new URL(options.jwksUrl),
		fetcher === undefined ? {} : { [customFetch]: (url, init) => fetcher.fetch(url, init) },
	);

	const nameClaim = options.nameClaim ?? "name";
	const roleClaim = options.roleClaim ?? "role";
	const audience = Predicate.isString(options.audience) ? options.audience : [...options.audience];

	return {
		authenticate: Effect.fnUntraced(function* (request: Request) {
			const presented = credentialOf(request);

			if (presented === undefined) {
				return yield* new Unauthorized({ reason: "A bearer token is required." });
			}

			// One moment, in seconds since the epoch as `exp` is, for jose's checks and the lifetime's.
			const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

			const verified = yield* Effect.tryPromise({
				try: () =>
					jwtVerify(presented, keys, {
						issuer: options.issuer,
						audience,
						algorithms: ALGORITHMS,
						requiredClaims: ["exp"],
						currentDate: new Date(now * 1000),
					}),
				catch: (error) => error,
			}).pipe(
				Effect.catch((error) => {
					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					if (error instanceof errors.JWTExpired) {
						return Effect.fail(new Unauthorized({ reason: "The token has expired." }));
					}

					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					if (error instanceof errors.JWTClaimValidationFailed && error.claim === "exp") {
						return Effect.fail(
							new Unauthorized({ reason: "The token must carry an `exp`, a time it runs out." }),
						);
					}

					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					if (refusals.some((refusal) => error instanceof refusal)) {
						return Effect.fail(new Unauthorized({ reason: "The token is not valid." }));
					}

					return Effect.die(error);
				}),
			);

			const parsed = caller.safeParse({
				sub: verified.payload.sub,
				space: verified.payload[options.spaceClaim],
			});

			if (!parsed.success) {
				return yield* new Unauthorized({
					reason: `The token must name a person in \`sub\` and a space in \`${options.spaceClaim}\`.`,
				});
			}

			const { exp } = verified.payload;

			// jose refused a token without a numeric `exp` (`requiredClaims`), so one here is a defect.
			if (!Predicate.isNumber(exp)) {
				return yield* Effect.die(new Error("jose verified a token that has no numeric `exp`."));
			}

			if (maxLifetimeSeconds !== undefined && exp - now > maxLifetimeSeconds) {
				return yield* new Unauthorized({
					reason: "The token runs out later than this deployment allows.",
				});
			}

			const { sub, space } = parsed.data;
			const name = nameOf(stringClaim(verified.payload, nameClaim));

			const admitted: Admitted = {
				access: {
					workspace: space,
					space,
					actor: name === undefined ? { id: sub } : { id: sub, name },
					role: roleOf(stringClaim(verified.payload, roleClaim)),
					as: options.as(verified.payload),
				},
				expiresAt: exp * 1000,
				claims: verified.payload,
			};

			return admitted;
		}),
		authorizationServers: Effect.succeed([options.issuer]),
	};
};
