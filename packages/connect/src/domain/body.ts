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
 * `taken`, with room for `length` bytes at least. It doubles each time it is full, so a body in many small
 * pieces is copied only a few times over, and one that hardly sends anything holds hardly any memory.
 */
const roomFor = (taken: Uint8Array<ArrayBuffer>, length: number): Uint8Array<ArrayBuffer> =>
	length <= taken.length
		? taken
		: new Uint8Array(taken.buffer.transfer(Math.min(BODY_MAX, Math.max(length, taken.length * 2))));

/**
 * Reads a request's body, stopping as soon as it is too large or has taken too long: what the request says
 * of its own length isn't believed, and bytes that keep coming don't buy it more time. `most` is how many
 * bytes it may have.
 */
export const readBody = (
	request: Request,
	most = BODY_MAX,
): Effect.Effect<Uint8Array<ArrayBuffer>, BodyTooLarge | BodyLost | BodyLate> =>
	Effect.gen(function* () {
		let all = new Uint8Array(0);
		let length = 0;

		if (request.body === null) {
			return all;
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

				if (length + next.value.length > most) {
					yield* drop;

					return yield* new BodyTooLarge();
				}

				all = roomFor(all, length + next.value.length);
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
