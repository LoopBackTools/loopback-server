import { Effect } from "effect";
import { PASS_HEADER } from "../contract/index.ts";
import { readPass } from "../domain/pass.ts";
import type { PassKeys } from "../domain/pass.ts";
import { Refusal, refuse, refuseFor } from "../domain/refusals.ts";
import { prove, readClaimed, readSigned } from "../domain/signature.ts";
import type { SignatureClock, Signed } from "../domain/signature.ts";
import { FLAG_UNSET } from "../domain/keys.ts";
import type { Counted, Limit, OfKey } from "./caller.ts";

/** How long a caller waits, in seconds, when the deployment couldn't ask what it needed to. */
export const AGAIN_SOON = 2;

/** How long whoever has called too often waits, in seconds. */
const AGAIN_AFTER = 60;

/** Counts one call, and refuses it where that is one too many. */
export const counted = (
	limit: Limit,
	call: Counted,
): Effect.Effect<void, Refusal<"rate.limited" | "retry_later">> =>
	limit(call).pipe(
		Effect.catchTag("CannotSay", () => Effect.fail(refuseFor("retry_later", AGAIN_SOON))),
		Effect.flatMap((allowed) =>
			allowed ? Effect.void : Effect.fail(refuseFor("rate.limited", AGAIN_AFTER)),
		),
	);

/** A Mac's call that may go to its store. */
export interface Passed extends Signed {
	/** Whether its pass was made with the key that no longer makes new ones. */
	readonly hasOlderPass: boolean;
}

/** What a Mac's call is checked with. */
interface Checks {
	readonly passKeys: PassKeys;
	readonly limit: Limit;
}

/** What a call is refused with that wasn't signed as it came, or not now. Both are looked at twice. */
const notSigned = {
	SignatureInvalid: () => Effect.fail(refuse("signature.invalid")),
	SignatureClock: ({ now }: SignatureClock) =>
		Effect.fail(new Refusal<"signature.clock">({ code: "signature.clock", now })),
};

/**
 * A Mac's call to the store at `store`, checked as far as it can be without that store: its pass, then the
 * signature and its time, then how often the key calls, and its body last. Anybody can sign with new keys
 * without end, and only the pass tells those from a Mac's: so it is first, and nobody without one wakes a
 * store, or has us check a signature. A body is held in memory until all of it has come, so none is read
 * for a call that wasn't counted.
 */
export const signedCall = (
	request: Request,
	{ passKeys, limit }: Checks,
	store: string,
	of: OfKey,
): Effect.Effect<
	Passed,
	Refusal<
		| "pass.invalid"
		| "signature.invalid"
		| "signature.clock"
		| "keys.unknown"
		| "server.not_configured"
		| "request.invalid"
		| "request.timeout"
		| "rate.limited"
		| "retry_later"
	>
> =>
	Effect.gen(function* () {
		const pass = request.headers.get(PASS_HEADER);

		if (pass === null) {
			return yield* refuse("pass.invalid");
		}

		// Which key the pass has to be for is only what the call says. The signature proves it, below.
		const claimed = yield* readClaimed(request).pipe(
			Effect.mapError(() => refuse("signature.invalid")),
		);

		const shown = yield* readPass(passKeys, { store, machine: claimed.machine }, pass);

		if (shown === "nothing") {
			return yield* refuse("pass.invalid");
		}

		const proven = yield* prove(request, claimed).pipe(
			Effect.catchTags({
				...notSigned,
				SignatureUnknown: () => Effect.fail(refuse("keys.unknown")),
				CannotCheck: () => Effect.fail(refuse("server.not_configured", FLAG_UNSET)),
			}),
		);

		yield* counted(limit, { per: "key", id: proven.key.id, of });

		const signed = yield* readSigned(request, proven).pipe(
			Effect.catchTags({
				...notSigned,
				BodyTooLarge: () => Effect.fail(refuse("request.invalid", "The body is too large.")),
				BodyLost: () => Effect.fail(refuse("request.invalid", "The body was broken off.")),
				BodyLate: () => Effect.fail(refuse("request.timeout")),
			}),
		);

		return { ...signed, hasOlderPass: shown === "older" };
	});
