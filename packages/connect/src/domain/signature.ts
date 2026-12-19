import { Data, Effect } from "effect";
import { readBody } from "./body.ts";
import type { BodyLost, BodyTooLarge } from "./body.ts";
import { base64url, fromBase64url, sha256 } from "./bytes.ts";
import { publicKey, verify } from "./keys.ts";
import type { PublicKey } from "./keys.ts";
import { SIGNED_WITHIN } from "./limits.ts";

/**
 * A Mac's signed request: RFC 9421, with RFC 9530's digest of its body. Only our own apps make one, so
 * it is read in exactly the one form they write, and any other is refused: another order, another label,
 * a part more or a second signature. It says which key signed, and nothing about whose that key is.
 */

/** A signature that is missing, badly formed, or not of this request. */
export class SignatureInvalid extends Data.TaggedError("SignatureInvalid") {}

/** A request signed too long ago, or too far ahead. `now` is our own time, in milliseconds. */
export class SignatureClock extends Data.TaggedError("SignatureClock")<{ readonly now: number }> {}

/** A request whose signature is good. */
export interface Signed {
	readonly key: PublicKey;
	/** Its number, to be used once. */
	readonly nonce: string;
	/** When it was signed, in milliseconds. */
	readonly created: number;
	readonly body: Uint8Array<ArrayBuffer>;
}

const INPUT =
	/^connect=(\("@method" "@target-uri"( "content-digest")?\);created=([1-9]\d{0,11});nonce="([\w-]{22})";keyid="([\w-]{87})";alg="ecdsa-p256-sha256";tag="loopback-connect-1")$/;

const SIGNATURE = /^connect=:([A-Za-z0-9+/]{86}==):$/;

const digestOf = async (body: Uint8Array<ArrayBuffer>) =>
	`sha-256=:${(await sha256(body)).toBase64()}:`;

/**
 * Reads a request's signature, at `now`. What costs least is asked first, so a request with no signature
 * has none of its body read. The signature was checked with the key it names when this succeeds.
 */
export const readSigned = (
	request: Request,
	now: number,
): Effect.Effect<Signed, SignatureInvalid | SignatureClock | BodyTooLarge | BodyLost> =>
	Effect.gen(function* () {
		const [, parameters, withDigest, seconds, nonce, keyid] =
			INPUT.exec(request.headers.get("Signature-Input") ?? "") ?? [];

		const [, encoded] = SIGNATURE.exec(request.headers.get("Signature") ?? "") ?? [];

		if (
			parameters === undefined ||
			seconds === undefined ||
			nonce === undefined ||
			keyid === undefined ||
			encoded === undefined ||
			fromBase64url(nonce) === undefined
		) {
			return yield* new SignatureInvalid();
		}

		const created = Number(seconds) * 1000;

		if (Math.abs(now - created) > SIGNED_WITHIN) {
			return yield* new SignatureClock({ now });
		}

		const key = yield* publicKey(keyid).pipe(Effect.mapError(() => new SignatureInvalid()));
		const body = yield* readBody(request);
		const digest = request.headers.get("Content-Digest");
		const hasBody = body.length > 0;

		if (hasBody !== (withDigest !== undefined)) {
			return yield* new SignatureInvalid();
		}

		if (hasBody && digest !== (yield* Effect.promise(async () => digestOf(body)))) {
			return yield* new SignatureInvalid();
		}

		const base = [
			`"@method": ${request.method}`,
			`"@target-uri": ${request.url}`,
			...(hasBody ? [`"content-digest": ${digest}`] : []),
			`"@signature-params": ${parameters}`,
		].join("\n");

		const good = yield* verify(
			key,
			base64url(Uint8Array.fromBase64(encoded)),
			new Uint8Array(new TextEncoder().encode(base)),
		);

		return good ? { key, nonce, created, body } : yield* new SignatureInvalid();
	});
