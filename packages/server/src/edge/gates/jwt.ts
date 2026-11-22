import type { Role } from "@loopbacktools/contract";
import { Clock, Effect, Predicate } from "effect";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { Unauthorized } from "../ports.ts";
import { NotConfigured } from "../problems.ts";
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
	 * The most a token may be issued to live, in seconds, as its login's own clock says it, `exp`
	 * less `iat`, and the most its `iat` may be ahead of the edge's clock. Set, every token must
	 * carry an `iat`, and one issued to live longer, however little of it is left, or stamped as
	 * issued further ahead, is refused, so none let in has more than twice this left. A host that
	 * waits this long after someone leaves, plus the most its login's clock may run ahead of the
	 * edge's, before it calls `removePerson` knows no token of theirs still lets them in, as long as
	 * the login stamps `iat` when it issues a token: one it dates later is let in once the edge's
	 * clock comes within this of it. Unset, any `exp` is taken, and a removal rests on the login's
	 * own lifetimes: the host must wait out the longest token the login issues. A positive number of
	 * seconds, or the gate refuses to be made (`NotConfigured`).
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

/** The most code points a display name the gate keeps may hold. */
const NAME_MAX = 100;

/**
 * What no display name the gate keeps may hold: a control character (Cc), a format character (Cf),
 * among them the zero-width ones, or a bidi control, which would show the rest of the name
 * reordered, so that "Ada" then "admin" reversed reads as someone else.
 */
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Bidi_Control}]/u;

/**
 * The caller's display name, when the token carries a usable one: not blank, at most `NAME_MAX`
 * code points, and holding nothing `UNSHOWN`. Every sharee of the caller's asks reads it, so one
 * that isn't is dropped, and the caller named by their id, as a token with no name is. It never
 * decides access.
 */
const nameOf = (claim: string | undefined): string | undefined =>
	claim !== undefined &&
	claim.trim() !== "" &&
	Array.from(claim).length <= NAME_MAX &&
	!UNSHOWN.test(claim)
		? claim
		: undefined;

/** The signature algorithms a token may use. `none` and the HMAC family are never among them. */
const ALGORITHMS = ["EdDSA", "ES256", "RS256"];

/** A time a token's claim gives, when it is one: a finite number of seconds since the epoch. */
const timeIn = (payload: Readonly<JWTPayload>, claim: "exp" | "iat"): number | undefined => {
	const value = payload[claim];

	return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
};

/** Why a token is refused when a time it must carry is missing, or is no time. */
const MISSING = {
	exp: "The token must carry an `exp`, a time it runs out.",
	iat: "The token must carry an `iat`, when it was issued.",
} as const;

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
 * it. With no lookup per request, a token that never ran out would let its holder in long after they
 * left, so a token without an `exp` that is a finite time is refused. With `maxLifetimeSeconds` set,
 * so is one without an `iat`, one issued to live longer than that, however little of it is left, and
 * one whose `iat` is further ahead of the edge's clock than that, so none let in has more than twice
 * the most left. Unset, the login's own lifetimes are the only bound.
 * Every claim of the verified token is handed on, for a deployment's admission to read what the
 * login put there. Keys are fetched from the key set and cached by the isolate. A key set out of
 * reach is not the caller's fault, so it fails the request as a defect rather than refusing it. A
 * `maxLifetimeSeconds` that is no positive number of seconds, `NaN` among them, which would let any
 * token in unbounded, refuses the gate as it is made (`NotConfigured`).
 */
export const jwtGate = (options: JwtGateOptions): Gate => {
	const { fetcher, maxLifetimeSeconds } = options;

	if (
		maxLifetimeSeconds !== undefined &&
		!(Number.isFinite(maxLifetimeSeconds) && maxLifetimeSeconds > 0)
	) {
		throw new NotConfigured(
			"The JWT gate's maxLifetimeSeconds must be a positive number of seconds, or unset.",
		);
	}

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

			// The edge's clock, for jose's checks of `exp` and `nbf`, and how far ahead `iat` is.
			const now = yield* Clock.currentTimeMillis;

			const verified = yield* Effect.tryPromise({
				try: () =>
					jwtVerify(presented, keys, {
						issuer: options.issuer,
						audience,
						algorithms: ALGORITHMS,
						currentDate: new Date(now),
					}),
				catch: (error) => error,
			}).pipe(
				Effect.catch((error) => {
					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					if (error instanceof errors.JWTExpired) {
						return Effect.fail(new Unauthorized({ reason: "The token has expired." }));
					}

					// jose refuses a time claim that is there and no number, before `timeIn` reads it.
					if (
						// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
						error instanceof errors.JWTClaimValidationFailed &&
						(error.claim === "exp" || error.claim === "iat")
					) {
						return Effect.fail(new Unauthorized({ reason: MISSING[error.claim] }));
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

			// The one check that the token runs out: jose takes a token without an `exp`, and any number
			// for one, and JSON reads `1e400` as Infinity, which is no time a token runs out, nor one it
			// was issued at.
			const exp = timeIn(verified.payload, "exp");

			if (exp === undefined) {
				return yield* new Unauthorized({ reason: MISSING.exp });
			}

			if (maxLifetimeSeconds !== undefined) {
				const iat = timeIn(verified.payload, "iat");

				if (iat === undefined) {
					return yield* new Unauthorized({ reason: MISSING.iat });
				}

				// Its whole life, as the login's own clock gives both ends, so no skew between the
				// login's clock and the edge's moves it.
				if (exp - iat > maxLifetimeSeconds) {
					return yield* new Unauthorized({
						reason: "The token was issued to live longer than this deployment allows.",
					});
				}

				// One stamped as issued later than the most from the edge's moment would have up to its
				// own life left on top of that: refused, so none let in has more than twice the most left,
				// while a login whose clock runs a little ahead is still taken.
				if (iat - Math.floor(now / 1000) > maxLifetimeSeconds) {
					return yield* new Unauthorized({
						reason: "The token says it was issued later than this deployment allows.",
					});
				}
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
