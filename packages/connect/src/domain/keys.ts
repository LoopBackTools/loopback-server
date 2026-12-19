import { Data, Effect } from "effect";
import { base64url, fromBase64url, sha256 } from "./bytes.ts";

/**
 * Connect's keys: P-256, the one kind a Secure Enclave makes, written as their 65-byte X9.63 form in
 * base64url. A signature is ECDSA with SHA-256, its raw 64 bytes.
 */

const CURVE = { name: "ECDSA", namedCurve: "P-256" } as const;
const ALGORITHM = { name: "ECDSA", hash: "SHA-256" } as const;

const PUBLIC_LENGTH = 65;
const SIGNATURE_LENGTH = 64;

/** The first byte of an X9.63 point written in full. */
const UNCOMPRESSED = 4;

/** Text that isn't a P-256 public key in its one form. */
export class KeyInvalid extends Data.TaggedError("KeyInvalid") {}

/** A public key that was read, and so is a point on the curve. */
export interface PublicKey {
	/** As it is written. One key has one text. */
	readonly text: string;
	/** Its RFC 7638 thumbprint. */
	readonly id: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly crypto: CryptoKey;
}

/** The RFC 7638 thumbprint: the SHA-256 of the key's required members, in their one order. */
const thumbprint = async (bytes: Uint8Array): Promise<string> => {
	const x = base64url(bytes.subarray(1, 33));
	const y = base64url(bytes.subarray(33));
	const members = `{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`;

	return base64url(await sha256(new Uint8Array(new TextEncoder().encode(members))));
};

/** Reads a public key. A point that isn't on the curve is refused by the import. */
export const publicKey = (text: string): Effect.Effect<PublicKey, KeyInvalid> =>
	Effect.gen(function* () {
		const bytes = fromBase64url(text);

		if (bytes === undefined || bytes.length !== PUBLIC_LENGTH || bytes[0] !== UNCOMPRESSED) {
			return yield* new KeyInvalid();
		}

		const key = yield* Effect.tryPromise({
			try: async () => crypto.subtle.importKey("raw", bytes, CURVE, false, ["verify"]),
			catch: () => new KeyInvalid(),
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
