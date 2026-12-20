import { Clock, Data, Effect } from "effect";
import { readBody } from "./body.ts";
import type { BodyLate, BodyLost, BodyTooLarge } from "./body.ts";
import { base64url, fromBase64url, sha256 } from "./bytes.ts";
import { CALL_ALG, PUBLIC_LENGTH, publicKey, verify } from "./keys.ts";
import type { CannotCheck, PublicKey } from "./keys.ts";
import { SIGNED_WITHIN } from "./limits.ts";

/**
 * A Mac's signed request: RFC 9421, with RFC 9530's digest of its body. Only our own apps make one, so
 * it is read in exactly the one form they write, and any other is refused: another order, another label,
 * a part more or a second signature. It says which key signed, and nothing about whose that key is.
 */

/** A signature that is missing, badly formed, or not of this request. */
export class SignatureInvalid extends Data.TaggedError("SignatureInvalid") {}

/** A request signed with a kind of key we don't know: a newer app's than this code. */
export class SignatureUnknown extends Data.TaggedError("SignatureUnknown") {}

/** A request signed too long ago, or too far ahead. `now` is our own time, in milliseconds. */
export class SignatureClock extends Data.TaggedError("SignatureClock")<{ readonly now: number }> {}

/** What a request's signature claims, in the one form there is. Nothing of it is checked yet. */
export interface Claimed {
	/** What kind of key it says signed it. */
	readonly alg: string;
	/** The public key it says signed it, as written and as bytes. */
	readonly keyid: string;
	readonly machine: Uint8Array;
	readonly nonce: string;
	/** When it says it was signed, in milliseconds. */
	readonly created: number;
	/** Whether it covers a digest of the body. */
	readonly hasDigest: boolean;
	readonly parameters: string;
	/** The signature itself, in base64. */
	readonly signature: string;
}

/** A request whose signature is good. Of its body nothing is known yet but what it has to be. */
export interface Proven {
	readonly key: PublicKey;
	/** Its number, to be used once. */
	readonly nonce: string;
	/** When it was signed, in milliseconds. */
	readonly created: number;
	/** The digest its body has to have, as its `Content-Digest` says, or none where it has no body. */
	readonly digest: string | undefined;
}

/** A request whose signature is good, with the body that was signed. */
export interface Signed extends Proven {
	readonly body: Uint8Array<ArrayBuffer>;
}

const INPUT =
	/^connect=(\("@method" "@target-uri"( "content-digest")?\);created=([1-9]\d{0,11});nonce="([\w-]{22})";keyid="([\w-]+)";alg="([\w-]+)";tag="loopback-connect-1")$/;

const SIGNATURE = /^connect=:([A-Za-z0-9+/]+={0,2}):$/;

/** A signature of ours, in base64. */
const OURS = /^[A-Za-z0-9+/]{6170}==$/;

const digestOf = async (body: Uint8Array<ArrayBuffer>) =>
	`sha-256=:${(await sha256(body)).toBase64()}:`;

/**
 * Reads what a request's signature claims. It costs next to nothing, and proves as much. One of a kind we
 * don't know is read too, since keys and signatures of another kind have other lengths.
 */
export const readClaimed = ({ headers }: Request): Effect.Effect<Claimed, SignatureInvalid> => {
	const [, parameters, withDigest, seconds, nonce, keyid, alg] =
		INPUT.exec(headers.get("Signature-Input") ?? "") ?? [];

	const [, signature] = SIGNATURE.exec(headers.get("Signature") ?? "") ?? [];
	const machine = keyid === undefined ? undefined : fromBase64url(keyid);

	return parameters === undefined ||
		seconds === undefined ||
		nonce === undefined ||
		keyid === undefined ||
		alg === undefined ||
		machine === undefined ||
		signature === undefined ||
		fromBase64url(nonce) === undefined ||
		(alg === CALL_ALG && (machine.length !== PUBLIC_LENGTH || !OURS.test(signature)))
		? Effect.fail(new SignatureInvalid())
		: Effect.succeed({
				alg,
				keyid,
				machine,
				nonce,
				created: Number(seconds) * 1000,
				hasDigest: withDigest !== undefined,
				parameters,
				signature,
			});
};

/** Refuses a signature made over a minute from now. */
const signedLately = (created: number) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		Math.abs(now - created) <= SIGNED_WITHIN
			? Effect.void
			: Effect.fail(new SignatureClock({ now })),
	);

/**
 * Checks a request's signature as it was `claimed`, and reads nothing of its body: what was signed is the
 * digest in its header, and whether the body is that one is asked by `readSigned` (RFC 9421, 7.2.5). What
 * costs least is asked first. The signature was checked with the key it names when this succeeds.
 */
export const prove = (
	request: Request,
	{ alg, keyid, nonce, created, hasDigest, parameters, signature }: Claimed,
): Effect.Effect<Proven, SignatureUnknown | SignatureInvalid | SignatureClock | CannotCheck> =>
	Effect.gen(function* () {
		if (alg !== CALL_ALG) {
			return yield* new SignatureUnknown();
		}

		yield* signedLately(created);

		const key = yield* publicKey(keyid).pipe(
			Effect.catchTag("KeyInvalid", () => Effect.fail(new SignatureInvalid())),
		);

		const digest = hasDigest ? request.headers.get("Content-Digest") : undefined;

		if (digest === null) {
			return yield* new SignatureInvalid();
		}

		const base = [
			`"@method": ${request.method}`,
			// As the Mac called it, over TLS: a proxy in front that ended that asks here without.
			`"@target-uri": ${request.url.replace(/^http:/, "https:")}`,
			...(digest === undefined ? [] : [`"content-digest": ${digest}`]),
			`"@signature-params": ${parameters}`,
		].join("\n");

		const good = yield* verify(
			key,
			base64url(Uint8Array.fromBase64(signature)),
			new Uint8Array(new TextEncoder().encode(base)),
		);

		return good ? { key, nonce, created, digest } : yield* new SignatureInvalid();
	});

/**
 * Reads the body of a request whose signature was `proven`, and refuses another than was signed. How long
 * ago it was signed is looked at again once the body is there, which may have taken a while.
 */
export const readSigned = (
	request: Request,
	proven: Proven,
): Effect.Effect<Signed, SignatureInvalid | SignatureClock | BodyTooLarge | BodyLost | BodyLate> =>
	Effect.gen(function* () {
		// Where no digest was signed there is no body either, so the first byte of one is refused.
		const body = yield* proven.digest === undefined
			? readBody(request, 0).pipe(
					Effect.catchTag("BodyTooLarge", () => Effect.fail(new SignatureInvalid())),
				)
			: readBody(request);

		yield* signedLately(proven.created);

		const digest =
			body.length === 0 ? undefined : yield* Effect.promise(async () => digestOf(body));

		return digest === proven.digest ? { ...proven, body } : yield* new SignatureInvalid();
	});
