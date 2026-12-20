import { readBody as read } from "@loopbacktools/server/body";
import { Data, Effect } from "effect";
import { BODY_MAX, BODY_WITHIN } from "./limits.ts";

/** A request's body, read whole by the line's one reader, with why it wasn't as a failure of its own. */

/** A body larger than it may be. */
export class BodyTooLarge extends Data.TaggedError("BodyTooLarge") {}

/** A body that was broken off before its end. */
export class BodyLost extends Data.TaggedError("BodyLost") {}

/** A body that wasn't all there in time. */
export class BodyLate extends Data.TaggedError("BodyLate") {}

/**
 * Reads a request's body, which may have `most` bytes and `BODY_WITHIN` to arrive, and stops as soon as it
 * is past either.
 */
export const readBody = (
	request: Request,
	most = BODY_MAX,
): Effect.Effect<Uint8Array<ArrayBuffer>, BodyTooLarge | BodyLost | BodyLate> =>
	Effect.gen(function* () {
		const body = yield* Effect.promise(async () => read(request, { most, withinMs: BODY_WITHIN }));

		if (!("unread" in body)) {
			return body.bytes;
		}

		switch (body.unread) {
			case "too large":
				return yield* new BodyTooLarge();
			case "too slow":
				return yield* new BodyLate();
			case "broken off":
				return yield* new BodyLost();
		}
	});
