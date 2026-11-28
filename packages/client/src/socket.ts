import { Data, Duration, Effect, Predicate, Schedule, Stream } from "effect";
import type { ApiError } from "./errors.ts";

/** A socket that closed, or never opened: it never leaves the client, which reconnects. */
export class SocketClosed extends Data.TaggedError("SocketClosed") {}

/** Reconnects back off from half a second to ten, with jitter. */
const BACKOFF: Schedule.Schedule<unknown, SocketClosed | ApiError> = Schedule.min([
	Schedule.exponential("500 millis"),
	Schedule.spaced("10 seconds"),
]).pipe(Schedule.jittered);

/**
 * A socket's reconnects, a feed's or a room's: the backoff, but never sooner than a refused
 * ticket's `retryAfter`, the wait Loopback asked for, as while its core is on its way.
 */
const RECONNECT = Schedule.modifyDelay(BACKOFF, ({ input, duration }) =>
	Effect.succeed(
		Predicate.isTagged(input, "ApiError") && input.retryAfter !== undefined
			? Duration.max(duration, Duration.millis(input.retryAfter))
			: duration,
	),
);

/**
 * A socket's frames, a feed's or a room's, reconnecting for as long as the stream runs (RECONNECT).
 */
export const reconnecting = <A>(socket: Stream.Stream<A, SocketClosed | ApiError>) =>
	socket.pipe(
		Stream.retry(RECONNECT),
		Stream.catch(() => Stream.empty),
	);
