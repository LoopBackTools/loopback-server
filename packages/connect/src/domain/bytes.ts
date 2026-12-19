/**
 * The bytes Connect hashes and signs. Anything signed is a label and then its fields, each a 4-byte
 * big-endian length and then its bytes, so no two lists of fields are ever the same bytes. Text is UTF-8,
 * exactly as it came, and an absent field has length 0. Whoever made it wrote it in NFC, and to compose it
 * again here could change it, as two systems differ on a few rare letters: a true signature wouldn't check
 * then. `vectors/connect-v1.json` holds values every side agrees on.
 */

import { Predicate } from "effect";

const encoder = new TextEncoder();

/** A field: text, bytes, or nothing. */
export type Field = string | Uint8Array | undefined;

const EMPTY = new Uint8Array();

const bytesOf = (value: Field): Uint8Array => {
	if (value === undefined) {
		return EMPTY;
	}

	return Predicate.isString(value) ? encoder.encode(value) : value;
};

/** A label and its fields, as the bytes to hash or sign. */
export const fields = (label: string, ...values: ReadonlyArray<Field>): Uint8Array<ArrayBuffer> => {
	const parts = [label, ...values].map(bytesOf);
	const all = new Uint8Array(parts.reduce((length, part) => length + 4 + part.length, 0));
	const view = new DataView(all.buffer);
	let at = 0;

	for (const part of parts) {
		view.setUint32(at, part.length);
		all.set(part, at + 4);
		at += 4 + part.length;
	}

	return all;
};

/** Bytes as base64url without padding. */
export const base64url = (bytes: Uint8Array): string =>
	bytes.toBase64({ alphabet: "base64url", omitPadding: true });

/**
 * The bytes base64url without padding writes, where it is written the one way there is: padding,
 * another alphabet, or bits left over are refused, so no two texts are ever one key or one signature.
 */
export const fromBase64url = (text: string): Uint8Array<ArrayBuffer> | undefined => {
	try {
		const bytes = Uint8Array.fromBase64(text, { alphabet: "base64url" });

		return base64url(bytes) === text ? bytes : undefined;
	} catch {
		return undefined;
	}
};

/** Bytes as lowercase hex. */
export const hex = (bytes: Uint8Array): string => bytes.toHex();

/** The bytes hex writes. Only for text already known to be hex. */
export const unhex = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.fromHex(text);

/** The SHA-256 of some bytes. */
export const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
	new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/** `length` random bytes, as lowercase hex. */
export const randomHex = (length: number): string =>
	crypto.getRandomValues(new Uint8Array(length)).toHex();
