import { Data, Effect } from "effect";
import { BODY_MAX } from "./limits.ts";

/** A request's body, read whole, and never past the most one may be. */

/** A body larger than `BODY_MAX`. */
export class BodyTooLarge extends Data.TaggedError("BodyTooLarge") {}

/** A body that stopped arriving. */
export class BodyLost extends Data.TaggedError("BodyLost") {}

/**
 * Reads a request's body, stopping as soon as it is too large: what the request says of its own length
 * isn't believed.
 */
export const readBody = (
	request: Request,
): Effect.Effect<Uint8Array<ArrayBuffer>, BodyTooLarge | BodyLost> =>
	Effect.gen(function* () {
		const all = new Uint8Array(BODY_MAX);
		let length = 0;

		if (request.body === null) {
			return all.slice(0, 0);
		}

		// oxlint-disable-next-line typescript/no-unsafe-assignment -- a request's body is bytes, which the platform's types leave as any
		const stream: ReadableStream<Uint8Array> = request.body;
		const reader = stream.getReader();

		for (;;) {
			const next = yield* Effect.tryPromise({
				try: async () => reader.read(),
				catch: () => new BodyLost(),
			});

			if (next.done) {
				return all.slice(0, length);
			}

			if (length + next.value.length > BODY_MAX) {
				// Whoever sends it is told; what is left of it is nobody's to read.
				yield* Effect.ignore(Effect.tryPromise(async () => reader.cancel()));

				return yield* new BodyTooLarge();
			}

			all.set(next.value, length);
			length += next.value.length;
		}
	});
