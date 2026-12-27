import { Clock, Effect, Exit } from "effect";
import type { JWTPayload } from "jose";
import {
	base64url,
	CompactSign,
	decodeJwt,
	errors,
	exportJWK,
	generateKeyPair,
	SignJWT,
	UnsecuredJWT,
} from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPOSITE_JOSE_ALG } from "../../src/composite.ts";
import { verifyDpopRequest } from "../../src/edge/gates/dpop.ts";
import { jwtGate, roleOf } from "../../src/edge/gates/jwt.ts";
import type { JwtGateOptions } from "../../src/edge/gates/jwt.ts";
import { Unauthorized } from "../../src/edge/ports.ts";
import { NotConfigured, RetryLater } from "../../src/edge/problems.ts";
import type { Admitted } from "../../src/edge/ports.ts";
import { createDpopKey, dpopProof, keysOffP256, withoutCurve } from "./dpop.ts";
import {
	defectOf,
	INVALID_PROOF,
	INVALID_TOKEN,
	KEYS_OUT_OF_REACH,
	outcomeOf,
	presenting,
	refusal,
	rfcKey,
	WHOAMI,
} from "./gate.ts";

const ISSUER = "https://login.test";
const AUDIENCE = "https://edge.test/mcp";
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;

const login = await generateKeyPair("EdDSA", { extractable: true });
const stranger = await generateKeyPair("EdDSA", { extractable: true });
const jwks = { keys: [{ ...(await exportJWK(login.publicKey)), kid: "login-1", alg: "EdDSA" }] };

const OPTIONS: JwtGateOptions = {
	jwksUrl: JWKS_URL,
	issuer: ISSUER,
	audience: ["https://app.login.test", AUDIENCE],
	spaceClaim: "workspace",
	as: (claims) => (claims["kind"] === "person" ? "person" : "agent"),
};

/** The gate as hosted sets it: no token issued to live longer than its Auth's five minutes. */
const BOUNDED: JwtGateOptions = { ...OPTIONS, maxLifetimeSeconds: 300 };

/** Why the bounded gate refuses a token issued to live longer than its most. */
const LIVES_LONGER = "The token was issued to live longer than this deployment allows.";

/** A day, in seconds: the most age of a sign-in hosted's Auth takes for what deletes (`freshAge`). */
const DAY = 24 * 60 * 60;

/** The bounded gate, also asking for a sign-in within a day for what deletes or moves authority. */
const FRESH: JwtGateOptions = { ...BOUNDED, maxAuthAgeSeconds: DAY };

/** Why a gate asking for a recent sign-in refuses a token whose sign-in came after it. */
const SIGNED_IN_AFTER = "The token says its person signed in after it was issued.";

/**
 * A token from the login, for `sub` in `workspace`, with any claim or header overridden: issued now
 * unless `issued` names another moment, in seconds, or `null` for no `iat`, and good for five minutes
 * from now unless `expires` names another moment. Both come from one reading of the clock: from two,
 * the second can turn in between, and the token would live a second longer than a gate may take.
 */
const token = (
	claims: JWTPayload = {},
	{
		key = login.privateKey,
		issuer = ISSUER,
		audience = AUDIENCE,
		now = Math.floor(Date.now() / 1000),
		expires = now + 300,
		subject = "person-1",
		issued = now,
	}: {
		key?: CryptoKey;
		issuer?: string;
		audience?: string;
		now?: number;
		expires?: number | null;
		subject?: string | null;
		issued?: number | null;
	} = {},
) => {
	let jwt = new SignJWT({ workspace: "acme", name: "Ada", kind: "person", ...claims })
		.setProtectedHeader({ alg: "EdDSA", kid: "login-1" })
		.setIssuer(issuer)
		.setAudience(audience);

	if (issued !== null) {
		jwt = jwt.setIssuedAt(issued);
	}

	if (expires !== null) {
		jwt = jwt.setExpirationTime(expires);
	}

	return (subject === null ? jwt : jwt.setSubject(subject)).sign(key);
};

/** The key set fetches seen by the global `fetch`, and how the login answers for its key set. */
let fetched: Array<string> = [];
let keySet: () => Promise<Response> = async () => Response.json(jwks);

beforeEach(() => {
	fetched = [];
	keySet = async () => Response.json(jwks);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		// oxlint-disable-next-line @nkzw/no-instanceof -- fetch's input is a string, a URL or a Request, told apart by their classes
		fetched.push(input instanceof Request ? input.url : String(input));

		return keySet();
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

const admit = (bearer: string | null, options: JwtGateOptions = OPTIONS) =>
	Effect.runPromiseExit(
		jwtGate(options).authenticate(
			new Request("https://edge.test/whoami", {
				headers: bearer === null ? {} : { Authorization: `Bearer ${bearer}` },
			}),
		),
	);

/** `bearer` asked of one gate, `gate`, which keeps what it fetched between requests. */
const asked = (gate: ReturnType<typeof jwtGate>, bearer: string) =>
	Effect.runPromiseExit(
		gate.authenticate(
			new Request("https://edge.test/whoami", { headers: { Authorization: `Bearer ${bearer}` } }),
		),
	);

/** What the gate did with a token: let it in, handing on until when its sign-in is fresh, or refused it. */
const freshnessOf = (exit: Exit.Exit<Admitted, unknown>) =>
	Exit.isSuccess(exit) ? { freshUntil: exit.value.freshUntil } : { refused: refusal(exit) };

/** Makes a gate that takes `audience` for everything, and `its` for the mount `mount` alone. */
const making =
	(audience: string | ReadonlyArray<string>, mount: string, its = "https://edge.test/fixture") =>
	() =>
		jwtGate({ ...OPTIONS, audience, mountAudiences: { [its]: mount } });

describe("a JWT gate", () => {
	it("opens the space the token's claim names, as the person its subject names", async () => {
		const exit = await admit(await token());
		expect(Exit.isSuccess(exit) && exit.value.access).toEqual({
			workspace: "acme",
			space: "acme",
			actor: { id: "person-1", name: "Ada" },
			role: "member",
			as: "person",
		});
		expect(fetched).toEqual([JWKS_URL]);
	});

	it("reads the role claim as one role, and anything else as a member", async () => {
		const roleOfToken = async (claims: JWTPayload, options = OPTIONS) => {
			const exit = await admit(await token(claims), options);

			return Exit.isSuccess(exit) ? exit.value.access.role : undefined;
		};

		expect(await roleOfToken({ role: "owner" })).toBe("owner");
		expect(await roleOfToken({ role: "admin" })).toBe("admin");
		expect(await roleOfToken({ role: "member" })).toBe("member");
		// A list is no role the login signs: it is read as a member, never as its highest.
		expect(await roleOfToken({ role: "member,owner" })).toBe("member");
		expect(await roleOfToken({})).toBe("member");
		expect(await roleOfToken({ role: 42 })).toBe("member");
		expect(await roleOfToken({ position: "admin" }, { ...OPTIONS, roleClaim: "position" })).toBe(
			"admin",
		);
		expect(roleOf("admin, member")).toBe("member");
		expect(roleOf(" owner")).toBe("member");
		expect(roleOf("Owner")).toBe("member");
		expect(roleOf("superuser")).toBe("member");
	});

	it("says whether the token is the person's or an agent's, as the deployment reads its verified claims", async () => {
		const read: Array<JWTPayload> = [];

		const options: JwtGateOptions = {
			...OPTIONS,
			as: (claims) => {
				read.push(claims);

				return OPTIONS.as(claims);
			},
		};

		const agent = await admit(await token({ kind: "agent" }), options);
		expect(Exit.isSuccess(agent) && agent.value.access).toEqual({
			workspace: "acme",
			space: "acme",
			actor: { id: "person-1", name: "Ada" },
			role: "member",
			as: "agent",
		});
		const person = await admit(await token(), options);
		expect(Exit.isSuccess(person) && person.value.access.as).toBe("person");
		expect(read).toEqual([
			expect.objectContaining({ sub: "person-1", kind: "agent", iss: ISSUER }),
			expect.objectContaining({ sub: "person-1", kind: "person", iss: ISSUER }),
		]);

		const unsigned = new UnsecuredJWT({ workspace: "acme", kind: "person" })
			.setSubject("person-1")
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setExpirationTime("5m")
			.encode();

		expect(refusal(await admit(unsigned, options))).toHaveProperty("_tag", "Unauthorized");
		expect(read).toHaveLength(2);
	});

	it("refuses a token without an exp", async () => {
		// One that never ran out would let its holder in after they left, as long as it was kept.
		expect(outcomeOf(await admit(await token({}, { expires: null })))).toEqual({
			refused: new Unauthorized({ reason: "The token must carry an `exp`, a time it runs out." }),
		});
	});

	it("refuses a token living longer than the gate's most", async () => {
		const exp = Math.floor(Date.now() / 1000) + 3600;
		const hourLong = await token({}, { expires: exp });

		expect(outcomeOf(await admit(hourLong, BOUNDED))).toEqual({
			refused: new Unauthorized({ reason: LIVES_LONGER }),
		});

		// A gate given no most takes it, expiring with it.
		expect(outcomeOf(await admit(hourLong))).toEqual({ admitted: exp * 1000 });
	});

	it("refuses an hour-long token 56 minutes old when the most is 300", async () => {
		// Only four minutes are left of it, but it was issued to live an hour: one a departed person
		// kept would let them in again once it was near its end.
		const now = Math.floor(Date.now() / 1000);
		const late = await token({}, { issued: now - 3360, expires: now + 240 });

		expect(outcomeOf(await admit(late, BOUNDED))).toEqual({
			refused: new Unauthorized({ reason: LIVES_LONGER }),
		});
	});

	it("admits a token within the most, expiring with it", async () => {
		const exp = Math.floor(Date.now() / 1000) + 300;
		const exit = await admit(await token({}, { expires: exp }), BOUNDED);

		expect(outcomeOf(exit)).toEqual({ admitted: exp * 1000 });
	});

	it("admits a five-minute token from a login whose clock runs two seconds ahead", async () => {
		// Its life is read from the login's own clock alone, `exp` less `iat`.
		const now = Math.floor(Date.now() / 1000);
		const ahead = await token({}, { issued: now + 2, expires: now + 302 });

		expect(outcomeOf(await admit(ahead, BOUNDED))).toEqual({ admitted: (now + 302) * 1000 });
	});

	it("refuses a token issued further ahead of the edge's clock than the most, however short its life", async () => {
		// Five minutes long by its own `exp` and `iat`, but those ten years on: let in, it would have
		// ten years left.
		const issued = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 60 * 60;
		const postdated = await token({}, { issued, expires: issued + 300 });

		expect(outcomeOf(await admit(postdated, BOUNDED))).toEqual({
			refused: new Unauthorized({
				reason: "The token says it was issued later than this deployment allows.",
			}),
		});
	});

	it("refuses a token without an iat when the most is set, and asks for none without it", async () => {
		const undated = await token({}, { issued: null });

		expect(outcomeOf(await admit(undated, BOUNDED))).toEqual({
			refused: new Unauthorized({ reason: "The token must carry an `iat`, when it was issued." }),
		});

		expect(outcomeOf(await admit(undated))).toEqual({ admitted: expect.any(Number) });
	});

	it("refuses an exp that is no finite time, as a login may sign `1e400`", async () => {
		// JSON reads `1e400` as Infinity, which jose takes for a number: written by hand, as jose's
		// own builder refuses it.
		const claims = {
			workspace: "acme",
			kind: "person",
			sub: "person-1",
			iss: ISSUER,
			aud: AUDIENCE,
			iat: Math.floor(Date.now() / 1000),
		};

		const forever = await new CompactSign(
			new TextEncoder().encode(`${JSON.stringify(claims).slice(0, -1)},"exp":1e400}`),
		)
			.setProtectedHeader({ alg: "EdDSA", kid: "login-1" })
			.sign(login.privateKey);

		for (const options of [OPTIONS, BOUNDED]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(outcomeOf(await admit(forever, options))).toEqual({
				refused: new Unauthorized({ reason: "The token must carry an `exp`, a time it runs out." }),
			});
		}
	});

	it("refuses, as it is made, an audience that is a mount's and everything's at once, or an empty audience or name", () => {
		for (const both of [
			"https://edge.test/fixture",
			["https://edge.test/inbox", "https://edge.test/fixture"],
		]) {
			expect(making(both, "fixture"), String(both)).toThrow(NotConfigured);
			expect(making(both, "fixture"), String(both)).toThrow("never in both");
		}

		for (const empty of [
			making("https://edge.test/inbox", ""),
			making("https://edge.test/inbox", "fixture", ""),
		]) {
			expect(empty).toThrow(NotConfigured);
			expect(empty).toThrow("neither may be empty");
		}

		expect(making("https://edge.test/inbox", "fixture")).not.toThrow();
	});

	it("refuses, as it is made, a most that is no positive number of seconds", () => {
		for (const most of [Number.NaN, Number.POSITIVE_INFINITY, 0, -300]) {
			const made = () => jwtGate({ ...OPTIONS, maxLifetimeSeconds: most });

			expect(made, String(most)).toThrow(NotConfigured);
			expect(made, String(most)).toThrow(
				"The JWT gate's maxLifetimeSeconds must be a positive number of seconds, or unset.",
			);
		}
	});

	it("hands on until when its person's sign-in is recent enough, its auth_time and the most age later", async () => {
		const now = Math.floor(Date.now() / 1000);
		const signedIn = now - 3600;

		expect(freshnessOf(await admit(await token({ auth_time: signedIn }), FRESH))).toEqual({
			freshUntil: (signedIn + DAY) * 1000,
		});

		// One that came as the token was issued is as recent as a sign-in can be.
		expect(
			freshnessOf(
				await admit(
					await token({ auth_time: now - 60 }, { issued: now - 60, expires: now + 240 }),
					FRESH,
				),
			),
		).toEqual({ freshUntil: (now - 60 + DAY) * 1000 });
	});

	it("hands on no freshness at all for a token that says nothing of its sign-in, or no time for it", async () => {
		const claims = {
			workspace: "acme",
			kind: "person",
			sub: "person-1",
			iss: ISSUER,
			aud: AUDIENCE,
			iat: Math.floor(Date.now() / 1000),
			exp: Math.floor(Date.now() / 1000) + 300,
		};

		// JSON reads `1e400` as Infinity: written by hand, as jose's own builder refuses it.
		const forever = await new CompactSign(
			new TextEncoder().encode(`${JSON.stringify(claims).slice(0, -1)},"auth_time":1e400}`),
		)
			.setProtectedHeader({ alg: "EdDSA", kid: "login-1" })
			.sign(login.privateKey);

		for (const bearer of [
			await token(),
			await token({ auth_time: "yesterday" }),
			await token({ auth_time: null }),
			forever,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(freshnessOf(await admit(bearer, FRESH))).toEqual({ freshUntil: "never" });
		}
	});

	it("refuses a token that says its person signed in after it was issued, or with no iat after now", async () => {
		const now = Math.floor(Date.now() / 1000);
		const after = new Unauthorized({ reason: SIGNED_IN_AFTER });

		// After its iat, though before the edge's now: a sign-in can't come after its own token.
		expect(
			freshnessOf(
				await admit(
					await token({ auth_time: now - 100 }, { issued: now - 200, expires: now + 100 }),
					FRESH,
				),
			),
		).toEqual({ refused: after });

		expect(freshnessOf(await admit(await token({ auth_time: now + 60 }), FRESH))).toEqual({
			refused: after,
		});

		// A gate that asks for no `iat` reads a token without one against its own clock.
		const unbounded = { ...OPTIONS, maxAuthAgeSeconds: DAY };
		const undated = (signedIn: number) => token({ auth_time: signedIn }, { issued: null });

		expect(freshnessOf(await admit(await undated(now + 60), unbounded))).toEqual({
			refused: after,
		});
		expect(freshnessOf(await admit(await undated(now - 60), unbounded))).toEqual({
			freshUntil: (now - 60 + DAY) * 1000,
		});
	});

	it("compares a sign-in with its token by the whole second, keeping the fraction in its freshness", async () => {
		// A login stamps `auth_time` from a sign-in's milliseconds, and `iat` in whole seconds: a token
		// minted in the sign-in's own second says it was issued before it.
		const issued = Math.floor(Date.now() / 1000) - 60;
		const signedIn = (at: number) => token({ auth_time: at }, { issued, expires: issued + 300 });

		expect(freshnessOf(await admit(await signedIn(issued + 0.5), FRESH))).toEqual({
			freshUntil: (issued + 0.5) * 1000 + DAY * 1000,
		});
		expect(freshnessOf(await admit(await signedIn(issued + 1), FRESH))).toEqual({
			refused: new Unauthorized({ reason: SIGNED_IN_AFTER }),
		});

		// With no `iat`, against the edge's clock, in whole seconds as well.
		const now = Math.floor(Date.now() / 1000);
		const undated = await token({ auth_time: now + 0.999 }, { issued: null });

		expect(freshnessOf(await admit(undated, { ...OPTIONS, maxAuthAgeSeconds: DAY }))).toEqual({
			freshUntil: expect.any(Number),
		});
	});

	it("hands on unbounded freshness, and refuses nothing for it, when no most age is set", async () => {
		const now = Math.floor(Date.now() / 1000);

		for (const claims of [{}, { auth_time: now - 30 * DAY }, { auth_time: now + 3600 }]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const exit = await admit(await token(claims), BOUNDED);

			expect(freshnessOf(exit), JSON.stringify(claims)).toEqual({ freshUntil: "unbounded" });
		}
	});

	it("counts a sign-in stamped ahead of the edge's clock from the edge's now, so a clock ahead stretches nothing", async () => {
		// A login whose clock runs an hour ahead stamps `iat` and `auth_time` an hour on. With no most
		// lifetime, nothing bounds `iat`: counted from its `auth_time`, the sign-in would stay fresh an
		// hour longer than the most age allows.
		const hourOn = Math.floor(Date.now() / 1000) + 3600;
		const ahead = await token({ auth_time: hourOn }, { issued: hourOn, expires: hourOn + 300 });
		const before = Date.now();
		const exit = await admit(ahead, { ...OPTIONS, maxAuthAgeSeconds: DAY });
		const after = Date.now();

		const read = freshnessOf(exit);
		const freshUntil = "freshUntil" in read ? read.freshUntil : read.refused;

		expect(freshUntil).toBeGreaterThanOrEqual(before + DAY * 1000);
		expect(freshUntil).toBeLessThanOrEqual(after + DAY * 1000);
	});

	it("refuses, as it is made, a most age that is no positive number of seconds", () => {
		for (const most of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -60]) {
			const made = () => jwtGate({ ...OPTIONS, maxAuthAgeSeconds: most });

			expect(made, String(most)).toThrow(NotConfigured);
			expect(made, String(most)).toThrow(
				"The JWT gate's maxAuthAgeSeconds must be a positive number of seconds, or unset.",
			);
		}
	});

	it("hands admission every claim of the verified token, its own included", async () => {
		const exp = Math.floor(Date.now() / 1000) + 600;
		const exit = await admit(await token({ plan: "free" }, { expires: exp }));

		if (Exit.isFailure(exit)) {
			throw new Error("expected the token to be admitted");
		}

		expect(exit.value.claims).toEqual({
			plan: "free",
			workspace: "acme",
			name: "Ada",
			kind: "person",
			sub: "person-1",
			iss: ISSUER,
			aud: AUDIENCE,
			iat: expect.any(Number),
			exp,
		});
	});

	it("names the issuer as its authorization server", async () => {
		expect(await Effect.runPromise(jwtGate(OPTIONS).authorizationServers)).toEqual([ISSUER]);
	});

	it("accepts a single audience as a string", async () => {
		const exit = await admit(await token(), { ...OPTIONS, audience: AUDIENCE });
		expect(Exit.isSuccess(exit)).toBe(true);
	});

	it("refuses a request without a token", async () => {
		const refused = refusal(await admit(null));
		expect(refused).toHaveProperty("_tag", "Unauthorized");
		expect(refused).toMatchObject({
			reason: "A bearer token is required.",
		});
	});

	it("refuses a token for a mount's audience altogether unless it is told of that mount's", async () => {
		const mounts = await token({}, { audience: "https://edge.test/fixture" });

		expect(outcomeOf(await admit(mounts))).toEqual({
			refused: new Unauthorized({ reason: "The token is not valid." }),
		});

		// The control: told of it, the gate takes the audience, and asks for the device's key instead.
		const told = await admit(mounts, {
			...OPTIONS,
			mountAudiences: { "https://edge.test/fixture": "fixture" },
		});

		expect(JSON.stringify(outcomeOf(told))).toContain("for one mount alone");
	});

	it("refuses a token from another issuer, for another audience, or signed by another key", async () => {
		for (const bearer of [
			await token({}, { issuer: "https://elsewhere.test" }),
			await token({}, { audience: "https://elsewhere.test/mcp" }),
			await token({}, { key: stranger.privateKey }),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = refusal(await admit(bearer));
			expect(refused).toHaveProperty("_tag", "Unauthorized");
			expect(refused).toMatchObject({
				reason: "The token is not valid.",
			});
		}
	});

	it("refuses an expired token, saying so", async () => {
		const exit = await admit(await token({}, { expires: Math.floor(Date.now() / 1000) - 60 }));
		expect(refusal(exit)).toMatchObject({ reason: "The token has expired." });
	});

	it("refuses an unsigned token, and one signed with an algorithm it does not allow", async () => {
		const unsigned = new UnsecuredJWT({ workspace: "acme" })
			.setSubject("person-1")
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setExpirationTime("5m")
			.encode();

		const hmac = await new SignJWT({ workspace: "acme" })
			.setProtectedHeader({ alg: "HS256", kid: "login-1" })
			.setSubject("person-1")
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setExpirationTime("5m")
			.sign(new TextEncoder().encode("a-shared-secret-anyone-could-guess"));

		for (const bearer of [unsigned, hmac]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await admit(bearer))).toHaveProperty("_tag", "Unauthorized");
		}
	});

	it("opens the space for a person whose token carries no usable name, naming them by id", async () => {
		for (const name of [
			"",
			"   ",
			42,
			// Joiners and selectors alone show nothing: the name is blank.
			"\u200D",
			"\u200C",
			" \uFE0F ",
			// Braille blank draws an empty cell: it is not default-ignorable, but shows nothing.
			"\u2800",
			"\u2800\u2800 ",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const exit = await admit(await token({ name }));
			expect(Exit.isSuccess(exit) && exit.value.access.actor).toEqual({ id: "person-1" });
		}
	});

	it("admits a name holding U+202E with no name, and one holding any control or character that shows nothing, or too long", async () => {
		for (const name of [
			// Right-to-left override, which shows what follows it reversed.
			"\u202Eevil",
			// Right-to-left isolate.
			"Ada\u2067 admin",
			// Right-to-left mark.
			"Ada\u200F",
			// Left-to-right mark.
			"Ada\u200E",
			// Bell (Cc).
			"Ada\u0007",
			// Next line (Cc).
			"Ada\u0085",
			// Zero-width space.
			"Ada\u200B",
			// Soft hyphen.
			"Ada\u00AD",
			// Hangul fillers, which are letters that show nothing: a name of one looks blank.
			"\u3164",
			"Ada\u115F",
			"Ada\u1160",
			// A tag character, which shows nothing outside an emoji's tag sequence.
			"Ada\u{E0041}",
			// A variation selector other than the two that choose text or emoji.
			"Ada\uFE00",
			"a".repeat(101),
			"\u{1F600}".repeat(101),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const exit = await admit(await token({ name }));
			expect(Exit.isSuccess(exit) && exit.value.access.actor, JSON.stringify(name)).toEqual({
				id: "person-1",
			});
		}
	});

	it("keeps a name whose joiners and selectors shape what it shows: an emoji's ZWJ, a Persian name's ZWNJ", async () => {
		for (const name of [
			// Woman technologist: woman, ZWJ, laptop.
			"Ada \u{1F469}\u200D\u{1F4BB}",
			// Persian, whose ZWNJ keeps two letters of one word from joining.
			"\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
			// A heart chosen as emoji (VS16) and a star as text (VS15).
			"Ada \u2764\uFE0F \u2606\uFE0E",
			// A blank character inside a name with letters is kept.
			"A\u2800da",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const exit = await admit(await token({ name }));
			expect(Exit.isSuccess(exit) && exit.value.access.actor, JSON.stringify(name)).toEqual({
				id: "person-1",
				name,
			});
		}
	});

	it("keeps a name of a hundred code points, however many UTF-16 units it takes", async () => {
		for (const name of ["a".repeat(100), "\u{1F600}".repeat(100), "Zoë Ångström-Łukasz 李"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const exit = await admit(await token({ name }));
			expect(Exit.isSuccess(exit) && exit.value.access.actor, name).toEqual({
				id: "person-1",
				name,
			});
		}
	});

	it("reads the name from the claim it is told to", async () => {
		const exit = await admit(await token({ display: "Ada L." }), {
			...OPTIONS,
			nameClaim: "display",
		});

		expect(Exit.isSuccess(exit) && exit.value.access.actor).toEqual({
			id: "person-1",
			name: "Ada L.",
		});
	});

	it("refuses a token that names no space or no person, never opening a default one", async () => {
		for (const bearer of [
			await token({ workspace: undefined }),
			await token({ workspace: "" }),
			await token({}, { subject: null }),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = refusal(await admit(bearer));
			expect(refused).toHaveProperty("_tag", "Unauthorized");
			expect(refused).toMatchObject({
				reason: "The token must name a person in `sub` and a space in `workspace`.",
			});
		}
	});

	it("dies asking for a retry, not refusing, when the login's key set answers anything but 200", async () => {
		keySet = async () => new Response("down", { status: 503 });
		const died = defectOf(await admit(await token()));
		expect(died).toBeInstanceOf(RetryLater);
		expect(died).toMatchObject({ message: KEYS_OUT_OF_REACH });
		expect(died.cause).toBeInstanceOf(errors.JOSEError);
		expect(died.cause).toHaveProperty("code", errors.JOSEError.code);
	});

	it("dies asking for a retry when jose times the key set's fetch out", async () => {
		// The fetch's own timeout, fired before the fetch is made: the fetcher rejects with its
		// reason, as `fetch` does, and jose names that `JWKSTimeout`.
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(
			AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")),
		);

		const fetcher = {
			fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
				init?.signal?.throwIfAborted();

				return Response.json(jwks);
			},
		};

		const died = defectOf(await admit(await token(), { ...OPTIONS, fetcher }));
		expect(died).toBeInstanceOf(RetryLater);
		expect(died).toMatchObject({ message: KEYS_OUT_OF_REACH });
		expect(died.cause).toBeInstanceOf(errors.JWKSTimeout);
	});

	it("dies asking for a retry when the fetcher can't reach the login at all", async () => {
		const lost = new TypeError("Network connection lost.");

		keySet = async () => {
			throw lost;
		};

		const died = defectOf(await admit(await token()));
		expect(died).toBeInstanceOf(RetryLater);
		expect(died).toMatchObject({ message: KEYS_OUT_OF_REACH });
		expect(died.cause).toHaveProperty("cause", lost);
	});

	it("dies as itself, not asking for a retry, on a failure that no moment's wait mends", async () => {
		// A clock that reads no time, which the gate hands jose as `currentDate`: jose throws a
		// `TypeError` on the bad option, once it has the key set.
		const bearer = await token();
		vi.spyOn(Date, "now").mockReturnValue(Number.NaN);
		const broken = defectOf(await admit(bearer));
		vi.mocked(Date.now).mockRestore();
		expect(broken).toBeInstanceOf(TypeError);
		expect(fetched).toEqual([JWKS_URL]);

		// A login that answers 200 with something that is no key set: jose's own `JWKSInvalid`.
		keySet = async () => Response.json({ keys: "none" });
		const invalid = defectOf(await admit(await token()));
		expect(invalid).toBeInstanceOf(errors.JWKSInvalid);
	});

	it("doesn't fetch a key set that couldn't be fetched again for 30 seconds, and answers meanwhile as out of reach, never refusing", async () => {
		const gate = jwtGate(OPTIONS);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		keySet = async () => new Response("down", { status: 503 });

		for (let at = 0; at < 5; at += 1) {
			clock.mockReturnValue(now + at * 5000);
			// oxlint-disable-next-line no-await-in-loop -- one request after another, as they come
			const died = defectOf(await asked(gate, await token()));

			expect(died).toBeInstanceOf(RetryLater);
			expect(died).toMatchObject({ message: KEYS_OUT_OF_REACH });
		}

		expect(fetched).toEqual([JWKS_URL]);

		keySet = async () => Response.json(jwks);
		clock.mockReturnValue(now + 30_001);
		expect(Exit.isSuccess(await asked(gate, await token()))).toBe(true);
		expect(fetched).toEqual([JWKS_URL, JWKS_URL]);
	});

	it("keeps a key set that answered 200 with something that isn't its JSON for 30 seconds too", async () => {
		const gate = jwtGate(OPTIONS);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		keySet = async () => new Response("<html>down</html>", { status: 200 });

		for (let at = 0; at < 5; at += 1) {
			clock.mockReturnValue(now + at * 5000);
			// oxlint-disable-next-line no-await-in-loop -- one request after another, as they come
			expect(defectOf(await asked(gate, await token()))).toBeInstanceOf(RetryLater);
		}

		expect(fetched).toEqual([JWKS_URL]);
	});

	it("doesn't make a kept failure stand longer each time it answers for it", async () => {
		const gate = jwtGate(OPTIONS);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		keySet = async () => new Response("down", { status: 503 });
		await asked(gate, await token());
		clock.mockReturnValue(now + 29_000);
		await asked(gate, await token());

		keySet = async () => Response.json(jwks);
		clock.mockReturnValue(now + 30_001);
		expect(Exit.isSuccess(await asked(gate, await token()))).toBe(true);
		expect(fetched).toEqual([JWKS_URL, JWKS_URL]);
	});

	it("keeps no failure for tokens that fail their own checks, so a token of a new key is still fetched for", async () => {
		const gate = jwtGate(OPTIONS);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		expect(Exit.isSuccess(await asked(gate, await token()))).toBe(true);

		clock.mockReturnValue(now + 20_000);

		for (const bad of [
			await token({}, { key: stranger.privateKey }),
			await token({}, { audience: "https://elsewhere.test" }),
			await token({}, { issuer: "https://another.test" }),
			await token(
				{},
				{ expires: Math.floor(now / 1000) - 60, issued: Math.floor(now / 1000) - 120 },
			),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one request after another, as they come
			expect(refusal(await asked(gate, bad))).toHaveProperty("_tag", "Unauthorized");
		}

		// The login has a new key, past jose's wait for a key its copy lacks.
		keySet = async () =>
			Response.json({
				keys: [
					...jwks.keys,
					{ ...(await exportJWK(stranger.publicKey)), kid: "login-2", alg: "EdDSA" },
				],
			});

		clock.mockReturnValue(now + 31_000);

		const renewed = await new SignJWT({ workspace: "acme", name: "Ada", kind: "person" })
			.setProtectedHeader({ alg: "EdDSA", kid: "login-2" })
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setSubject("person-1")
			.setIssuedAt(Math.floor((now + 31_000) / 1000))
			.setExpirationTime(Math.floor((now + 31_000) / 1000) + 300)
			.sign(stranger.privateKey);

		expect(Exit.isSuccess(await asked(gate, renewed))).toBe(true);
		expect(fetched).toEqual([JWKS_URL, JWKS_URL]);
	});

	it("lets a token in whose key its copy holds, while a fetch that failed is kept", async () => {
		const gate = jwtGate(OPTIONS);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		expect(Exit.isSuccess(await asked(gate, await token()))).toBe(true);

		// Past jose's wait for a key its copy lacks, and well inside the copy's own life.
		clock.mockReturnValue(now + 60_000);
		keySet = async () => new Response("down", { status: 503 });

		const unknown = await new SignJWT({ workspace: "acme", kind: "person" })
			.setProtectedHeader({ alg: "EdDSA", kid: "login-2" })
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setSubject("person-1")
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(stranger.privateKey);

		expect(defectOf(await asked(gate, unknown))).toBeInstanceOf(RetryLater);
		expect(fetched).toEqual([JWKS_URL, JWKS_URL]);

		expect(Exit.isSuccess(await asked(gate, await token()))).toBe(true);
		expect(fetched).toEqual([JWKS_URL, JWKS_URL]);
	});

	it("gives a fetch of the key set 3 seconds, as Loopback's own login answers within 2", async () => {
		const waits = vi.spyOn(AbortSignal, "timeout");
		await admit(await token());

		expect(waits).toHaveBeenCalledWith(3000);
	});

	it("fetches the key set through the `fetcher` it is given, and never through global fetch", async () => {
		const through: Array<string> = [];

		const fetcher = {
			fetch: async (input: RequestInfo | URL) => {
				// oxlint-disable-next-line @nkzw/no-instanceof -- fetch's input is a string, a URL or a Request, told apart by their classes
				through.push(input instanceof Request ? input.url : String(input));

				return Response.json(jwks);
			},
		};

		const exit = await admit(await token(), { ...OPTIONS, fetcher });
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(through).toEqual([JWKS_URL]);
		expect(globalThis.fetch).not.toHaveBeenCalled();
		expect(fetched).toEqual([]);
	});

	it.each(["EdDSA", COMPOSITE_JOSE_ALG])(
		"reads the key set again for a key it doesn't hold once in 30 s at most, and for any key after 10 minutes: %s",
		async (alg) => {
			// A token's key is looked for before anything is checked with it, so these signatures are no
			// one's, and this holds on a Node without ML-DSA too: only the fetches are counted.
			const naming = (kid: string) =>
				[{ alg, kid }, {}].map((part) => base64url.encode(JSON.stringify(part))).join(".");

			keySet = async () => Response.json({ keys: [...jwks.keys, rfcKey("composite-1")] });

			const gate = jwtGate({ ...OPTIONS, algorithms: ["EdDSA", COMPOSITE_JOSE_ALG] });
			const start = Date.now();
			const clock = vi.spyOn(Date, "now");

			/** How often the key set has been read once a token that names `kid` has come, `at` seconds on. */
			const readsAt = async (at: number, kid: string) => {
				clock.mockReturnValue(start + at * 1000);
				const bearer = `${naming(kid)}.${base64url.encode(new Uint8Array(64))}`;
				await Effect.runPromiseExit(gate.authenticate(presenting("Bearer", bearer, [])));

				return fetched.length;
			};

			const held = alg === "EdDSA" ? "login-1" : "composite-1";

			expect(await readsAt(0, "unheard-of")).toBe(1);
			expect(await readsAt(29, "unheard-of")).toBe(1);
			expect(await readsAt(31, "unheard-of")).toBe(2);
			expect(await readsAt(60, "unheard-of")).toBe(2);
			expect(await readsAt(62, held)).toBe(2);
			expect(await readsAt(62, "unheard-of")).toBe(3);
			expect(await readsAt(661, held)).toBe(3);
			expect(await readsAt(663, held)).toBe(4);
		},
	);
});

/** Why the gate refuses what it does of a token bound to a key, and of its proof. */
const BOUND_AS_BEARER =
	"The token is bound to a key: send it as `Authorization: DPoP`, with a DPoP proof.";

const NOT_BOUND = "The token carries no key thumbprint, `cnf.jkt`, for a DPoP proof to match.";
const NO_PROOF = "A DPoP-bound token needs one DPoP proof, as one JWT in one `DPoP` header.";
const PROOF_INVALID = "The DPoP proof is not valid.";
const PROOF_ALG = "The DPoP proof must be signed with ES256.";
const PROOF_TYP = "The DPoP proof's `typ` must be `dpop+jwt`.";
const PROOF_CLAIMS = "The DPoP proof must carry `jti`, `htm`, `htu`, `iat` and `ath`.";
const PROOF_KEY = "The DPoP proof is signed by a key the token isn't bound to.";
const PROOF_METHOD = "The DPoP proof is for another method.";
const PROOF_URL = "The DPoP proof is for another URL.";
const PROOF_TOKEN = "The DPoP proof is for another token.";
const PROOF_OLD = "The DPoP proof was made more than 60 seconds ago.";
const PROOF_AHEAD = "The DPoP proof is dated more than 5 seconds ahead of this server's clock.";

/**
 * RFC 9449 §7.1's example (Figure 13): its access token, the URL it is sent to, the proof that goes
 * with it and the proof's `iat`, and the key thumbprint §6.1 binds the token to, its proof's key's.
 */
const RFC_TOKEN = "Kz~8mXK1EalYznwH-LC-1fBAo.4Ljp~zsPE_NeO.gxU";
const RFC_URL = "https://resource.example.org/protectedresource";

const RFC_PROOF =
	"eyJ0eXAiOiJkcG9wK2p3dCIsImFsZyI6IkVTMjU2IiwiandrIjp7Imt0eSI6IkVDIiwieCI6Imw4dEZyaHgtMzR0VjNoUklDUkRZOXpDa0RscEJoRjQyVVFVZldWQVdCRnMiLCJ5IjoiOVZFNGpmX09rX282NHpiVFRsY3VOSmFqSG10NnY5VERWclUwQ2R2R1JEQSIsImNydiI6IlAtMjU2In19.eyJqdGkiOiJlMWozVl9iS2ljOC1MQUVCIiwiaHRtIjoiR0VUIiwiaHR1IjoiaHR0cHM6Ly9yZXNvdXJjZS5leGFtcGxlLm9yZy9wcm90ZWN0ZWRyZXNvdXJjZSIsImlhdCI6MTU2MjI2MjYxOCwiYXRoIjoiZlVIeU8ycjJaM0RaNTNFc05yV0JiMHhXWG9hTnk1OUlpS0NBcWtzbVFFbyJ9.2oW9RP35yRqzhrtNP86L-Ey71EOptxRimPPToA1plemAgR6pxHF8y6-yqyVnmcw6Fy1dqd-jfxSYoMxhAJpLjA";

const RFC_IAT = 1_562_262_618;
const RFC_JKT = "0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I";

/** A clock that reads `at` (ms) as now, and sleeps as the system's does. */
const clockAt = (at: number): Clock.Clock => {
	const system = Clock.Clock.defaultValue();

	return {
		currentTimeMillisUnsafe: () => at,
		currentTimeMillis: Effect.succeed(at),
		currentTimeNanosUnsafe: () => BigInt(at) * 1_000_000n,
		currentTimeNanos: Effect.succeed(BigInt(at) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => system.monotonicTimeNanosUnsafe(),
		monotonicTimeNanos: system.monotonicTimeNanos,
		sleep: (duration) => system.sleep(duration),
	};
};

/** What the gate answers `request`, its clock held at `now` (ms) when one is given. */
const authenticate = (
	request: Request,
	{ options = OPTIONS, now }: { options?: JwtGateOptions; now?: number } = {},
) => {
	const authenticating = jwtGate(options).authenticate(request);

	return Effect.runPromiseExit(
		now === undefined
			? authenticating
			: Effect.provideService(authenticating, Clock.Clock, clockAt(now)),
	);
};

describe("a JWT gate, for a token bound to a device's key (DPoP, RFC 9449)", () => {
	it("admits a bound token with its proof", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });

		const exit = await authenticate(presenting("DPoP", bound, [proof]));
		expect(outcomeOf(exit)).toEqual({ admitted: exp * 1000 });
		expect(Exit.isSuccess(exit) && exit.value.access).toEqual({
			workspace: "acme",
			space: "acme",
			actor: { id: "person-1", name: "Ada" },
			role: "member",
			as: "person",
		});

		// The scheme's name is any case, as Bearer's is (RFC 9110 §11.1), and a POST takes its own proof.
		const posted = await dpopProof(device, { htm: "POST", htu: WHOAMI, accessToken: bound });
		expect(
			outcomeOf(await authenticate(presenting("dpop", bound, [posted], { method: "POST" }))),
		).toEqual({ admitted: exp * 1000 });
	});

	it("names the challenge a call is refused with once its token runs out, as it refuses the token then", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });

		const admitted = await authenticate(presenting("DPoP", bound, [proof]));
		expect(Exit.isSuccess(admitted) && admitted.value.challenge).toBe(INVALID_TOKEN);

		expect(
			refusal(await authenticate(presenting("DPoP", bound, [proof]), { now: exp * 1000 })),
		).toMatchObject({ reason: "The token has expired.", challenge: INVALID_TOKEN });

		// One sent as Bearer is refused in the edge's own challenge, then as now.
		const unbound = await authenticate(presenting("Bearer", await token(), []));
		expect(Exit.isSuccess(unbound) && "challenge" in unbound.value).toBe(false);
	});

	it("refuses a bound token sent as Bearer", async () => {
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });

		// RFC 9449 §7.2: a resource that takes both schemes "MUST reject a DPoP-bound access token
		// received as a bearer token", with its proof beside it or without.
		for (const proofs of [[], [proof]]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = refusal(await authenticate(presenting("Bearer", bound, proofs)));

			expect(refused).toBeInstanceOf(Unauthorized);
			expect(refused).toMatchObject({
				reason: BOUND_AS_BEARER,
				challenge: INVALID_TOKEN,
			});
		}

		// Whatever its `cnf.jkt` holds binds a token, one that is no thumbprint among it.
		const odd = await token({ cnf: { jkt: 42 } });
		expect(refusal(await authenticate(presenting("Bearer", odd, [])))).toMatchObject({
			reason: BOUND_AS_BEARER,
			challenge: INVALID_TOKEN,
		});
	});

	it("refuses DPoP for a token with no cnf", async () => {
		const device = await createDpopKey();

		// No `cnf`, a `cnf` binding it no other way the gate knows, and a `jkt` that is no thumbprint.
		for (const claims of [{}, { cnf: {} }, { cnf: { jkt: 42 } }]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const unbound = await token(claims);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: unbound });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await authenticate(presenting("DPoP", unbound, [proof])))).toMatchObject({
				reason: NOT_BOUND,
				challenge: INVALID_TOKEN,
			});
		}
	});

	it("refuses a bound token with no proof, two proofs, or a proof that is no JWT", async () => {
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });

		// RFC 9449 §7.1: the resource "MUST check that a DPoP proof was also received"; §4.3: not more
		// than one `DPoP` header, and a single, well-formed JWT in it.
		for (const proofs of [[], [proof, proof], ["no-jwt"]]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await authenticate(presenting("DPoP", bound, proofs)))).toMatchObject({
				reason: NO_PROOF,
				challenge: INVALID_PROOF,
			});
		}
	});

	it("refuses a proof by another key, for another method or URL, or another token's ath", async () => {
		const device = await createDpopKey();
		const thief = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const another = await token({ cnf: { jkt: device.jkt } }, { subject: "person-2" });

		const proofFor = (claims: Partial<Parameters<typeof dpopProof>[1]>, key = device) =>
			dpopProof(key, { htm: "GET", htu: WHOAMI, accessToken: bound, ...claims });

		// The device's own proof, its claims and its key named as they are, signed by the thief's key.
		const forged = await new SignJWT(decodeJwt(await proofFor({})))
			.setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: device.publicJwk })
			.sign(thief.privateKey);

		const cases: ReadonlyArray<readonly [string, string]> = [
			[await proofFor({}, thief), PROOF_KEY],
			[forged, PROOF_INVALID],
			[await proofFor({ htm: "POST" }), PROOF_METHOD],
			// A method is case-sensitive (RFC 9110 §9.1).
			[await proofFor({ htm: "get" }), PROOF_METHOD],
			[await proofFor({ htu: "https://edge.test/asks" }), PROOF_URL],
			[await proofFor({ htu: "https://elsewhere.test/whoami" }), PROOF_URL],
			[await proofFor({ htu: "http://edge.test/whoami" }), PROOF_URL],
			[await proofFor({ htu: "https://edge.test:8443/whoami" }), PROOF_URL],
			[await proofFor({ htu: "/whoami" }), PROOF_URL],
			[await proofFor({ accessToken: another }), PROOF_TOKEN],
			// One made for a token endpoint, which carries no `ath`.
			[await dpopProof(device, { htm: "GET", htu: WHOAMI }), PROOF_CLAIMS],
		];

		for (const [proof, reason] of cases) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await authenticate(presenting("DPoP", bound, [proof]))), reason).toMatchObject(
				{ reason, challenge: INVALID_PROOF },
			);
		}
	});

	it("refuses alg other than ES256, and typ other than dpop+jwt", async () => {
		const ed = await createDpopKey("EdDSA");
		const edBound = await token({ cnf: { jkt: ed.jkt } });
		const edProof = await dpopProof(ed, { htm: "GET", htu: WHOAMI, accessToken: edBound });
		expect(refusal(await authenticate(presenting("DPoP", edBound, [edProof])))).toMatchObject({
			reason: PROOF_ALG,
			challenge: INVALID_PROOF,
		});

		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });

		for (const typ of ["JWT", "at+jwt", "dpop"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound, typ });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await authenticate(presenting("DPoP", bound, [proof]))), typ).toMatchObject({
				reason: PROOF_TYP,
				challenge: INVALID_PROOF,
			});
		}
	});

	it("accepts iat 5 s ahead and 60 s old, refuses 6 s ahead and 61 s old", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });

		// The gate's clock held half a second into a second: the window is counted in whole seconds of
		// the edge's clock, as jose counts a token's.
		const second = Math.floor(Date.now() / 1000);
		const now = second * 1000 + 500;

		const madeAt = async (iat: number) =>
			outcomeOf(
				await authenticate(
					presenting("DPoP", bound, [
						await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound, iat }),
					]),
					{ now },
				),
			);

		expect({
			fiveAhead: await madeAt(second + 5),
			sixtyOld: await madeAt(second - 60),
			sixAhead: await madeAt(second + 6),
			sixtyOneOld: await madeAt(second - 61),
		}).toEqual({
			fiveAhead: { admitted: exp * 1000 },
			sixtyOld: { admitted: exp * 1000 },
			sixAhead: {
				refused: expect.objectContaining({ reason: PROOF_AHEAD, challenge: INVALID_PROOF }),
			},
			sixtyOneOld: {
				refused: expect.objectContaining({ reason: PROOF_OLD, challenge: INVALID_PROOF }),
			},
		});
	});

	it("ignores the query and fragment in htu", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });

		// RFC 9449 §4.3: htu matches the request's URL "ignoring any query and fragment parts", the
		// request's or the proof's.
		for (const [url, htu] of [
			[`${WHOAMI}?feed=own`, WHOAMI],
			[WHOAMI, `${WHOAMI}?feed=own#top`],
			[`${WHOAMI}?feed=own`, `${WHOAMI}?feed=workspace`],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const proof = await dpopProof(device, { htm: "GET", htu, accessToken: bound });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const exit = await authenticate(presenting("DPoP", bound, [proof], { url }));

			expect(outcomeOf(exit), htu).toEqual({ admitted: exp * 1000 });
		}
	});

	it("compares htu with the request's URL as URLs, its scheme and host in any case and its default port written or not", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });

		// RFC 9449 §4.3: syntax- and scheme-based normalization (RFC 3986 §6.2.2, §6.2.3) before comparing.
		for (const htu of ["HTTPS://EDGE.test/whoami", "https://edge.test:443/whoami"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const proof = await dpopProof(device, { htm: "GET", htu, accessToken: bound });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(outcomeOf(await authenticate(presenting("DPoP", bound, [proof]))), htu).toEqual({
				admitted: exp * 1000,
			});
		}
	});

	it("checks htu against the public origin it is given, for a hop that changes the URL it sees", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });
		const behind = { ...OPTIONS, publicOrigin: "https://edge.test" };

		// The client called https://edge.test/whoami; a hop in front of the gate handed it on to another origin.
		const seen = "http://internal.test/whoami";
		const called = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });
		const asSeen = await dpopProof(device, { htm: "GET", htu: seen, accessToken: bound });

		expect({
			calledBehind: outcomeOf(
				await authenticate(presenting("DPoP", bound, [called], { url: seen }), { options: behind }),
			),
			seenBehind: outcomeOf(
				await authenticate(presenting("DPoP", bound, [asSeen], { url: seen }), { options: behind }),
			),
			calledWithout: outcomeOf(
				await authenticate(presenting("DPoP", bound, [called], { url: seen })),
			),
		}).toEqual({
			calledBehind: { admitted: exp * 1000 },
			seenBehind: { refused: expect.objectContaining({ reason: PROOF_URL }) },
			calledWithout: { refused: expect.objectContaining({ reason: PROOF_URL }) },
		});
	});

	it("refuses, as it is made, a public origin that is no origin", () => {
		for (const publicOrigin of [
			"",
			"edge.test",
			"https://edge.test/",
			"https://edge.test/api",
			"https://edge.test?x=1",
			"HTTPS://EDGE.TEST",
		]) {
			expect(() => jwtGate({ ...OPTIONS, publicOrigin }), publicOrigin).toThrow(NotConfigured);
		}

		expect(() => jwtGate({ ...OPTIONS, publicOrigin: "https://edge.test:8443" })).not.toThrow();
	});

	it("matches RFC 9449 §7.1's ath for its example token", async () => {
		// The RFC's own request and proof, its key the one §6.1 binds the example token to, at the
		// proof's own `iat`: nothing of this test's or the gate's made any of it.
		const request = new Request(RFC_URL, {
			headers: { Authorization: `DPoP ${RFC_TOKEN}`, DPoP: RFC_PROOF },
		});

		const verified = await Effect.runPromiseExit(
			verifyDpopRequest(request, RFC_TOKEN, RFC_JKT, RFC_IAT * 1000),
		);

		expect(Exit.isSuccess(verified)).toBe(true);

		const anotherToken = refusal(
			await Effect.runPromiseExit(
				verifyDpopRequest(request, `${RFC_TOKEN}x`, RFC_JKT, RFC_IAT * 1000),
			),
		);

		expect(anotherToken).toBeInstanceOf(Unauthorized);
		expect(anotherToken).toMatchObject({ reason: PROOF_TOKEN, challenge: INVALID_PROOF });
	});

	it("refuses a proof whose jwk is no point on P-256, as WebCrypto refuses to import it", async () => {
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });

		// The device signs; the header names a key that is no P-256 point, which the client chose.
		for (const [kind, jwk] of await keysOffP256()) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound, jwk });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await authenticate(presenting("DPoP", bound, [proof]))), kind).toMatchObject({
				reason: PROOF_INVALID,
				challenge: INVALID_PROOF,
			});
		}
	});

	it("refuses a proof whose jwk names no curve", async () => {
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });

		const proof = await dpopProof(device, {
			htm: "GET",
			htu: WHOAMI,
			accessToken: bound,
			jwk: withoutCurve(device.publicJwk),
		});

		// Node refuses to import it; the Workers runtime imports it, and jose refuses its thumbprint
		// (http.test.ts).
		expect(refusal(await authenticate(presenting("DPoP", bound, [proof])))).toMatchObject({
			reason: PROOF_INVALID,
			challenge: INVALID_PROOF,
		});
	});

	it("takes a jwk's key_ops as WebCrypto does: refuses one without verify, admits one with it", async () => {
		const device = await createDpopKey();
		const exp = Math.floor(Date.now() / 1000) + 300;
		const bound = await token({ cnf: { jkt: device.jkt } }, { expires: exp });

		const withKeyOps = async (keyOps: ReadonlyArray<string>) =>
			outcomeOf(
				await authenticate(
					presenting("DPoP", bound, [
						await dpopProof(device, {
							htm: "GET",
							htu: WHOAMI,
							accessToken: bound,
							jwk: { ...device.publicJwk, key_ops: [...keyOps] },
						}),
					]),
				),
			);

		// No use at all, jose's refusal to verify with it, and one WebCrypto won't give a public key.
		expect({
			none: await withKeyOps([]),
			sign: await withKeyOps(["sign"]),
			verify: await withKeyOps(["verify"]),
		}).toEqual({
			none: {
				refused: expect.objectContaining({ reason: PROOF_INVALID, challenge: INVALID_PROOF }),
			},
			sign: {
				refused: expect.objectContaining({ reason: PROOF_INVALID, challenge: INVALID_PROOF }),
			},
			verify: { admitted: exp * 1000 },
		});
	});

	it("refuses a proof that carries an exp it is past", async () => {
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });

		const proof = await dpopProof(device, {
			htm: "GET",
			htu: WHOAMI,
			accessToken: bound,
			exp: Math.floor(Date.now() / 1000) - 10,
		});

		expect(refusal(await authenticate(presenting("DPoP", bound, [proof])))).toMatchObject({
			reason: PROOF_INVALID,
			challenge: INVALID_PROOF,
		});
	});

	it("dies as itself, not refusing the proof, on a failure in its check that is no fault of the proof's", async () => {
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });

		// An edge clock that reads no time, which the check hands jose as `currentDate`: jose throws a
		// `TypeError` on the bad option, whatever the proof.
		const broken = defectOf(
			await Effect.runPromiseExit(
				verifyDpopRequest(presenting("DPoP", bound, [proof]), bound, device.jkt, Number.NaN),
			),
		);

		expect(broken).toBeInstanceOf(TypeError);
		expect(broken).not.toBeInstanceOf(Unauthorized);
	});

	it("answers a token presented as DPoP and refused for itself in the DPoP challenge", async () => {
		const device = await createDpopKey();

		const expired = await token(
			{ cnf: { jkt: device.jkt } },
			{ expires: Math.floor(Date.now() / 1000) - 60 },
		);

		const forged = await token({ cnf: { jkt: device.jkt } }, { key: stranger.privateKey });

		// RFC 9449 §7.2: where the scheme a client used is plain, its challenge carries the error.
		for (const [bound, reason] of [
			[expired, "The token has expired."],
			[forged, "The token is not valid."],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: bound });

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(refusal(await authenticate(presenting("DPoP", bound, [proof])))).toMatchObject({
				reason,
				challenge: INVALID_TOKEN,
			});
		}
	});

	it("leaves an unbound Bearer token exactly as before", async () => {
		const unbound = await token();
		const plain = await authenticate(presenting("Bearer", unbound, []));
		expect(Exit.isSuccess(plain)).toBe(true);

		// A `DPoP` header beside an unbound bearer token is no part of it: the token is let in as it is.
		const device = await createDpopKey();
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: unbound });
		expect(await authenticate(presenting("Bearer", unbound, [proof]))).toEqual(plain);

		// Its refusals name no challenge of their own, so the edge answers them with its Bearer one.
		const expired = await token({}, { expires: Math.floor(Date.now() / 1000) - 60 });
		const refused = refusal(await authenticate(presenting("Bearer", expired, [])));
		expect(refused).toBeInstanceOf(Unauthorized);
		expect(refused).toMatchObject({ reason: "The token has expired." });
		expect(refused).not.toHaveProperty("challenge");
	});
});
