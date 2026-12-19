import { Data, Effect } from "effect";
import type { Alg } from "../contract/index.ts";
import { base64url, fromBase64url, sha256 } from "./bytes.ts";

/**
 * Connect's keys: ML-DSA-87 (FIPS 204), which a Secure Enclave makes, written as their 2,592 bytes in
 * base64url. A signature is the pure kind with an empty context, its 4,627 bytes. What says which of
 * Connect's signatures it is, as a context would, is the label its bytes begin with.
 */

/** The one kind there is, as RFC 9964 names it. */
export const ALG = "ML-DSA-87" satisfies Alg;

/** The same kind, as a signed call names it: the name IANA has for it there. */
export const CALL_ALG = "ml-dsa-87";

const ALGORITHM = { name: ALG } as const;

/** A public key's bytes. */
export const PUBLIC_LENGTH = 2592;

const SIGNATURE_LENGTH = 4627;

/** Text that isn't a public key of this kind in its one form. */
export class KeyInvalid extends Data.TaggedError("KeyInvalid") {}

/**
 * The runtime can't check this kind of key. Workers do it only with a flag, so it is the deployment's
 * mistake. It is never said of a key or a signature, or every Mac would look like a false one.
 */
export class CannotCheck extends Data.TaggedError("CannotCheck") {}

/** What a deployment that can't check is told, and what its log says. */
export const FLAG_UNSET =
	"The compatibility flag `webcrypto_modern_algorithms` must be on, as no signature of ours can be checked without it.";

/** A public key that was read. */
export interface PublicKey {
	/** As it is written. One key has one text. */
	readonly text: string;
	/** Its RFC 7638 thumbprint. */
	readonly id: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	/** As the runtime holds it. */
	readonly crypto: Parameters<typeof crypto.subtle.verify>[1];
}

/** The RFC 7638 thumbprint: the SHA-256 of the members RFC 9964 requires, in their one order. */
const thumbprint = async (bytes: Uint8Array): Promise<string> => {
	const members = `{"alg":"${ALG}","kty":"AKP","pub":"${base64url(bytes)}"}`;

	return base64url(await sha256(new Uint8Array(new TextEncoder().encode(members))));
};

/** Reads a public key. Its length is the one thing to check: any bytes of that length are a key. */
export const publicKey = (text: string): Effect.Effect<PublicKey, KeyInvalid | CannotCheck> =>
	Effect.gen(function* () {
		const bytes = fromBase64url(text);

		if (bytes === undefined || bytes.length !== PUBLIC_LENGTH) {
			return yield* new KeyInvalid();
		}

		const key = yield* Effect.tryPromise({
			try: async () => crypto.subtle.importKey("raw-public", bytes, ALGORITHM, false, ["verify"]),
			catch: () => new CannotCheck(),
		});

		return { text, id: yield* Effect.promise(async () => thumbprint(bytes)), bytes, crypto: key };
	});

/** Whether `signature` is this key's over exactly `message`. Text that is no signature isn't. */
export const verify = (
	key: PublicKey,
	signature: string,
	message: Uint8Array<ArrayBuffer>,
): Effect.Effect<boolean> => {
	const bytes = fromBase64url(signature);

	return bytes === undefined || bytes.length !== SIGNATURE_LENGTH
		? Effect.succeed(false)
		: Effect.promise(async () => crypto.subtle.verify(ALGORITHM, key.crypto, bytes, message));
};
