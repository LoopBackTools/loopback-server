import { Clock, Effect } from "effect";
import { Refusal, refuse, refuseFor } from "../domain/refusals.ts";
import { readSigned } from "../domain/signature.ts";
import type { Signed } from "../domain/signature.ts";
import type { Counted, Limit } from "./caller.ts";

/** How long a caller waits, in seconds, when the deployment couldn't ask what it needed to. */
export const AGAIN_SOON = 2;

/** How long whoever has called too often waits, in seconds. */
const AGAIN_AFTER = { key: 60, store: 10, "sign-in": 60 } as const satisfies Record<
	Counted["per"],
	number
>;

/** Counts one call, and refuses it where that is one too many. */
export const counted = (
	limit: Limit,
	call: Counted,
): Effect.Effect<void, Refusal<"rate.limited" | "retry_later">> =>
	limit(call).pipe(
		Effect.catchTag("CannotSay", () => Effect.fail(refuseFor("retry_later", AGAIN_SOON))),
		Effect.flatMap((allowed) =>
			allowed ? Effect.void : Effect.fail(refuseFor("rate.limited", AGAIN_AFTER[call.per])),
		),
	);

/**
 * A Mac's call, checked as far as it can be without its store: the signature's form, its time, its
 * digest and the signature itself, then how often the key calls. So nobody without a key wakes a store.
 */
export const signedCall = (
	request: Request,
	limit: Limit,
	of: "live" | "calls",
): Effect.Effect<
	Signed,
	Refusal<
		"signature.invalid" | "signature.clock" | "request.invalid" | "rate.limited" | "retry_later"
	>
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

		yield* counted(limit, { per: "key", id: signed.key.id, of });

		return signed;
	});
