import { Clock, Effect } from "effect";
import { Refusal, refuse, refuseFor } from "../domain/refusals.ts";
import { readSigned } from "../domain/signature.ts";
import type { Signed } from "../domain/signature.ts";
import type { Limit } from "./caller.ts";

/** How long a key that has called too often waits, in seconds. */
const AGAIN_AFTER = 60;

/**
 * A Mac's call, checked as far as it can be without its store: the signature's form, its time, its
 * digest and the signature itself, then how often the key calls. So nobody without a key wakes a store.
 */
export const signedCall = (
	request: Request,
	limit: Limit,
	of: Parameters<Limit>[1],
): Effect.Effect<
	Signed,
	Refusal<"signature.invalid" | "signature.clock" | "request.invalid" | "rate.limited">
> =>
	Effect.gen(function* () {
		const signed = yield* readSigned(request, yield* Clock.currentTimeMillis).pipe(
			Effect.catchTags({
				SignatureInvalid: () => Effect.fail(refuse("signature.invalid")),
				SignatureClock: ({ now }) =>
					Effect.fail(new Refusal<"signature.clock">({ code: "signature.clock", now })),
				BodyTooLarge: () => Effect.fail(refuse("request.invalid", "The body is too large.")),
				BodyLost: () => Effect.fail(refuse("request.invalid", "The body stopped arriving.")),
			}),
		);

		return (yield* limit(signed.key.id, of))
			? signed
			: yield* refuseFor("rate.limited", AGAIN_AFTER);
	});
