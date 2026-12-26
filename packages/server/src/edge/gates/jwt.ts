import type { Role } from "@loopbacktools/contract";
import { Clock, Effect, Predicate } from "effect";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { COMPOSITE_JOSE_ALG } from "../../composite.ts";
import { nameProblem } from "../../names.ts";
import { Unauthorized } from "../ports.ts";
import { NotConfigured, RetryLater } from "../problems.ts";
import type { Admitted, Gate } from "../ports.ts";
import type { Freshness } from "../../rpc/types.ts";
import { dpopChallenge, presentedOf, verifyDpopRequest } from "./dpop.ts";
import { EXPIRED } from "../looking.ts";
import { joinedVerifier, saysJoined } from "./joined.ts";

/** A signature algorithm a JWT gate can take, by its `alg`. `none` and the HMAC family are never among them. */
export type GateAlgorithm = typeof COMPOSITE_JOSE_ALG | "EdDSA" | "ES256" | "RS256";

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
	/**
	 * The audiences of the tokens that are good for everything the edge serves. A token must carry at
	 * least one of these, or of `mountAudiences`, in `aud`.
	 */
	readonly audience: string | ReadonlyArray<string>;
	/**
	 * The audiences whose tokens are good for one mount alone, each with that mount's name, such as
	 * `{ "https://api.example.com/fixture": "fixture" }`. A token that carries one is let in at that
	 * mount's paths alone (`Admitted.only`), whatever else its `aud` names, and only as DPoP, bound to its
	 * device's key: one sent as a bearer token is refused, and so is one that carries two mounts'.
	 * `deviceClaim` says what names the device (`Admitted.device`). An audience named here and in
	 * `audience` too, one that is empty, or one given no mount's name refuses the gate as it is made
	 * (`NotConfigured`). Unset, no token is for one mount alone, and one that carries only a mount's
	 * audience is refused.
	 *
	 * A login issues such a token for the mount's audience and no other, and never as a claim on a token
	 * for one of `audience`: an edge that isn't told of the mount's would take it for everything.
	 */
	readonly mountAudiences?: Readonly<Record<string, string>>;
	/**
	 * The signature algorithms a token may use: `EdDSA`, `ES256` and `RS256` unless said otherwise.
	 * `ML-DSA-87-ES384` is the joined signature of RFC 10073 (`@loopbacktools/server/composite`), which
	 * a quantum computer can't forge, and is taken only where it's named here: alone, or beside the one
	 * a login is leaving while tokens signed with that still live. Such a token names its key by `kid`,
	 * a key of the same set, and is held to everything below as any other is. A Worker checks it only
	 * with the compatibility flag `webcrypto_modern_algorithms`: without it, a token of that kind is a
	 * fault of the deployment (`NotConfigured`), and never refused. None at all refuses the gate as it
	 * is made (`NotConfigured`).
	 */
	readonly algorithms?: ReadonlyArray<GateAlgorithm>;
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
	 * Whether a verified token was issued to a client whose code goes to a website, as a web OAuth
	 * client's does, read from its claims: the login knows the client's redirects when it issues the
	 * token, and the edge sees none. Such a client runs none of the plugin's hooks, so it is listed
	 * none of the plugin's tools (`Admitted.website`). Read a token as a website's only when the login
	 * says so: a caller read as one only loses tools it can't use. Unset, no token is.
	 */
	// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type -- published: a deployment's own gate types its claims, and a type fixed to jose's JWTPayload would refuse a claim typed otherwise
	readonly website?: (claims: Readonly<Record<string, unknown>>) => boolean;
	/**
	 * The claim that names the device a token for one mount alone (`mountAudiences`) is for, such as the
	 * id the login keeps the device's sign-in under, so that what a mount says of a device can be looked up
	 * among the person's sign-ins. Such a token without it, or with anything but a text there, is
	 * refused. Unset, the device is named by the RFC 7638 thumbprint of the key the token is bound to,
	 * its `cnf.jkt`.
	 */
	readonly deviceClaim?: string;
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
	/**
	 * The most age, in seconds, a person's sign-in may have for an operation that deletes, or changes
	 * who holds authority: removing a group and setting who is in one. Their sign-in is the token's `auth_time` (OpenID Connect: when they last signed in, in
	 * seconds since the epoch), which the login stamps on every token it issues from that sign-in, an
	 * agent's among them. Set, the gate hands the core, with the caller, until when their sign-in is
	 * recent enough: this long after `auth_time`, or after the edge's now when `auth_time` is later,
	 * so a login whose clock runs ahead stretches nothing; or that it never is, for a token without
	 * an `auth_time` that is a finite time. The core refuses those operations, with 403
	 * `auth.reauthenticate`, once its own clock reaches that instant, so a sign-in exactly this old
	 * is stale, and serves everything else as before. A token whose `auth_time` is later than its
	 * `iat`, or than the edge's clock when it has no `iat`, in whole seconds, is refused outright: a
	 * sign-in can't come after the token it issued. Its freshness keeps the fraction of a second
	 * `auth_time` gives. Unset, nothing is read of `auth_time`, the caller's freshness is unbounded,
	 * and no operation asks for a recent sign-in. A positive number of seconds, or the gate refuses
	 * to be made (`NotConfigured`).
	 */
	readonly maxAuthAgeSeconds?: number;
	/**
	 * The origin clients call the deployment at, such as `https://api.example.com`, for a deployment
	 * behind a hop that hands the gate a request at another origin than the one the client called. A
	 * token bound to the client's key (`cnf.jkt`) comes with a DPoP proof naming the URL called, its
	 * `htu`, which the gate compares with the request's path at this origin, and, unset, with the
	 * request's own URL. An origin as `URL` writes one, with no path, query or trailing slash, or the
	 * gate refuses to be made (`NotConfigured`).
	 */
	readonly publicOrigin?: string;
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

/**
 * The caller's display name, when the token carries a usable one: `nameProblem` finds nothing
 * against it, the one rule a login can hold its own names to (`@loopbacktools/server/names`). Every
 * sharee of the caller's asks reads it, so one that isn't usable is dropped, and the caller named by
 * their id, as a token with no name is. It never decides access.
 */
const nameOf = (claim: string | undefined): string | undefined =>
	claim !== undefined && nameProblem(claim) === undefined ? claim : undefined;

/** The signature algorithms a token may use, unless the gate is told. */
const ALGORITHMS: ReadonlyArray<GateAlgorithm> = ["EdDSA", "ES256", "RS256"];

/** A time a token's claim gives, when it is one: a finite number of seconds since the epoch. */
const timeIn = (
	payload: Readonly<JWTPayload>,
	claim: "exp" | "iat" | "auth_time",
): number | undefined => {
	const value = payload[claim];

	return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
};

/** Why a token is refused when a time it must carry is missing, or is no time. */
const MISSING = {
	exp: "The token must carry an `exp`, a time it runs out.",
	iat: "The token must carry an `iat`, when it was issued.",
} as const;

/** Why a token is refused whose sign-in came after it was issued. */
const SIGNED_IN_AFTER = "The token says its person signed in after it was issued.";

/** Why a token bound to a key is refused as a bearer token. */
const BOUND_AS_BEARER =
	"The token is bound to a key: send it as `Authorization: DPoP`, with a DPoP proof.";

/** Why a token for one mount alone is refused as a bearer token. */
const ONLY_UNBOUND =
	"The token is for one mount alone, and is good only with its device's key: send it as `Authorization: DPoP`, with a DPoP proof.";

/** Why a token is refused that carries the audiences of two mounts, as it can't be for either alone. */
const ONLY_TWO = "The token is for more than one mount alone.";

/** Why a token bound to no key is refused as DPoP. */
const NOT_BOUND = "The token carries no key thumbprint, `cnf.jkt`, for a DPoP proof to match.";

/**
 * Whether a token is bound to a key: its `cnf` carries a `jkt` (RFC 9449 §6.1), whatever that
 * holds, so a token whose `jkt` is no thumbprint is bound too, to no key a proof could show.
 */
const isBound = (payload: Readonly<JWTPayload>): boolean =>
	Predicate.isObject(payload.cnf) && "jkt" in payload.cnf;

/** The RFC 7638 thumbprint of the key a token is bound to, its `cnf.jkt`, when that is a string. */
const jktOf = (payload: Readonly<JWTPayload>): string | undefined => {
	const read = z.object({ jkt: z.string() }).safeParse(payload.cnf);

	return read.success ? read.data.jkt : undefined;
};

/** The audiences a verified token carries: its `aud`, one of them or several. */
const audiencesOf = ({ aud }: Readonly<JWTPayload>): ReadonlyArray<string> =>
	Predicate.isString(aud) ? [aud] : (aud ?? []);

/** Whether an option the gate takes as an origin is unset, or an origin as `URL` writes one. */
const originOrUnset = (origin: string | undefined) =>
	origin === undefined || (URL.canParse(origin) && new URL(origin).origin === origin);

/** Whether an option the gate takes as seconds is unset, or a positive finite number of them. */
const secondsOrUnset = (seconds: number | undefined) =>
	seconds === undefined || (Number.isFinite(seconds) && seconds > 0);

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
 * A fetch of the login's key set that failed before the login answered, as one the network drops
 * does: the fetcher's own rejection is its `cause`. The gate's own fetch throws it, so a failure of
 * the fetcher's is told from jose's, a `TypeError` of jose's among them, by its class.
 */
class KeySetUnreached extends Error {
	override readonly name = "KeySetUnreached";
}

/**
 * Failures that say the login's key set is out of reach, which a moment's wait may mend, as opposed
 * to the token or the gate being wrong: jose's timeout of its fetch, and the fetcher's own
 * rejection. The third, an answer that is no 200, or no JSON, jose throws as its base `JOSEError`,
 * told from every other of its errors by its code, since each of those has its own.
 */
const outOfReach = [errors.JWKSTimeout, KeySetUnreached];

/** A fetch refused because one that failed a moment ago still stands for it: no new failure. */
class KeySetStillUnreached extends KeySetUnreached {}

/**
 * How long a fetch of the login's key set may take: 3 seconds. Loopback's own login answers within 2,
 * with the key set it reads or the last it read, so a fetch still out after 3 isn't coming. jose's
 * own default is 5.
 */
const KEY_SET_WITHIN_MS = 3000;

/**
 * How long a fetch of the key set that failed stands for the next: 30 seconds, jose's own wait between
 * fetches for a key its copy lacks. Meanwhile a call that would fetch is answered at once as the failed
 * fetch was, and fetches nothing. It's kept as a time, never as the fetch itself: on Workers a fetch
 * begun in one request can't be awaited from another once that request has ended (jose drops a shared
 * fetch there for that reason).
 */
const KEY_SET_FAILED_KEPT_MS = 30_000;

/** What a caller is told while the login's key set is out of reach. */
const KEYS_OUT_OF_REACH =
	"This deployment's sign-in keys can't be read just now: try again in a moment.";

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
 * the most left. Unset, the login's own lifetimes are the only bound. With `maxAuthAgeSeconds` set,
 * the caller is handed on with until when their sign-in, `auth_time`, is recent enough for what
 * deletes or moves authority, which the core holds them to, and a token whose sign-in is later than
 * its issue is refused; without it, their freshness is unbounded. A token bound to a key, its
 * `cnf.jkt`, is let in only as DPoP, with a proof of that key made for the request
 * (`verifyDpopRequest`), and is refused as a bearer token; a refusal of a token sent as DPoP, or of
 * a bound one sent as a bearer token, carries the DPoP challenge (RFC 9449 §7.1).
 * Every claim of the verified token is handed on, for a deployment's admission to read what the
 * login put there, whether its client is a website's, as `website` reads it, and the one mount it
 * is good for, where its audience is a mount's (`mountAudiences`), with its device, by `deviceClaim` or
 * the key it is bound to. Keys are fetched from the key set and cached by the isolate. A key set out of
 * reach is not the caller's fault, so it refuses nothing: the request dies as `RetryLater`, which asks the caller to try again and is
 * logged as a warning, never paging. A
 * `maxLifetimeSeconds` or a `maxAuthAgeSeconds` that is no positive number of seconds, `NaN` among
 * them, which would let any token in unbounded, or hold no sign-in to anything, refuses the gate as
 * it is made (`NotConfigured`), and so does a `publicOrigin` that is no origin, and an audience that is
 * a mount's and everything's at once. Given `algorithms`, a
 * token may be signed with the joined signature too. Both kinds meet once the signature is checked,
 * before any claim is read, so there is one set of checks and neither kind is held to less.
 */
export const jwtGate = (options: JwtGateOptions): Gate => {
	const { fetcher, maxLifetimeSeconds, maxAuthAgeSeconds, publicOrigin, deviceClaim } = options;
	const algorithms = options.algorithms ?? ALGORITHMS;

	if (algorithms.length === 0) {
		throw new NotConfigured(
			"The JWT gate's algorithms must name at least one, or be unset: with none, it would refuse every token.",
		);
	}

	if (!secondsOrUnset(maxLifetimeSeconds)) {
		throw new NotConfigured(
			"The JWT gate's maxLifetimeSeconds must be a positive number of seconds, or unset.",
		);
	}

	if (!secondsOrUnset(maxAuthAgeSeconds)) {
		throw new NotConfigured(
			"The JWT gate's maxAuthAgeSeconds must be a positive number of seconds, or unset.",
		);
	}

	if (!originOrUnset(publicOrigin)) {
		throw new NotConfigured(
			"The JWT gate's publicOrigin must be an origin, such as https://api.example.com, with no path, query or trailing slash, or unset.",
		);
	}

	const everywhere = Predicate.isString(options.audience) ? [options.audience] : options.audience;
	const mountOf = new Map(Object.entries(options.mountAudiences ?? {}));

	for (const [audience, mount] of mountOf) {
		if (everywhere.includes(audience)) {
			throw new NotConfigured(
				`The JWT gate's audience ${audience} is named for everything and for the mount "${mount}" alone: name it in \`audience\` or in \`mountAudiences\`, never in both.`,
			);
		}

		if (audience === "" || mount === "") {
			throw new NotConfigured(
				`The JWT gate's mountAudiences must name each audience and its mount, and neither may be empty: it has "${audience}" for the mount "${mount}".`,
			);
		}
	}

	const audience = [...everywhere, ...mountOf.keys()];

	/**
	 * How recent a sign-in is, at `now` (ms), for a token whose `auth_time` is `signedIn`: unbounded
	 * without a most age; never, for a sign-in the token says nothing of; and otherwise the most age
	 * from the sign-in, or from the edge's now for one stamped later, so a login's clock running
	 * ahead stretches nothing, whatever bounds its `iat`.
	 */
	const freshness = (signedIn: number | undefined, now: number): Freshness => {
		if (maxAuthAgeSeconds === undefined) {
			return "unbounded";
		}

		if (signedIn === undefined) {
			return "never";
		}

		return Math.min(signedIn * 1000, now) + maxAuthAgeSeconds * 1000;
	};

	// Until when a read of the key set that failed stands for the next fetch, in ms since 1970: set where
	// every way a read fails meets (in `authenticate`), and checked where jose would fetch.
	let failedUntil = 0;

	const keys = createRemoteJWKSet(new URL(options.jwksUrl), {
		timeoutDuration: KEY_SET_WITHIN_MS,
		// Asked only where jose would fetch: a copy that has grown old, or a token whose key the copy
		// lacks. A token whose key is in a copy still fresh is checked without it, failed fetch or not.
		[customFetch]: async (url, init) => {
			if (Date.now() < failedUntil) {
				throw new KeySetStillUnreached("The login's key set couldn't be fetched a moment ago.");
			}

			try {
				return await (fetcher === undefined ? fetch(url, init) : fetcher.fetch(url, init));
			} catch (error) {
				// Once jose's own timeout has fired, the failure is that: jose names it `JWKSTimeout`.
				if (init.signal.aborted) {
					throw error;
				}

				throw new KeySetUnreached("The login's key set couldn't be fetched.", { cause: error });
			}
		},
	});

	// jose checks every kind of token but the joined one, and is told of no other.
	const classical = algorithms.filter((algorithm) => algorithm !== COMPOSITE_JOSE_ALG);
	const takesJoined = algorithms.includes(COMPOSITE_JOSE_ALG);
	const verifyJoined = joinedVerifier(keys);

	const nameClaim = options.nameClaim ?? "name";
	const roleClaim = options.roleClaim ?? "role";

	return {
		authenticate: Effect.fnUntraced(function* (request: Request) {
			const presented = presentedOf(request);

			if (presented === undefined) {
				return yield* new Unauthorized({ reason: "A bearer token is required." });
			}

			// A token sent as DPoP is refused in that scheme's challenge, whichever check refuses it: the
			// scheme the client used is plain, and RFC 9449 §7.2 answers in its challenge.
			const refuse = (reason: string) =>
				new Unauthorized(
					presented.scheme === "DPoP"
						? { reason, challenge: dpopChallenge("invalid_token") }
						: { reason },
				);

			// The edge's clock, for jose's checks of `exp` and `nbf`, how far ahead `iat` is, a sign-in
			// in a token without an `iat`, and a DPoP proof's `iat`.
			const now = yield* Clock.currentTimeMillis;

			// What every token's claims are held to, by jose, once its signature is checked.
			const claims = { issuer: options.issuer, audience, currentDate: new Date(now) };

			const verified = yield* Effect.tryPromise({
				try: (): Promise<{ readonly payload: JWTPayload }> =>
					takesJoined && saysJoined(presented.token)
						? verifyJoined(presented.token, claims)
						: jwtVerify(presented.token, keys, { ...claims, algorithms: classical }),
				catch: (error) => error,
			}).pipe(
				Effect.catch((error) => {
					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					if (error instanceof errors.JWTExpired) {
						return Effect.fail(refuse(EXPIRED));
					}

					// jose refuses a time claim that is there and no number, before `timeIn` reads it.
					if (
						// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
						error instanceof errors.JWTClaimValidationFailed &&
						(error.claim === "exp" || error.claim === "iat")
					) {
						return Effect.fail(refuse(MISSING[error.claim]));
					}

					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					if (refusals.some((refusal) => error instanceof refusal)) {
						return Effect.fail(refuse("The token is not valid."));
					}

					if (
						// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for these classes' own instances; a tag or name test would also take another class's error, or a copy
						outOfReach.some((kind) => error instanceof kind) ||
						// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances, by its code, which no subclass of it shares
						(error instanceof errors.JOSEError && error.code === errors.JOSEError.code)
					) {
						// Every way a read of the key set fails meets here, and only those: a 200 that isn't a key set's
						// JSON among them, never a token's own fault, each of which is a subclass with its own code. It
						// stands for the next fetch, but one refused for a failure kept already doesn't stand again.
						// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances
						if (!(error instanceof KeySetStillUnreached)) {
							failedUntil = Date.now() + KEY_SET_FAILED_KEPT_MS;
						}

						return Effect.die(new RetryLater(KEYS_OUT_OF_REACH, { cause: error }));
					}

					return Effect.die(error);
				}),
			);

			const parsed = caller.safeParse({
				sub: verified.payload.sub,
				space: verified.payload[options.spaceClaim],
			});

			if (!parsed.success) {
				return yield* refuse(
					`The token must name a person in \`sub\` and a space in \`${options.spaceClaim}\`.`,
				);
			}

			// The one check that the token runs out: jose takes a token without an `exp`, and any number
			// for one, and JSON reads `1e400` as Infinity, which is no time a token runs out, nor one it
			// was issued at.
			const exp = timeIn(verified.payload, "exp");

			if (exp === undefined) {
				return yield* refuse(MISSING.exp);
			}

			if (maxLifetimeSeconds !== undefined) {
				const iat = timeIn(verified.payload, "iat");

				if (iat === undefined) {
					return yield* refuse(MISSING.iat);
				}

				// Its whole life, as the login's own clock gives both ends, so no skew between the
				// login's clock and the edge's moves it.
				if (exp - iat > maxLifetimeSeconds) {
					return yield* refuse("The token was issued to live longer than this deployment allows.");
				}

				// One stamped as issued later than the most from the edge's moment would have up to its
				// own life left on top of that: refused, so none let in has more than twice the most left,
				// while a login whose clock runs a little ahead is still taken.
				if (iat - Math.floor(now / 1000) > maxLifetimeSeconds) {
					return yield* refuse("The token says it was issued later than this deployment allows.");
				}
			}

			// A sign-in the token says nothing of, or gives no finite time for, is never recent.
			const signedIn =
				maxAuthAgeSeconds === undefined ? undefined : timeIn(verified.payload, "auth_time");

			// Against its own `iat`, which the login's clock stamped as it stamped this, so no skew
			// between the two clocks moves it; against the edge's clock only for a token without one.
			// By the whole second: a login stamps `iat` in whole seconds and may stamp `auth_time` from a
			// sign-in's milliseconds, so a token minted in the sign-in's own second is no later than it.
			if (
				signedIn !== undefined &&
				Math.floor(signedIn) > (timeIn(verified.payload, "iat") ?? Math.floor(now / 1000))
			) {
				return yield* refuse(SIGNED_IN_AFTER);
			}

			// A token bound to a key is let in only as DPoP, with a proof of that key made for this
			// request (RFC 9449 §7.1): sent as a bearer token, it is refused (§7.2), and one sent as
			// DPoP that is bound to no key has nothing for a proof to be checked against.
			if (presented.scheme === "Bearer" && isBound(verified.payload)) {
				return yield* new Unauthorized({
					reason: BOUND_AS_BEARER,
					challenge: dpopChallenge("invalid_token"),
				});
			}

			// A token for one mount alone is its device's, which proves it by the key it is bound to: as a
			// bearer token it proves nothing, and is refused.
			const [only, another] = new Set(
				audiencesOf(verified.payload).flatMap((each) => mountOf.get(each) ?? []),
			);

			if (another !== undefined) {
				return yield* refuse(ONLY_TWO);
			}

			if (only !== undefined && presented.scheme === "Bearer") {
				return yield* new Unauthorized({
					reason: ONLY_UNBOUND,
					challenge: dpopChallenge("invalid_token"),
				});
			}

			const jkt = presented.scheme === "DPoP" ? jktOf(verified.payload) : undefined;

			if (presented.scheme === "DPoP") {
				if (jkt === undefined) {
					return yield* refuse(NOT_BOUND);
				}

				yield* verifyDpopRequest(request, presented.token, jkt, now, publicOrigin);
			}

			// Named by the login's own claim where the deployment says so, and never by the key instead
			// where that is missing: a mount would take one device for two.
			const device = deviceClaim === undefined ? jkt : stringClaim(verified.payload, deviceClaim);

			if (only !== undefined && (device === undefined || device === "")) {
				return yield* refuse(
					`The token is for one mount alone, and must name its device in \`${deviceClaim}\`.`,
				);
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
				freshUntil: freshness(signedIn, now),
				claims: verified.payload,
				website: options.website?.(verified.payload) === true,
				...(only !== undefined && { only, ...(device !== undefined && { device }) }),
			};

			// Once it runs out, it is refused in the scheme it was sent in, as it would be if it came again.
			return presented.scheme === "DPoP"
				? { ...admitted, challenge: dpopChallenge("invalid_token") }
				: admitted;
		}),
		authorizationServers: Effect.succeed([options.issuer]),
	};
};
