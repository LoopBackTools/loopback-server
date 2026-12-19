import { Effect } from "effect";
import { base64url, fields, fromBase64url } from "./bytes.ts";

/**
 * A Mac's pass: an HMAC-SHA-256 over the store it calls and its own machine key, by a key only the
 * deployment has. The edge asks for it before anything else, so a call with a key that was never registered
 * reaches no store. It is worked out afresh each time, and the same Mac in the same store always has the
 * same one. It isn't a secret: it does nothing without the machine key it names.
 */

const ALGORITHM = { name: "HMAC", hash: "SHA-256" } as const;

/** The bytes of a key passes are made with. */
export const PASS_KEY_LENGTH = 32;

type Bytes = Uint8Array<ArrayBuffer>;

/**
 * The keys a deployment takes passes by. The first makes new ones. Another is there only while the key is
 * being changed.
 */
export type PassKeys = readonly [making: Bytes, other?: Bytes];

/** The Mac a pass is for: its machine key, in the store at this address. */
export interface PassFor {
	readonly store: string;
	readonly machine: Uint8Array;
}

/** What a pass shows: that it is the Mac's, by the key that makes new ones or by the other, or that it isn't. */
export type Shown = "newest" | "older" | "nothing";

const bytesOf = ({ store, machine }: PassFor): Bytes =>
	fields("loopback-connect/pass/1", store, machine);

const keyFor = async (key: Bytes, use: "sign" | "verify") =>
	crypto.subtle.importKey("raw", key, ALGORITHM, false, [use]);

/** A Mac's pass, by the key that makes new ones. */
export const passOf = ([making]: PassKeys, mac: PassFor): Effect.Effect<string> =>
	Effect.promise(async () =>
		base64url(
			new Uint8Array(
				await crypto.subtle.sign(ALGORITHM, await keyFor(making, "sign"), bytesOf(mac)),
			),
		),
	);

/** What `pass` shows of a Mac. The platform compares it, as comparing text would tell how much was right. */
export const readPass = (
	[making, other]: PassKeys,
	mac: PassFor,
	pass: string,
): Effect.Effect<Shown> => {
	const shown = fromBase64url(pass);

	if (shown === undefined) {
		return Effect.succeed("nothing");
	}

	const isBy = async (key: Bytes) =>
		crypto.subtle.verify(ALGORITHM, await keyFor(key, "verify"), shown, bytesOf(mac));

	return Effect.promise(async () => {
		if (await isBy(making)) {
			return "newest";
		}

		return other !== undefined && (await isBy(other)) ? "older" : "nothing";
	});
};
