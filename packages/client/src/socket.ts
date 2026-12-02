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
 * Whether a socket's failure may pass, and so is worth a reconnect: a socket that closed, a
 * request that never reached Loopback or its token's service (status 0), a credential refused as
 * stale (401), since each reconnect asks for a fresh one, a timeout (408), a request to slow down
 * (429), or a fault of the server's (5xx). Any other refusal, as a 403 for a person no longer in
 * the workspace, would be answered the same however long the client waited, and reconnecting to
 * hear it again only spends the address's rate limit.
 */
export const passes = (failure: SocketClosed | ApiError) =>
	!Predicate.isTagged(failure, "ApiError") ||
	failure.status < 400 ||
	failure.status >= 500 ||
	failure.status === 401 ||
	failure.status === 408 ||
	failure.status === 429;

/**
 * A socket's reconnects, a feed's or a room's: the backoff, but never sooner than a refused
 * ticket's `retryAfter`, the wait Loopback asked for, as while its core is on its way, and only
 * for a failure that passes. A refusal that doesn't ends them.
 */
const RECONNECT = Schedule.modifyDelay(BACKOFF, ({ input, duration }) =>
	Effect.succeed(
		Predicate.isTagged(input, "ApiError") && input.retryAfter !== undefined
			? Duration.max(duration, Duration.millis(input.retryAfter))
			: duration,
	),
).pipe(Schedule.while(({ input }) => passes(input)));

/**
 * A socket's frames, a feed's or a room's, reconnecting for as long as the stream runs and each
 * failure passes (RECONNECT). It fails with the first refusal that doesn't, at once: a closed
 * socket always passes, so it never fails with one.
 */
export const reconnecting = <A>(socket: Stream.Stream<A, SocketClosed | ApiError>) =>
	socket.pipe(
		Stream.retry(RECONNECT),
		Stream.catchTag("SocketClosed", () => Stream.empty),
	);
