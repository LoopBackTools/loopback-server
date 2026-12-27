import { Effect, Exit } from "effect";
import type { JWK } from "jose";
import { base64url, CompactSign, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import {
	COMPOSITE_JOSE_ALG,
	generateCompositeKeyPair,
	importCompositePrivateKey,
	signCompactJws,
} from "../../src/composite.ts";
import { jwtGate, NotConfigured, RetryLater } from "../../src/edge/index.ts";
import type { GateAlgorithm, JwtGateOptions } from "../../src/edge/index.ts";
import { Unauthorized } from "../../src/edge/ports.ts";
import { createDpopKey, dpopProof } from "./dpop.ts";
import {
	defectOf,
	INVALID_PROOF,
	INVALID_TOKEN,
	KEYS_OUT_OF_REACH,
	outcomeOf,
	presenting,
	refusal,
	WHOAMI,
} from "./gate.ts";
import { api, deploy } from "./helpers.ts";

/**
 * `jwtGate` for tokens signed with the joined signature of RFC 10073 (`ML-DSA-87-ES384`), in the
 * Workers runtime with the flag it needs. Whatever the gate asks of a token is asked of both kinds
 * here, with the same words, so the new kind can't be let in on less.
 */

const ISSUER = "https://login.test";
const AUDIENCE = "https://edge.test/mcp";
const DAY = 24 * 60 * 60;

const utf8 = (text: string) => new TextEncoder().encode(text);

/** A joined pair: the half to sign with, and the one its login publishes. */
const createLogin = async () => {
	const pair = await generateCompositeKeyPair();

	if (pair === "unsupported") {
		throw new Error("This Worker runs without the flag webcrypto_modern_algorithms.");
	}

	const key = await importCompositePrivateKey(pair.privateKey);

	if (key === null || key === "unsupported") {
		throw new Error("The pair just made couldn't be read back.");
	}

	return { key, jwk: { ...pair.publicJwk, kid: "composite-1" } };
};

const login = await createLogin();
const stranger = await createLogin();
const ed = await generateKeyPair("EdDSA", { extractable: true });
const edStranger = await generateKeyPair("EdDSA", { extractable: true });

/** A key as a login publishes it, under a name. */
type NamedJwk = JWK & { readonly kid: string };

const edJwk: NamedJwk = { ...(await exportJWK(ed.publicKey)), kid: "ed-1", alg: "EdDSA" };

/** A login's key set, served to a gate, and how often it was asked for. */
const serving = (keys: ReadonlyArray<JWK>) => {
	let asked = 0;

	return {
		asked: () => asked,
		fetcher: {
			fetch: async () => {
				asked += 1;

				return Response.json({ keys });
			},
		},
	};
};

const OPTIONS: JwtGateOptions = {
	jwksUrl: `${ISSUER}/.well-known/jwks.json`,
	fetcher: serving([edJwk, login.jwk]).fetcher,
	issuer: ISSUER,
	audience: ["https://app.login.test", AUDIENCE],
	spaceClaim: "workspace",
	as: (claims) => (claims["kind"] === "person" ? "person" : "agent"),
	website: (claims) => claims["client"] === "website",
	algorithms: [COMPOSITE_JOSE_ALG, "EdDSA"],
	maxLifetimeSeconds: 300,
	maxAuthAgeSeconds: DAY,
};

/** The gate once its login has changed over. */
const COMPOSITE_ALONE: JwtGateOptions = { ...OPTIONS, algorithms: [COMPOSITE_JOSE_ALG] };

/** Both kinds of token the gate takes while its login changes over. */
const KINDS = [COMPOSITE_JOSE_ALG, "EdDSA"] as const;

/** A time no clock reaches: JSON reads `1e400` as Infinity, which no builder of tokens writes. */
const ENDLESS = "1e400";

/** Members of a token's header or claims, each in place of the one it has, or left out as `undefined`. */
type Change = Readonly<
	Record<string, string | number | ReadonlyArray<string> | { readonly jkt: string } | undefined>
>;

/** What a token of this login's says, issued now, with `change` made. */
const claimsWith = (change: Change = {}) => {
	const now = Math.floor(Date.now() / 1000);

	return JSON.stringify({
		iss: ISSUER,
		aud: AUDIENCE,
		sub: "person-1",
		workspace: "acme",
		name: "Ada",
		kind: "person",
		iat: now,
		exp: now + 300,
		auth_time: now - 60,
		...change,
	}).replaceAll(`"${ENDLESS}"`, ENDLESS);
};

/** A token of `kind` that says `claims`, under the login's own key of that kind unless its header says otherwise. */
const signed = (
	kind: (typeof KINDS)[number],
	claims: string = claimsWith(),
	header: Change = {},
	key = login.key,
) =>
	kind === COMPOSITE_JOSE_ALG
		? signCompactJws({ kid: "composite-1", typ: "at+jwt", ...header }, utf8(claims), key)
		: new CompactSign(utf8(claims))
				.setProtectedHeader({ alg: "EdDSA", kid: "ed-1", typ: "at+jwt", ...header })
				.sign(ed.privateKey);

const authenticate = (request: Request, options: JwtGateOptions = OPTIONS) =>
	Effect.runPromiseExit(jwtGate(options).authenticate(request));

/** What the gate did with a token sent as a bearer token. */
const admit = (token: string, options?: JwtGateOptions) =>
	authenticate(presenting("Bearer", token, []), options);

const refusedFor = (reason: string) => ({ refused: new Unauthorized({ reason }) });

const INVALID = refusedFor("The token is not valid.");

const seconds = () => Math.floor(Date.now() / 1000);

describe("a JWT gate that takes the joined signature", () => {
	it("admits a person's token as the person's, and an agent's as an agent's", async () => {
		const person = await admit(await signed(COMPOSITE_JOSE_ALG), COMPOSITE_ALONE);

		expect(Exit.isSuccess(person) && person.value.access).toEqual({
			workspace: "acme",
			space: "acme",
			actor: { id: "person-1", name: "Ada" },
			role: "member",
			as: "person",
		});

		const agents = await signed(COMPOSITE_JOSE_ALG, claimsWith({ kind: "agent" }));
		const agent = await admit(agents, COMPOSITE_ALONE);

		expect(Exit.isSuccess(agent) && agent.value.access.as).toBe("agent");
	});

	it("reads the same of both kinds, every claim and whether it's a website's among it", async () => {
		const claims = claimsWith({ client: "website", role: "admin", grant_id: "grant-1" });

		const [composite, classical] = [
			await admit(await signed(COMPOSITE_JOSE_ALG, claims)),
			await admit(await signed("EdDSA", claims)),
		];

		expect(Exit.isSuccess(composite) && composite.value).toMatchObject({
			access: { role: "admin" },
			claims: { grant_id: "grant-1", iss: ISSUER },
			website: true,
		});
		expect(composite).toEqual(classical);

		const other = await admit(await signed(COMPOSITE_JOSE_ALG));

		expect(Exit.isSuccess(other) && other.value.website).toBe(false);
	});

	it("is served through the edge as any other caller is", async () => {
		const edge = deploy({ gate: () => jwtGate(COMPOSITE_ALONE) });
		const token = await signed(COMPOSITE_JOSE_ALG);
		const response = await api("/whoami", { edge, token });

		expect(token.length).toBeGreaterThan(6500);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ space: "acme", credential: "person" });

		const changed = await api("/whoami", { edge, token: `${token.slice(0, -4)}AAAA` });

		expect(changed.status).toBe(401);
	});

	it("refuses one that another key signed, or that was changed since", async () => {
		const forged = await signed(COMPOSITE_JOSE_ALG, claimsWith(), {}, stranger.key);
		const [header = "", , signature = ""] = (await signed(COMPOSITE_JOSE_ALG)).split(".");
		const changed = [header, base64url.encode(claimsWith({ sub: "person-2" })), signature];

		expect(outcomeOf(await admit(forged))).toEqual(INVALID);
		expect(outcomeOf(await admit(changed.join(".")))).toEqual(INVALID);
	});
});

describe("the algorithms a JWT gate takes", () => {
	it("are the ones it took before, unless it's told: the joined signature is refused, its key never looked for", async () => {
		const { algorithms: _, ...untold } = OPTIONS;
		const { fetcher, asked } = serving([edJwk, login.jwk]);

		expect(
			outcomeOf(await admit(await signed(COMPOSITE_JOSE_ALG), { ...untold, fetcher })),
		).toEqual(INVALID);
		expect(asked()).toBe(0);
		expect(outcomeOf(await admit(await signed("EdDSA"), { ...untold, fetcher }))).toEqual({
			admitted: expect.any(Number),
		});
	});

	it("are only the ones it's told: without EdDSA, such a token is refused", async () => {
		const token = await signed("EdDSA");

		expect(outcomeOf(await admit(token, COMPOSITE_ALONE))).toEqual(INVALID);
		expect(outcomeOf(await admit(token))).toEqual({ admitted: expect.any(Number) });
	});

	it("refuse the gate as it's made where there are none, rather than everybody who calls", () => {
		const none: ReadonlyArray<GateAlgorithm> = [];

		expect(() => jwtGate({ ...OPTIONS, algorithms: none })).toThrow(NotConfigured);
	});
});

describe("the key a token is checked with", () => {
	it("decides the kind, not the token's header: one that names the other kind's key is refused", async () => {
		expect(
			outcomeOf(await admit(await signed(COMPOSITE_JOSE_ALG, claimsWith(), { kid: "ed-1" }))),
		).toEqual(INVALID);
		expect(
			outcomeOf(await admit(await signed("EdDSA", claimsWith(), { kid: "composite-1" }))),
		).toEqual(INVALID);
	});

	it("is named by the token, whatever its login calls it", async () => {
		const { fetcher } = serving([{ ...login.jwk, kid: "december" }]);
		const options = { ...COMPOSITE_ALONE, fetcher };

		const under = async (header: Change) =>
			outcomeOf(await admit(await signed(COMPOSITE_JOSE_ALG, claimsWith(), header), options));

		expect(await under({ kid: "december" })).toEqual({ admitted: expect.any(Number) });
		expect(await under({ kid: "composite-1" })).toEqual(INVALID);
	});

	it("isn't guessed for a token that names none, though the set holds one nobody named", async () => {
		const { kid: _, ...unnamed } = login.jwk;
		const { fetcher, asked } = serving([unnamed]);
		const token = await signed(COMPOSITE_JOSE_ALG, claimsWith(), { kid: undefined });

		expect(outcomeOf(await admit(token, { ...OPTIONS, fetcher }))).toEqual(INVALID);
		expect(asked()).toBe(0);
	});

	const key = base64url.decode(login.jwk.pub);

	it.each<readonly [string, ReadonlyArray<JWK>]>([
		["is a byte short", [{ ...login.jwk, pub: base64url.encode(key.slice(0, -1)) }]],
		["is a byte long", [{ ...login.jwk, pub: base64url.encode(Uint8Array.of(...key, 0)) }]],
		[
			"has a point off its curve",
			[{ ...login.jwk, pub: base64url.encode(key.with(key.length - 1, (key.at(-1) ?? 0) ^ 1)) }],
		],
		["is of another `kty`", [{ ...login.jwk, kty: "OKP" }]],
		["has another `alg`", [{ ...login.jwk, alg: "ML-DSA-87" }]],
		["has no `alg`", [{ kty: "AKP", kid: login.jwk.kid, pub: login.jwk.pub }]],
		["comes with its private half", [{ ...login.jwk, priv: "AAAA" }]],
		["is there twice", [login.jwk, login.jwk]],
		["shares its name with another of its kind", [login.jwk, stranger.jwk]],
	])("is no key where it %s", async (_, keys) => {
		const { fetcher } = serving(keys);
		const token = await signed(COMPOSITE_JOSE_ALG);

		expect(outcomeOf(await admit(token, { ...OPTIONS, fetcher }))).toEqual(INVALID);
	});

	it("is fetched once for both kinds", async () => {
		const { fetcher, asked } = serving([edJwk, login.jwk]);
		const gate = jwtGate({ ...OPTIONS, fetcher });

		for (const kind of [...KINDS, ...KINDS]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, so that a second fetch would be seen
			const request = presenting("Bearer", await signed(kind), []);

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(Exit.isSuccess(await Effect.runPromiseExit(gate.authenticate(request)))).toBe(true);
		}

		expect(asked()).toBe(1);
	});

	it.each([
		["can't be reached", () => Promise.reject(new TypeError("Network connection lost."))],
		["answers 503", async () => new Response("down", { status: 503 })],
	])("is nobody's fault while the key set %s: the gate asks for a retry", async (_, fetch) => {
		const died = defectOf(
			await admit(await signed(COMPOSITE_JOSE_ALG), { ...OPTIONS, fetcher: { fetch } }),
		);

		expect(died).toBeInstanceOf(RetryLater);
		expect(died).toMatchObject({ message: KEYS_OUT_OF_REACH });
	});
});

/** Each kind's published key, and another of that kind. */
const PUBLISHED: Readonly<Record<(typeof KINDS)[number], readonly [NamedJwk, JWK]>> = {
	[COMPOSITE_JOSE_ALG]: [login.jwk, stranger.jwk],
	EdDSA: [edJwk, { ...(await exportJWK(edStranger.publicKey)), alg: "EdDSA" }],
};

/** How a key set served by somebody else may mark a key, whatever `JWK` says of each member. */
type Marks = Readonly<Record<string, string | boolean | null | ReadonlyArray<string | number>>>;

/** Marks under which a key still checks signatures. */
const CHECKS: ReadonlyArray<readonly [string, Marks]> = [
	["for signatures, by its `use`", { use: "sig" }],
	["for checking, by its `key_ops`", { key_ops: ["verify"] }],
	["for both, as one that may leave its runtime", { use: "sig", key_ops: ["verify"], ext: true }],
];

/** Marks under which it doesn't. */
const CHECKS_NOTHING: ReadonlyArray<readonly [string, Marks]> = [
	["for encryption, by its `use`", { use: "enc" }],
	["with no `use` there is", { use: null }],
	["for signing alone, by its `key_ops`", { key_ops: ["sign"] }],
	["for nothing, by its `key_ops`", { key_ops: [] }],
	["for checking, named twice", { key_ops: ["verify", "verify"] }],
	["for checking, among what is no operation", { key_ops: ["verify", 1] }],
	["with `key_ops` that are no list", { key_ops: "verify" }],
	["for encryption, though its `key_ops` say checking", { use: "enc", key_ops: ["verify"] }],
	["with an `ext` that is no boolean", { ext: "true" }],
	["for another `alg`", { alg: "ES256" }],
];

// jose picks the key of an EdDSA token, and this gate a joined one's: both by the same rule.
describe.each(KINDS)("the key of the set that a token signed with %s is checked with", (kind) => {
	const [own, another] = PUBLISHED[kind];
	const [other] = PUBLISHED[kind === "EdDSA" ? COMPOSITE_JOSE_ALG : "EdDSA"];

	const under = async (keys: ReadonlyArray<JWK>) =>
		outcomeOf(await admit(await signed(kind), { ...OPTIONS, fetcher: serving(keys).fetcher }));

	it.each(CHECKS)("may be marked as one %s", async (_, marks) => {
		expect(await under([{ ...own, ...marks }])).toEqual({ admitted: expect.any(Number) });
	});

	it.each(CHECKS_NOTHING)("is none marked as one %s", async (_, marks) => {
		expect(await under([{ ...own, ...marks }])).toEqual(INVALID);
	});

	it("is the one that checks signatures, where one that doesn't has its name too", async () => {
		const namesake = { ...another, kid: own.kid, use: "enc" };

		expect(await under([namesake, own])).toEqual({ admitted: expect.any(Number) });
		expect(await under([own, namesake])).toEqual({ admitted: expect.any(Number) });
	});

	it("is the one of its kind, where one of the other kind has its name too", async () => {
		expect(await under([{ ...other, kid: own.kid }, own])).toEqual({
			admitted: expect.any(Number),
		});
	});

	it("is none where two that check signatures have its name", async () => {
		expect(await under([own, { ...another, kid: own.kid }])).toEqual(INVALID);
	});
});

/** What a token says that the gate refuses, and the reason it gives. */
const REFUSED: ReadonlyArray<readonly [string, () => Change, keyof typeof REASONS]> = [
	["is from another issuer", () => ({ iss: "https://elsewhere.test" }), "invalid"],
	["names no issuer", () => ({ iss: undefined }), "invalid"],
	["is for another audience", () => ({ aud: "https://elsewhere.test/mcp" }), "invalid"],
	["names no audience", () => ({ aud: undefined }), "invalid"],
	["has run out", () => ({ iat: seconds() - 300, exp: seconds() }), "expired"],
	["never runs out", () => ({ exp: undefined }), "exp"],
	["runs out at no time", () => ({ exp: ENDLESS }), "exp"],
	["runs out at a word", () => ({ exp: "tomorrow" }), "exp"],
	["isn't good yet", () => ({ nbf: seconds() + 60 }), "invalid"],
	["is good from a word on", () => ({ nbf: "tomorrow" }), "invalid"],
	["doesn't say when it was issued", () => ({ iat: undefined }), "iat"],
	["was issued at no time", () => ({ iat: ENDLESS }), "iat"],
	["lives too long", () => ({ exp: seconds() + 3600 }), "longer"],
	["lives too long, though little is left", () => ({ iat: seconds() - 3600 }), "longer"],
	["is from the future", () => ({ iat: seconds() + 3600, exp: seconds() + 3700 }), "later"],
	["was issued before its sign-in", () => ({ auth_time: seconds() + 60 }), "signedInAfter"],
	["names no person", () => ({ sub: undefined }), "nobody"],
	["names no space", () => ({ workspace: undefined }), "nobody"],
];

const REASONS = {
	invalid: "The token is not valid.",
	expired: "The token has expired.",
	exp: "The token must carry an `exp`, a time it runs out.",
	iat: "The token must carry an `iat`, when it was issued.",
	longer: "The token was issued to live longer than this deployment allows.",
	later: "The token says it was issued later than this deployment allows.",
	signedInAfter: "The token says its person signed in after it was issued.",
	nobody: "The token must name a person in `sub` and a space in `workspace`.",
};

describe.each(KINDS)("what a token says, signed with %s", (kind) => {
	it.each(REFUSED)("is refused where it %s", async (_, change, reason) => {
		const token = await signed(kind, claimsWith(change()));

		expect(outcomeOf(await admit(token))).toEqual(refusedFor(REASONS[reason]));
	});

	it("is taken for any one of the gate's audiences, until it runs out", async () => {
		const exp = seconds() + 120;
		const token = await signed(kind, claimsWith({ aud: ["https://else.test", AUDIENCE], exp }));

		expect(outcomeOf(await admit(token))).toEqual({ admitted: exp * 1000 });
	});

	it("says until when its sign-in is recent, or that it never is", async () => {
		const signedIn = seconds() - 3600;
		const dated = await admit(await signed(kind, claimsWith({ auth_time: signedIn })));
		const undated = await admit(await signed(kind, claimsWith({ auth_time: undefined })));

		expect(Exit.isSuccess(dated) && dated.value.freshUntil).toBe((signedIn + DAY) * 1000);
		expect(Exit.isSuccess(undated) && undated.value.freshUntil).toBe("never");
	});
});

/** A device's key, and a joined token bound to it. */
const bound = async () => {
	const device = await createDpopKey();
	const token = await signed(COMPOSITE_JOSE_ALG, claimsWith({ cnf: { jkt: device.jkt } }));

	return { device, token };
};

describe("a joined token bound to a device's key (DPoP, RFC 9449)", () => {
	it("is admitted with its proof", async () => {
		const { device, token } = await bound();
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: token });

		expect(outcomeOf(await authenticate(presenting("DPoP", token, [proof])))).toEqual({
			admitted: expect.any(Number),
		});
	});

	it("is refused as a bearer token, with its proof beside it or without", async () => {
		const { device, token } = await bound();
		const proof = await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: token });

		const [alone, beside] = [
			refusal(await authenticate(presenting("Bearer", token, []))),
			refusal(await authenticate(presenting("Bearer", token, [proof]))),
		];

		expect(alone).toMatchObject({
			reason: "The token is bound to a key: send it as `Authorization: DPoP`, with a DPoP proof.",
			challenge: INVALID_TOKEN,
		});
		expect(beside).toEqual(alone);
	});

	it("is refused without its proof, with another token's, or with another key's", async () => {
		const { device, token } = await bound();
		const other = await signed(COMPOSITE_JOSE_ALG);

		const proofs = [
			[],
			[await dpopProof(device, { htm: "GET", htu: WHOAMI, accessToken: other })],
			[await dpopProof(await createDpopKey(), { htm: "GET", htu: WHOAMI, accessToken: token })],
		];

		for (const proof of proofs) {
			// oxlint-disable-next-line no-await-in-loop -- one after another, so that the first that's let in is the one named
			expect(refusal(await authenticate(presenting("DPoP", token, proof)))).toMatchObject({
				challenge: INVALID_PROOF,
			});
		}
	});

	it("is refused as DPoP where it's bound to no key, or isn't good, in that scheme's challenge", async () => {
		const unbound = await signed(COMPOSITE_JOSE_ALG);
		const forged = await signed(COMPOSITE_JOSE_ALG, claimsWith(), {}, stranger.key);

		const [free, bad] = [
			refusal(await authenticate(presenting("DPoP", unbound, []))),
			refusal(await authenticate(presenting("DPoP", forged, []))),
		];

		expect(free).toMatchObject({
			reason: "The token carries no key thumbprint, `cnf.jkt`, for a DPoP proof to match.",
			challenge: INVALID_TOKEN,
		});
		expect(bad).toMatchObject({ reason: REASONS.invalid, challenge: INVALID_TOKEN });
	});
});
