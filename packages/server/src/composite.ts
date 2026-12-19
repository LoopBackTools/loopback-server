/**
 * The joined signature of RFC 10073, `id-MLDSA87-ECDSA-P384-SHA512`: ML-DSA-87 and ECDSA P-384 over
 * the same message, good only where both are. A forger has to break both, so a signature holds
 * against a quantum computer by its first half, and against a flaw found in ML-DSA by its second.
 *
 * It uses the runtime's Web Crypto alone, and imports nothing. A Worker does ML-DSA only with the
 * flag `webcrypto_modern_algorithms`, and Node from 24.7. Where the runtime can't, every function that
 * takes or makes a key answers `"unsupported"`. No key comes of it, so nothing can be signed or checked
 * until the caller has dealt with that answer, and "this can't be checked here" is never taken for
 * "this isn't good".
 *
 * A signature may be made for one use alone, by a context: it's good under that context and no other.
 *
 * The halves may be made in two places, such as a security chip and a security key, so that a thief
 * needs both. Each signs `compositePrepared`, and the halves are joined afterwards. The RFC forbids a
 * half in more than one pair, and by itself (section 3.1).
 */

/** The joined signature's `alg` in a JWS and in a JWK. */
export const COMPOSITE_JOSE_ALG = "ML-DSA-87-ES384";

/** What is given of a joined key: a JWK of the kind `AKP`, its `pub` the two halves one after the other. */
export interface CompositePublicJwk {
	readonly kty: "AKP";
	readonly alg: typeof COMPOSITE_JOSE_ALG;
	readonly pub: string;
	readonly kid?: string;
}

/** A pair as it's made: the private half as text to be kept secret, and the public half to give out. */
export interface CompositeKeyPair {
	/** The RFC's 96 bytes as base64url: ML-DSA's seed, then P-384's `ECPrivateKey`. */
	readonly privateKey: string;
	readonly publicJwk: CompositePublicJwk;
}

/** A joined private key, ready to sign. */
export interface CompositePrivateKey {
	readonly mldsa: CryptoKey;
	readonly ecdsa: CryptoKey;
}

/** A joined public key, ready to check. */
export interface CompositePublicKey {
	readonly mldsa: CryptoKey;
	readonly ecdsa: CryptoKey;
}

/**
 * This runtime can't do ML-DSA-87, so it can neither sign nor check: a Worker without the flag
 * `webcrypto_modern_algorithms`, or Node before 24.7. It says nothing about any key or signature, so a
 * caller answers it as a fault of its own deployment, never as a refusal.
 */
export type CompositeUnsupported = "unsupported";

const ML_DSA = "ML-DSA-87";

const P384 = { name: "ECDSA", namedCurve: "P-384" };

const MLDSA_PUBLIC = 2592;

const MLDSA_SIGNATURE = 4627;

const MLDSA_SEED = 32;

/** An uncompressed point: `04`, then its two numbers. */
const POINT = 97;

const UNCOMPRESSED = 4;

/** The bytes of a whole number modulo the order of P-384. */
const SCALAR = 48;

const MAX_CONTEXT = 255;

const encoder = new TextEncoder();

const PREFIX = encoder.encode("CompositeAlgorithmSignatures2025");

/** The RFC's label for this pair of algorithms, which the ML-DSA half signs under as its own context. */
export const COMPOSITE_LABEL: Uint8Array = encoder.encode("COMPSIG-MLDSA87-ECDSA-P384-SHA512");

const NO_CONTEXT = new Uint8Array();

/** `ECPrivateKey` of RFC 5915 for P-384 with no public key, as the RFC writes it: these, the number, then `CURVE`. */
const EC_PRIVATE = Uint8Array.of(0x30, 0x3e, 0x02, 0x01, 0x01, 0x04, 0x30);

const CURVE = Uint8Array.of(0xa0, 0x07, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22);

const PRIVATE = MLDSA_SEED + EC_PRIVATE.length + SCALAR + CURVE.length;

/** What PKCS#8 puts in front of it, the one wrapping that Web Crypto takes it in. */
const PKCS8 = Uint8Array.from(
	["30 57 02 01 00 30 10 06 07 2a 86 48 ce", "3d 02 01 06 05 2b 81 04 00 22 04 40"]
		.join(" ")
		.split(" "),
	(hex) => Number.parseInt(hex, 16),
);

const concat = (...parts: ReadonlyArray<Uint8Array>) => {
	const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let at = 0;

	for (const part of parts) {
		joined.set(part, at);
		at += part.length;
	}

	return joined;
};

const equal = (one: Uint8Array, other: Uint8Array) =>
	one.length === other.length && one.every((byte, at) => byte === other[at]);

const toBase64url = (bytes: Uint8Array) => {
	let text = "";

	for (const byte of bytes) {
		text += String.fromCharCode(byte);
	}

	return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

/** The bytes `text` stands for, or `null` where it isn't the one spelling base64url has for them. */
const fromBase64url = (text: string) => {
	if (!/^[\w-]*$/u.test(text) || text.length % 4 === 1) {
		return null;
	}

	const bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
		char.charCodeAt(0),
	);

	// Bits that stand for nothing at the end must be zero, or one key would have several spellings.
	return toBase64url(bytes) === text ? bytes : null;
};

/** The whole number at `at` in a signature's DER, as 48 bytes, and where the next begins. */
const readNumber = (der: Uint8Array, at: number) => {
	const length = der[at + 1] ?? 0;
	const value = der.subarray(at + 2, at + 2 + length);
	const [first = 0x80, second = 0] = value;

	// DER has one form: never negative, and a zero in front only to say so.
	if (
		der[at] !== 0x02 ||
		value.length !== length ||
		first >= 0x80 ||
		(first === 0 && length > 1 && second < 0x80)
	) {
		return null;
	}

	const digits = first === 0 ? value.subarray(1) : value;

	return digits.length > SCALAR
		? null
		: {
				digits: concat(new Uint8Array(SCALAR - digits.length), digits),
				next: at + 2 + length,
			};
};

/** A P-384 signature's two numbers side by side, as Web Crypto takes them, from the DER that the RFC joins. */
const fromDer = (der: Uint8Array) => {
	if (der[0] !== 0x30 || der[1] !== der.length - 2) {
		return null;
	}

	const r = readNumber(der, 2);
	const s = r === null ? null : readNumber(der, r.next);

	return r === null || s === null || s.next !== der.length ? null : concat(r.digits, s.digits);
};

const writeNumber = (digits: Uint8Array) => {
	const start = digits.findIndex((byte) => byte !== 0);
	const value = digits.subarray(start === -1 ? digits.length - 1 : start);
	const sign = (value[0] ?? 0) >= 0x80 ? Uint8Array.of(0) : new Uint8Array();

	return concat(Uint8Array.of(0x02, sign.length + value.length), sign, value);
};

const toDer = (sides: Uint8Array) => {
	const numbers = concat(
		writeNumber(sides.subarray(0, SCALAR)),
		writeNumber(sides.subarray(SCALAR)),
	);

	return concat(Uint8Array.of(0x30, numbers.length), numbers);
};

/** A key's bytes, from an export that gives only bytes for the format it was asked for. */
const exported = async (format: "raw" | "raw-public" | "raw-seed" | "pkcs8", key: CryptoKey) => {
	const given = await crypto.subtle.exportKey(format, key);

	if (!("byteLength" in given)) {
		throw new TypeError(`Web Crypto gave no bytes for a key as ${format}.`);
	}

	return new Uint8Array(given);
};

const generated = async (algorithm: string | typeof P384) => {
	const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);

	if (!("privateKey" in pair)) {
		throw new TypeError("Web Crypto gave one key where a pair was asked for.");
	}

	return pair;
};

/**
 * What `run` gives, where nothing but the runtime can make it fail, and `"unsupported"` where it does. Every seed of 32 bytes is an
 * ML-DSA-87 key, and so are every 2,592 bytes a public one, so once the length is right a failure
 * is never the key's.
 */
const supported = async <A>(run: () => Promise<A>): Promise<A | CompositeUnsupported> => {
	try {
		return await run();
	} catch {
		return "unsupported";
	}
};

/** A P-384 key, or `null` where it isn't one: its point is off the curve, or its number is out of range. */
const p384Key = async (format: "raw" | "pkcs8", bytes: Uint8Array, usage: "sign" | "verify") => {
	try {
		return await crypto.subtle.importKey(format, bytes, P384, false, [usage]);
	} catch {
		return null;
	}
};

/**
 * What both halves sign: the RFC's prefix and label, the context, and the message's SHA-512. A half
 * made elsewhere signs exactly these bytes, ML-DSA-87 with `COMPOSITE_LABEL` as its context, and
 * ECDSA P-384 with SHA-384. A context of more than 255 bytes is a fault in the caller, a `RangeError`.
 */
export const compositePrepared = async (
	message: Uint8Array,
	context: Uint8Array = NO_CONTEXT,
): Promise<Uint8Array> => {
	if (context.length > MAX_CONTEXT) {
		throw new RangeError(`A context is at most ${MAX_CONTEXT} bytes, not ${context.length}.`);
	}

	const digest = await crypto.subtle.digest("SHA-512", message);

	return concat(
		PREFIX,
		COMPOSITE_LABEL,
		Uint8Array.of(context.length),
		context,
		new Uint8Array(digest),
	);
};

/** The public key of two halves made apart: ML-DSA-87's 2,592 bytes, and P-384's uncompressed point. `null` for any other size or form. */
export const joinCompositePublicKey = (
	mldsa: Uint8Array,
	ecdsa: Uint8Array,
): CompositePublicJwk | null =>
	mldsa.length === MLDSA_PUBLIC && ecdsa.length === POINT && ecdsa[0] === UNCOMPRESSED
		? { kty: "AKP", alg: COMPOSITE_JOSE_ALG, pub: toBase64url(concat(mldsa, ecdsa)) }
		: null;

/**
 * The signature of two halves made apart: ML-DSA-87's 4,627 bytes, and P-384's DER. `null` for any
 * other size or form. It isn't checked here: check it with `compositeVerify` before it's used.
 */
export const joinCompositeSignature = (mldsa: Uint8Array, ecdsa: Uint8Array): Uint8Array | null =>
	mldsa.length === MLDSA_SIGNATURE && fromDer(ecdsa) !== null ? concat(mldsa, ecdsa) : null;

/** Whether `value` is the public half of a joined key, by its shape. One that carries a private half isn't. */
export const isCompositePublicJwk = (value: unknown): value is CompositePublicJwk =>
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the boundary: what a key set served is checked here, with no schema library, as the module imports nothing
	typeof value === "object" &&
	value !== null &&
	!("priv" in value) &&
	"kty" in value &&
	value.kty === "AKP" &&
	"alg" in value &&
	value.alg === COMPOSITE_JOSE_ALG &&
	"pub" in value &&
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- as above
	typeof value.pub === "string" &&
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- as above
	(!("kid" in value) || typeof value.kid === "string");

/** A key's RFC 7638 thumbprint: the SHA-256 of its `alg`, `kty` and `pub`, as base64url. */
export const compositeThumbprint = async ({ alg, kty, pub }: CompositePublicJwk): Promise<string> =>
	toBase64url(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify({ alg, kty, pub }))),
		),
	);

/** A new pair, its public half named by its thumbprint. */
export const generateCompositeKeyPair = async (): Promise<
	CompositeKeyPair | CompositeUnsupported
> => {
	const mldsa = await supported(async () => {
		const pair = await generated(ML_DSA);

		return {
			seed: await exported("raw-seed", pair.privateKey),
			publicKey: await exported("raw-public", pair.publicKey),
		};
	});

	if (mldsa === "unsupported") {
		return mldsa;
	}

	const pair = await generated(P384);
	const point = await exported("raw", pair.publicKey);
	const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
	const scalar = "d" in jwk ? fromBase64url(jwk.d ?? "") : null;
	const joined = joinCompositePublicKey(mldsa.publicKey, point);

	if (scalar === null || scalar.length !== SCALAR || joined === null) {
		throw new TypeError("Web Crypto made a key of another size.");
	}

	return {
		privateKey: toBase64url(concat(mldsa.seed, EC_PRIVATE, scalar, CURVE)),
		publicJwk: { ...joined, kid: await compositeThumbprint(joined) },
	};
};

/** The private key that `serialized` holds (`CompositeKeyPair`), which the runtime won't give back. `null` where it holds none. */
export const importCompositePrivateKey = async (
	serialized: string,
): Promise<CompositePrivateKey | CompositeUnsupported | null> => {
	const bytes = fromBase64url(serialized);

	if (bytes === null || bytes.length !== PRIVATE) {
		return null;
	}

	const ec = bytes.subarray(MLDSA_SEED);

	if (
		!equal(ec.subarray(0, EC_PRIVATE.length), EC_PRIVATE) ||
		!equal(ec.subarray(-CURVE.length), CURVE)
	) {
		return null;
	}

	const mldsa = await supported(() =>
		crypto.subtle.importKey("raw-seed", bytes.subarray(0, MLDSA_SEED), ML_DSA, false, ["sign"]),
	);

	if (mldsa === "unsupported") {
		return mldsa;
	}

	const ecdsa = await p384Key("pkcs8", concat(PKCS8, ec), "sign");

	return ecdsa === null ? null : { mldsa, ecdsa };
};

/** The public key that `jwk` holds, or `null` where it holds none. */
export const importCompositePublicKey = async ({
	pub,
}: CompositePublicJwk): Promise<CompositePublicKey | CompositeUnsupported | null> => {
	const bytes = fromBase64url(pub);

	if (
		bytes === null ||
		bytes.length !== MLDSA_PUBLIC + POINT ||
		bytes[MLDSA_PUBLIC] !== UNCOMPRESSED
	) {
		return null;
	}

	const mldsa = await supported(() =>
		crypto.subtle.importKey("raw-public", bytes.subarray(0, MLDSA_PUBLIC), ML_DSA, false, [
			"verify",
		]),
	);

	if (mldsa === "unsupported") {
		return mldsa;
	}

	const ecdsa = await p384Key("raw", bytes.subarray(MLDSA_PUBLIC), "verify");

	return ecdsa === null ? null : { mldsa, ecdsa };
};

/** The joined signature of `message`, good under `context` alone, or under none where none is given. */
export const compositeSign = async (
	key: CompositePrivateKey,
	message: Uint8Array,
	context?: Uint8Array,
): Promise<Uint8Array> => {
	const prepared = await compositePrepared(message, context);

	const [mldsa, ecdsa] = await Promise.all([
		crypto.subtle.sign({ name: ML_DSA, context: COMPOSITE_LABEL }, key.mldsa, prepared),
		crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, key.ecdsa, prepared),
	]);

	return concat(new Uint8Array(mldsa), toDer(new Uint8Array(ecdsa)));
};

/**
 * Whether `signature` is `key`'s over `message` under `context`: both halves good, in the RFC's one
 * form. Nothing in a signature or a message makes it throw, and it never says why one isn't good.
 */
export const compositeVerify = async (
	key: CompositePublicKey,
	signature: Uint8Array,
	message: Uint8Array,
	context?: Uint8Array,
): Promise<boolean> => {
	const prepared = await compositePrepared(message, context);
	const ecdsa = fromDer(signature.subarray(MLDSA_SIGNATURE));

	if (ecdsa === null) {
		return false;
	}

	const halves = await Promise.all([
		crypto.subtle.verify(
			{ name: ML_DSA, context: COMPOSITE_LABEL },
			key.mldsa,
			signature.subarray(0, MLDSA_SIGNATURE),
			prepared,
		),
		crypto.subtle.verify({ name: "ECDSA", hash: "SHA-384" }, key.ecdsa, ecdsa, prepared),
	]);

	return halves.every(Boolean);
};

/** A JWS's protected header, as JSON holds it. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type -- published: a header may hold any member, and whoever reads one checks it
export type CompositeHeader = Readonly<Record<string, unknown>>;

/** `payload` signed as a compact JWS. Its `alg` is always this one, whatever `header` says. */
export const signCompactJws = async (
	header: CompositeHeader,
	payload: Uint8Array,
	key: CompositePrivateKey,
): Promise<string> => {
	const protectedHeader = encoder.encode(JSON.stringify({ ...header, alg: COMPOSITE_JOSE_ALG }));
	const input = `${toBase64url(protectedHeader)}.${toBase64url(payload)}`;

	return `${input}.${toBase64url(await compositeSign(key, encoder.encode(input)))}`;
};

/** The JSON object that `bytes` hold, or `null` where they hold anything else. */
const objectOf = (bytes: Uint8Array): CompositeHeader | null => {
	try {
		const value: unknown = JSON.parse(
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
		);

		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- a header is any JSON object, and this is where its text becomes one
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? { ...value }
			: null;
	} catch {
		return null;
	}
};

/**
 * What a compact JWS holds, where `key` signed it with this `alg`, or `null`. One that names `crit`
 * is refused, as none of its extensions are known here. Its claims are the caller's to check.
 */
export const verifyCompactJws = async (
	jws: string,
	key: CompositePublicKey,
): Promise<{ readonly header: CompositeHeader; readonly payload: Uint8Array } | null> => {
	const parts = jws.split(".");
	const [first = "", second = "", third = ""] = parts;
	const protectedHeader = fromBase64url(first);
	const payload = fromBase64url(second);
	const signature = fromBase64url(third);

	if (parts.length !== 3 || protectedHeader === null || payload === null || signature === null) {
		return null;
	}

	const header = objectOf(protectedHeader);

	if (header === null || header["alg"] !== COMPOSITE_JOSE_ALG || "crit" in header) {
		return null;
	}

	return (await compositeVerify(key, signature, encoder.encode(`${first}.${second}`)))
		? { header, payload }
		: null;
};
