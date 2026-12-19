/**
 * Keys and bytes for the test devices, written from the contract alone. Nothing here, or in any test
 * device, imports the package's own code but its generated types, so what a device signs is checked by
 * code that was written apart from it.
 */

import { Predicate } from "effect";

export type Field = string | Uint8Array | undefined;

const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text));

/** A label and its fields, each a 4-byte big-endian length and its bytes. */
export const fields = (...values: ReadonlyArray<Field>): Uint8Array<ArrayBuffer> => {
	const out: Array<number> = [];

	for (const value of values) {
		const bytes = Predicate.isString(value) ? utf8(value) : (value ?? []);
		const { length } = bytes;
		const size = [length >>> 24, length >>> 16, length >>> 8, length].map((byte) => byte & 255);
		out.push(...size, ...bytes);
	}

	return Uint8Array.from(out);
};

export const b64u = (bytes: Uint8Array) =>
	bytes.toBase64({ alphabet: "base64url", omitPadding: true });

export const fromB64u = (text: string) => Uint8Array.fromBase64(text, { alphabet: "base64url" });

export const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
	new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

export const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));

/** The one kind of key a device has, and how many bytes a public key and a signature of it are. */
export const ALG = "ML-DSA-87";
export const PUBLIC_LENGTH = 2592;
export const SIGNATURE_LENGTH = 4627;

/** A key's id: its RFC 7638 thumbprint, over the members RFC 9964 gives, in this order and no other. */
export const idOfBytes = async (key: Uint8Array): Promise<string> =>
	b64u(await sha256(utf8(`{"alg":"${ALG}","kty":"AKP","pub":"${b64u(key)}"}`)));

/** A key pair of a device's. Its private half never leaves this object. */
export interface Key {
	readonly public: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly id: string;
	readonly sign: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>;
}

/** A pair as the platform makes one, by its own words: Node's types and the Workers' name it differently. */
interface Pair {
	readonly publicKey: Parameters<typeof crypto.subtle.exportKey>[1];
	readonly privateKey: Parameters<typeof crypto.subtle.sign>[1];
}

export const newKey = async (): Promise<Key> => {
	const made: unknown = await crypto.subtle.generateKey({ name: ALG }, true, ["sign", "verify"]);

	// SAFETY: a key to sign with is always a pair, which the platform's types can't tell.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	const pair = made as Pair;

	// SAFETY: a key exported raw is bytes.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	const raw = (await crypto.subtle.exportKey("raw-public", pair.publicKey)) as ArrayBuffer;
	const bytes = new Uint8Array(raw);

	return {
		public: b64u(bytes),
		bytes,
		id: await idOfBytes(bytes),
		sign: async (message) =>
			b64u(new Uint8Array(await crypto.subtle.sign({ name: ALG }, pair.privateKey, message))),
	};
};
