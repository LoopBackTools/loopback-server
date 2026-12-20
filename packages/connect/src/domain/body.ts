import { Data, Effect } from "effect";
import { BODY_MAX, BODY_WITHIN } from "./limits.ts";

/** A request's body, read whole, and never past the most one may be or the longest one may take. */

/** A body larger than `BODY_MAX`. */
export class BodyTooLarge extends Data.TaggedError("BodyTooLarge") {}

/** A body that was broken off before its end. */
export class BodyLost extends Data.TaggedError("BodyLost") {}

/** A body that wasn't all there in time. */
export class BodyLate extends Data.TaggedError("BodyLate") {}

/**
 * Reads a request's body, stopping as soon as it is too large or has taken too long: what the request says
 * of its own length isn't believed, and bytes that keep coming don't buy it more time.
 */
export const readBody = (
	request: Request,
): Effect.Effect<Uint8Array<ArrayBuffer>, BodyTooLarge | BodyLost | BodyLate> =>
	Effect.gen(function* () {
		const all = new Uint8Array(BODY_MAX);
		let length = 0;

		if (request.body === null) {
			return all.slice(0, 0);
		}

		// oxlint-disable-next-line typescript/no-unsafe-assignment -- a request's body is bytes, which the platform's types leave as any
		const stream: ReadableStream<Uint8Array> = request.body;
		const reader = stream.getReader();
		// Whoever sends it is told; what is left of it is nobody's to read.
		const drop = Effect.ignore(Effect.tryPromise(async () => reader.cancel()));

		const whole = Effect.gen(function* () {
			for (;;) {
				const next = yield* Effect.tryPromise({
					try: async () => reader.read(),
					catch: () => new BodyLost(),
				});

				if (next.done) {
					return all.slice(0, length);
				}

				if (length + next.value.length > BODY_MAX) {
					yield* drop;

					return yield* new BodyTooLarge();
				}

				all.set(next.value, length);
				length += next.value.length;
			}
		});

		return yield* whole.pipe(
			Effect.timeoutOrElse({
				duration: BODY_WITHIN,
				orElse: () => Effect.andThen(drop, Effect.fail(new BodyLate())),
			}),
		);
	});
