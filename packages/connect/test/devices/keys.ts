/**
 * Keys and bytes for the test devices, written from the contract alone. Nothing here, or in any test
 * device, imports the package's own code but its generated types, so what a device signs is checked by
 * code that was written apart from it.
 */

import { Predicate } from "effect";

export type Field = string | Uint8Array | undefined;

const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text.normalize("NFC")));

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
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");

export const fromB64u = (text: string) =>
	Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (one) => one.charCodeAt(0));

export const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
	new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

export const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));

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
	// SAFETY: an ECDSA key is always a pair, which the platform's types can't tell.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as Pair;

	// SAFETY: a key exported raw is bytes.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	const raw = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
	const bytes = new Uint8Array(raw);
	const x = b64u(bytes.slice(1, 33));
	const y = b64u(bytes.slice(33));

	return {
		public: b64u(bytes),
		bytes,
		id: b64u(await sha256(utf8(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`))),
		sign: async (message) =>
			b64u(
				new Uint8Array(
					await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, message),
				),
			),
	};
};
