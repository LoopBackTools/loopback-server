import { afterEach, describe, expect, it, vi } from "vitest";
import {
	COMPOSITE_JOSE_ALG,
	COMPOSITE_LABEL,
	compositePrepared,
	compositeSign,
	compositeThumbprint,
	compositeVerify,
	generateCompositeKeyPair,
	importCompositePrivateKey,
	importCompositePublicKey,
	isCompositePublicJwk,
	joinCompositePublicKey,
	joinCompositeSignature,
	signCompactJws,
	verifyCompactJws,
} from "../../src/composite.ts";
import type {
	CompositePrivateKey,
	CompositePublicJwk,
	CompositeUnsupported,
} from "../../src/composite.ts";
import signatures from "./fixtures/der-forms.json" with { type: "json" };
import rfc from "./fixtures/rfc10073.json" with { type: "json" };
import places from "./fixtures/two-places.json" with { type: "json" };

/**
 * `@loopbacktools/server/composite`, in the Workers runtime and on Node: the same file runs in both,
 * so what one takes the other does too.
 */

const utf8 = (text: string) => new TextEncoder().encode(text);

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

const base64url = (from: Uint8Array) =>
	btoa(Array.from(from, (byte) => String.fromCharCode(byte)).join(""))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");

const concat = (...parts: ReadonlyArray<Uint8Array>) =>
	Uint8Array.from(parts.flatMap((part) => [...part]));

/** `from` with one bit of the byte at `at` turned round, counted from the end where `at` is negative. */
const flipped = (from: Uint8Array, at: number) => from.with(at, (from.at(at) ?? 0) ^ 1);

const NONE = new Uint8Array();

const MLDSA_PUBLIC = 2592;

const MLDSA_SIGNATURE = 4627;

const jwk = (pub: Uint8Array): CompositePublicJwk => ({
	kty: "AKP",
	alg: COMPOSITE_JOSE_ALG,
	pub: base64url(pub),
});

const defined = <A>(value: A | CompositeUnsupported | null): A => {
	if (value === null || value === "unsupported") {
		throw new Error(`Expected a value, not ${value === null ? "null" : "unsupported"}.`);
	}

	return value;
};

/** What a verifier says of a signature by the key `pub`, where a key it refuses is no more than a refusal. */
const good = async (
	pub: Uint8Array,
	signature: Uint8Array,
	message: Uint8Array,
	context?: Uint8Array,
) => {
	const key = await importCompositePublicKey(jwk(pub));

	return key !== null && (await compositeVerify(defined(key), signature, message, context));
};

const RFC = {
	pub: bytes(rfc.publicKey),
	message: bytes(rfc.message),
	context: bytes(rfc.context),
	signature: bytes(rfc.signature),
	withContext: bytes(rfc.signatureWithContext),
};

/** A signature, and what it's checked against. */
interface Signed {
	readonly pub: Uint8Array;
	readonly signature: Uint8Array;
	readonly message: Uint8Array;
	readonly context: Uint8Array;
}

const OURS = {
	mldsaPublic: bytes(places.mldsa.publicKey),
	ecdsaPublic: bytes(places.ecdsa.publicKey),
	pub: concat(bytes(places.mldsa.publicKey), bytes(places.ecdsa.publicKey)),
	message: bytes(places.message),
	context: bytes(places.context),
	mldsa: bytes(places.mldsa.signature),
	ecdsa: bytes(places.ecdsa.signature),
	signature: concat(bytes(places.mldsa.signature), bytes(places.ecdsa.signature)),
};

const ours = (change: Partial<Signed>) => {
	const { pub, signature, message, context } = { ...OURS, ...change };

	return good(pub, signature, message, context);
};

/** The two whole numbers in a P-384 signature, as their DER holds them. */
const numbers = (der: Uint8Array) => {
	const r = der.slice(4, 4 + (der[3] ?? 0));

	return { r, s: der.slice(4 + r.length + 2) };
};

const integer = (value: Uint8Array) => concat(Uint8Array.of(2, value.length), value);

const sequence = (body: Uint8Array) => concat(Uint8Array.of(0x30, body.length), body);

/** A P-384 number's 48 bytes, with no sign byte and no byte missing in front. */
const fixed = (value: Uint8Array) => {
	const whole = value[0] === 0 ? value.slice(1) : value;

	return concat(new Uint8Array(48 - whole.length), whole);
};

const P384_ORDER = BigInt(`0x${"f".repeat(48)}c7634d81f4372ddf581a0db248b0a77aecec196accc52973`);

/** `n - s`, the other number that makes the same signature good. */
const turned = (s: Uint8Array) => {
	const value = BigInt(`0x${Array.from(s, (byte) => byte.toString(16).padStart(2, "0")).join("")}`);

	const hex = (P384_ORDER - value).toString(16).padStart(96, "0");
	const whole = Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
	const start = whole.findIndex((byte) => byte !== 0);
	const short = whole.slice(start);

	return (short[0] ?? 0) > 127 ? concat(Uint8Array.of(0), short) : short;
};

const privateKey = async (): Promise<CompositePrivateKey> =>
	defined(await importCompositePrivateKey(base64url(bytes(rfc.privateKey))));

const publicKey = async () => defined(await importCompositePublicKey(jwk(RFC.pub)));

describe("RFC 10073's own vector", () => {
	it("is good, without a context and with its own", async () => {
		expect(await good(RFC.pub, RFC.signature, RFC.message)).toBe(true);
		expect(await good(RFC.pub, RFC.signature, RFC.message, NONE)).toBe(true);
		expect(await good(RFC.pub, RFC.withContext, RFC.message, RFC.context)).toBe(true);
	});

	it("isn't good for another message, or under another context", async () => {
		expect(await good(RFC.pub, RFC.signature, OURS.message)).toBe(false);
		expect(await good(RFC.pub, RFC.withContext, RFC.message)).toBe(false);
		expect(await good(RFC.pub, RFC.signature, RFC.message, RFC.context)).toBe(false);
	});

	it("has a private key that signs for its public key", async () => {
		const key = await privateKey();

		expect(await good(RFC.pub, await compositeSign(key, OURS.message), OURS.message)).toBe(true);

		const signature = await compositeSign(key, OURS.message, RFC.context);

		expect(await good(RFC.pub, signature, OURS.message, RFC.context)).toBe(true);
		expect(await good(RFC.pub, signature, OURS.message)).toBe(false);
	});
});

describe("a signature whose halves were made in two places", () => {
	it("is over one file that both halves sign, the first under the label", async () => {
		expect(await compositePrepared(OURS.message, OURS.context)).toEqual(bytes(places.prepared));
		expect(new TextDecoder().decode(COMPOSITE_LABEL)).toBe("COMPSIG-MLDSA87-ECDSA-P384-SHA512");
	});

	it("is good once joined, by the joined key", async () => {
		const pair = defined(joinCompositePublicKey(OURS.mldsaPublic, OURS.ecdsaPublic));
		const signature = defined(joinCompositeSignature(OURS.mldsa, OURS.ecdsa));
		const key = defined(await importCompositePublicKey(pair));

		expect(pair).toEqual(jwk(OURS.pub));
		expect(await compositeVerify(key, signature, OURS.message, OURS.context)).toBe(true);
	});

	it.each<[string, Partial<Signed>]>([
		["over another message", { message: flipped(OURS.message, 20) }],
		["under another context", { context: utf8("example/two-places/2") }],
		["with its first half changed", { signature: flipped(OURS.signature, 9) }],
		["with its second half changed", { signature: flipped(OURS.signature, -3) }],
		[
			"with its first half by another key",
			{ pub: concat(RFC.pub.slice(0, MLDSA_PUBLIC), OURS.ecdsaPublic) },
		],
		[
			"with its second half by another key",
			{ pub: concat(OURS.mldsaPublic, RFC.pub.slice(MLDSA_PUBLIC)) },
		],
		["with its first half alone", { signature: OURS.mldsa }],
		["with its second half alone", { signature: OURS.ecdsa }],
		["with a byte after it", { signature: concat(OURS.signature, Uint8Array.of(0)) }],
		["by a key with a byte after it", { pub: concat(OURS.pub, Uint8Array.of(0)) }],
	])("isn't good %s", async (_, change) => {
		expect(await ours({})).toBe(true);
		expect(await ours(change)).toBe(false);
	});

	it("joins no half of the wrong size or form", () => {
		expect(joinCompositePublicKey(OURS.mldsaPublic.slice(1), OURS.ecdsaPublic)).toBeNull();
		expect(joinCompositePublicKey(OURS.mldsaPublic, OURS.ecdsaPublic.slice(1))).toBeNull();
		expect(joinCompositePublicKey(OURS.mldsaPublic, OURS.ecdsaPublic.with(0, 2))).toBeNull();
		expect(joinCompositeSignature(OURS.mldsa.slice(1), OURS.ecdsa)).toBeNull();
		expect(joinCompositeSignature(OURS.mldsa, concat(OURS.ecdsa, Uint8Array.of(0)))).toBeNull();
		expect(joinCompositeSignature(OURS.ecdsa, OURS.mldsa)).toBeNull();
	});
});

describe("the second half's DER", () => {
	const { r, s } = numbers(OURS.ecdsa);
	const under = (half: Uint8Array) => ours({ signature: concat(OURS.mldsa, half) });

	const signed = (value: Uint8Array) =>
		concat(Uint8Array.of(0x80 | (value[0] ?? 0)), value.slice(1));

	it("is taken in its one shortest form", async () => {
		expect(sequence(concat(integer(r), integer(s)))).toEqual(OURS.ecdsa);
		expect(await under(sequence(concat(integer(r), integer(s))))).toBe(true);
	});

	it("is refused with a zero in front of a number that needs none", async () => {
		// Of a signature's two, one is below half the order, so it has no sign to keep off.
		const low = [s, turned(s)].find((value) => value[0] !== 0) ?? NONE;

		expect(await under(sequence(concat(integer(r), integer(low))))).toBe(true);

		expect(await under(sequence(concat(integer(r), integer(concat(Uint8Array.of(0), low)))))).toBe(
			false,
		);
	});

	it("is taken with the other number every ECDSA signature has", async () => {
		expect(await under(sequence(concat(integer(r), integer(turned(s)))))).toBe(true);
	});

	it.each<[string, Uint8Array]>([
		[
			"a length in two bytes",
			concat(Uint8Array.of(0x30, 0x81, OURS.ecdsa.length - 2), OURS.ecdsa.slice(2)),
		],
		[
			"a number with one zero too many, and 49 bytes",
			sequence(concat(integer(concat(Uint8Array.of(0), r)), integer(s))),
		],
		["a negative number", sequence(concat(integer(signed(fixed(r))), integer(s)))],
		["an empty number", sequence(concat(integer(NONE), integer(s)))],
		[
			"a number of more than 48 bytes",
			sequence(concat(integer(new Uint8Array(49).fill(1)), integer(s))),
		],
		["one number", sequence(integer(r))],
		["three numbers", sequence(concat(integer(r), integer(s), integer(Uint8Array.of(1))))],
		[
			"a byte inside, after the numbers",
			sequence(concat(integer(r), integer(s), Uint8Array.of(0))),
		],
		["a length past its end", OURS.ecdsa.with(1, OURS.ecdsa.length)],
		["another kind of value", OURS.ecdsa.with(2, 3)],
		["the two numbers alone", concat(fixed(r), fixed(s))],
		["nothing", NONE],
		["zeros", sequence(concat(integer(Uint8Array.of(0)), integer(Uint8Array.of(0))))],
	])("is refused as %s, without a throw", async (_, half) => {
		expect(await under(half)).toBe(false);
	});

	describe("as a signature is made", () => {
		const sign = crypto.subtle.sign.bind(crypto.subtle);

		afterEach(() => {
			vi.restoreAllMocks();
		});

		// Web Crypto draws a new k for each signature, so a key never signs a message alike twice, and one
		// whose DER is a byte short comes about once in 500. So each form is a real signature of
		// `OURS.message` by the RFC's key, found once (fixtures/der-forms.json), which the signer is handed
		// in place of a new one, for `compositeSign` to write.
		it.each<[keyof typeof signatures.forms, number]>([
			["r a byte short", 101],
			["r with a zero in front, then a byte of 0x80 or more", 102],
			["s a byte short", 101],
			["s with a zero in front, then a byte of 0x80 or more", 102],
			["both a byte short", 100],
			["both with a sign byte, the longest", 104],
		])("is written for %s in %i bytes, and read back", async (form, length) => {
			const found = signatures.forms[form];

			vi.spyOn(crypto.subtle, "sign").mockImplementation(async (algorithm, key, data) =>
				key.algorithm.name === "ECDSA"
					? concat(bytes(found.r), bytes(found.s)).buffer
					: sign(algorithm, key, data),
			);

			const signature = await compositeSign(await privateKey(), OURS.message);

			expect(signature.length - MLDSA_SIGNATURE).toBe(length);
			expect(await compositeVerify(await publicKey(), signature, OURS.message)).toBe(true);
		});
	});
});

describe("a signature's size", () => {
	it.each([0, 1, MLDSA_SIGNATURE, 4634, 4732, 9000])(
		"is refused at %i bytes, without a throw",
		async (size) => {
			expect(await ours({ signature: new Uint8Array(size).fill(255) })).toBe(false);
		},
	);
});

describe("a context", () => {
	it("is at most 255 bytes, and a longer one is a fault in the caller", async () => {
		const key = await privateKey();
		const longest = new Uint8Array(255).fill(1);
		const signature = await compositeSign(key, OURS.message, longest);

		expect(await good(RFC.pub, signature, OURS.message, longest)).toBe(true);
		await expect(compositeSign(key, OURS.message, new Uint8Array(256))).rejects.toThrow(RangeError);
		await expect(
			compositeVerify(await publicKey(), signature, OURS.message, new Uint8Array(256)),
		).rejects.toThrow(RangeError);
	});
});

describe("a public key", () => {
	it.each<[string, Uint8Array]>([
		["short of a byte", RFC.pub.slice(0, -1)],
		["with a byte more", concat(RFC.pub, Uint8Array.of(0))],
		["whose point is written another way", RFC.pub.with(MLDSA_PUBLIC, 2)],
		["whose point isn't on the curve", flipped(RFC.pub, -1)],
		["of nothing", NONE],
	])("is refused %s", async (_, pub) => {
		expect(await importCompositePublicKey(jwk(pub))).toBeNull();
	});

	it("is refused in anything but base64url's one spelling", async () => {
		const { pub } = jwk(RFC.pub);

		for (const spelled of [
			`${pub}=`,
			`${pub}\n`,
			` ${pub}`,
			rfc.publicKey,
			pub.replace(/.$/u, "!"),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one spelling after another
			expect(await importCompositePublicKey({ ...jwk(RFC.pub), pub: spelled })).toBeNull();
		}

		// Its last character holds bits that stand for nothing, and they must be zero.
		expect(RFC.pub.length % 3).toBe(1);

		const last = pub.at(-1) ?? "";
		const next = String.fromCharCode(last.charCodeAt(0) + 1);

		expect(
			await importCompositePublicKey({ ...jwk(RFC.pub), pub: `${pub.slice(0, -1)}${next}` }),
		).toBeNull();
	});

	it("is a JWK of its own kind, and never one that holds a private half", () => {
		expect(isCompositePublicJwk(jwk(RFC.pub))).toBe(true);
		expect(isCompositePublicJwk({ ...jwk(RFC.pub), kid: "a", use: "sig" })).toBe(true);

		for (const value of [
			null,
			undefined,
			"AKP",
			[],
			{ ...jwk(RFC.pub), priv: "a" },
			{ ...jwk(RFC.pub), kty: "OKP" },
			{ ...jwk(RFC.pub), alg: "ML-DSA-87" },
			{ ...jwk(RFC.pub), alg: "EdDSA" },
			{ ...jwk(RFC.pub), pub: 1 },
			{ ...jwk(RFC.pub), kid: 1 },
			{ kty: "AKP", alg: COMPOSITE_JOSE_ALG },
		]) {
			expect(isCompositePublicJwk(value)).toBe(false);
		}
	});

	it("has the thumbprint of its alg, kty and pub, in that order, whatever else it holds", async () => {
		const { pub } = jwk(RFC.pub);

		const digest = await crypto.subtle.digest(
			"SHA-256",
			utf8(`{"alg":"ML-DSA-87-ES384","kty":"AKP","pub":"${pub}"}`),
		);

		const expected = base64url(new Uint8Array(digest));

		expect(await compositeThumbprint(jwk(RFC.pub))).toBe(expected);
		expect(await compositeThumbprint({ pub, kid: "a", alg: COMPOSITE_JOSE_ALG, kty: "AKP" })).toBe(
			expected,
		);
	});
});

describe("a pair made here", () => {
	it("signs and checks, and its private half is the RFC's 96 bytes", async () => {
		const made = defined(await generateCompositeKeyPair());
		const other = defined(await generateCompositeKeyPair());
		const signer = defined(await importCompositePrivateKey(made.privateKey));
		const signature = await compositeSign(signer, OURS.message);
		const key = defined(await importCompositePublicKey(made.publicJwk));
		const another = defined(await importCompositePublicKey(other.publicJwk));

		expect(await compositeVerify(key, signature, OURS.message)).toBe(true);
		expect(await compositeVerify(another, signature, OURS.message)).toBe(false);
		expect(made.privateKey).toMatch(/^[\w-]{128}$/u);
		expect(made.publicJwk.kid).toBe(await compositeThumbprint(made.publicJwk));
		expect(isCompositePublicJwk(made.publicJwk)).toBe(true);
	});

	it("is kept by the runtime, which gives neither half back", async () => {
		const { mldsa, ecdsa } = await privateKey();

		expect([mldsa.extractable, ecdsa.extractable]).toEqual([false, false]);
	});

	it.each<[string, Uint8Array]>([
		["short of a byte", bytes(rfc.privateKey).slice(1)],
		["with a byte more", concat(bytes(rfc.privateKey), Uint8Array.of(0))],
		["whose second half is wrapped another way", flipped(bytes(rfc.privateKey), 33)],
		// Node's own import would take this one, and the Workers runtime's wouldn't.
		["whose second half is of another version", flipped(bytes(rfc.privateKey), 36)],
		["whose second half is for another curve", flipped(bytes(rfc.privateKey), -1)],
		["whose second half is zero", bytes(rfc.privateKey).fill(0, 39, 87)],
	])("is refused %s", async (_, key) => {
		expect(await importCompositePrivateKey(base64url(key))).toBeNull();
	});
});

describe("a compact JWS", () => {
	const payload = utf8('{"sub":"ada"}');
	const part = (value: string) => base64url(utf8(value));

	/** A token of these two parts, truly signed, whatever the header says. */
	const signedAs = async (header: string, body = base64url(payload)) => {
		const input = `${header}.${body}`;

		return `${input}.${base64url(await compositeSign(await privateKey(), utf8(input)))}`;
	};

	it("says its alg, and gives back the header and the payload", async () => {
		const jws = await signCompactJws({ typ: "JWT", kid: "a" }, payload, await privateKey());
		const read = defined(await verifyCompactJws(jws, await publicKey()));

		expect(read.header).toEqual({ typ: "JWT", kid: "a", alg: COMPOSITE_JOSE_ALG });
		expect(read.payload).toEqual(payload);
	});

	it("can't be made to say another alg", async () => {
		const jws = await signCompactJws({ alg: "none" }, payload, await privateKey());

		expect(defined(await verifyCompactJws(jws, await publicKey())).header).toEqual({
			alg: COMPOSITE_JOSE_ALG,
		});
	});

	it("is read by its signature: a true one over the same two parts passes", async () => {
		const jws = await signedAs(part(`{"alg":"${COMPOSITE_JOSE_ALG}"}`));

		expect(await verifyCompactJws(jws, await publicKey())).not.toBeNull();
	});

	it.each([
		["another alg", '{"alg":"EdDSA"}'],
		["one half's alg", '{"alg":"ML-DSA-87"}'],
		["no alg", "{}"],
		["crit", `{"alg":"${COMPOSITE_JOSE_ALG}","crit":["b64"],"b64":false}`],
		["a list for a header", `["${COMPOSITE_JOSE_ALG}"]`],
		["nothing for a header", "null"],
		["a header that isn't JSON", "{"],
	])("is refused with %s, though it's truly signed", async (_, header) => {
		expect(await verifyCompactJws(await signedAs(part(header)), await publicKey())).toBeNull();
	});

	it("is refused once changed, or in another number of parts", async () => {
		const key = await publicKey();
		const jws = await signCompactJws({}, payload, await privateKey());
		const [header, , signature] = jws.split(".");

		expect(await verifyCompactJws(jws, key)).not.toBeNull();

		for (const changed of [
			`${header}.${part('{"sub":"bob"}')}.${signature}`,
			`${part(`{"alg":"${COMPOSITE_JOSE_ALG}","kid":"b"}`)}.${base64url(payload)}.${signature}`,
			`${jws}.`,
			`${jws}.${signature}`,
			`${jws}=`,
			`${header}.${base64url(payload)}`,
			`${header}.${base64url(payload)}.`,
			"",
			"..",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await verifyCompactJws(changed, key)).toBeNull();
		}
	});
});
