import { SOCKET_ENDED_CODE } from "@loopbacktools/contract";
import { Clock, Data, Deferred, Duration, Effect, Predicate, Schedule, Stream } from "effect";
import type { Scope } from "effect";
import type { ApiError } from "./errors.ts";

/** A socket that closed, or never opened: it never leaves the client, which reconnects. */
export class SocketClosed extends Data.TaggedError("SocketClosed") {}

/** The close code a browser reports for a connection lost, and this client for a socket's error. */
export const ABNORMAL_CLOSURE = 1006;

/** Reconnects back off from half a second to ten, with jitter. */
const BACKOFF: Schedule.Schedule<unknown, SocketClosed | ApiError> = Schedule.min([
	Schedule.exponential("500 millis"),
	Schedule.spaced("10 seconds"),
]).pipe(Schedule.jittered);

/** Whether a failure is a credential refused as stale (401), where a fresh one may do. */
const isStale = (failure: SocketClosed | ApiError) =>
	Predicate.isTagged(failure, "ApiError") && failure.status === 401;

/**
 * Whether a socket's failure may pass, and so is worth a reconnect: a socket that closed, a
 * request that never reached Loopback or its token's service (status 0), a credential refused as
 * stale (401), since each reconnect asks for a fresh one, a timeout (408), a request to slow down
 * (429), or a fault of the server's (5xx). Any other refusal, as a 403 for a person no longer in
 * the workspace, would be answered the same however long the client waited, and reconnecting to
 * hear it again only spends the address's rate limit.
 */
const passes = (failure: SocketClosed | ApiError) =>
	!Predicate.isTagged(failure, "ApiError") ||
	failure.status < 400 ||
	failure.status >= 500 ||
	isStale(failure) ||
	failure.status === 408 ||
	failure.status === 429;

/**
 * How many credentials in a row may be refused as stale before the last refusal is taken to be for
 * good: a sign-in that is over, or a token taken back, has no fresh one to give, and would
 * otherwise be asked for one every ten seconds without end. By the backoff that is a quarter of a
 * minute, time enough for a clock a little out, or for keys that changed a moment ago.
 */
const STALE_AT_MOST = 6;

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
 * A socket's frames, a feed's or a room's, reconnecting for as long as the stream runs and each
 * failure passes (`passes`), a credential refused as stale only so many times in a row
 * (`STALE_AT_MOST`). It fails with the first refusal that doesn't, at once: a closed socket always
 * passes, so it never fails with one.
 */
export const reconnecting = <A>(socket: Stream.Stream<A, SocketClosed | ApiError>) =>
	Stream.suspend(() => {
		let stale = 0;

		const again = Schedule.while(RECONNECT, ({ input }) => {
			stale = isStale(input) ? stale + 1 : 0;

			return passes(input) && stale < STALE_AT_MOST;
		});

		return socket.pipe(
			Stream.retry(again),
			Stream.catchTag("SocketClosed", () => Stream.empty),
		);
	});

/** A socket that is open, or opening. */
export interface OpenSocket {
	readonly socket: WebSocket;
	/**
	 * When it ends, as its ticket's answer said, in ms by this client's clock and never later than
	 * the server ends it; none for one the server gave no end.
	 */
	readonly endsAt: number | undefined;
	/** The code it closes with, once it does. */
	readonly closed: Effect.Effect<number>;
	/** Answers once it has gone silent: it no longer answers its keep-alive pings, or never opened. */
	readonly silent: Effect.Effect<void>;
}

/** Opens a socket, with a ticket of its own, that gives `receive` each frame it is sent. */
export type Opens = (
	receive: (data: string, socket: WebSocket) => void,
) => Effect.Effect<OpenSocket, ApiError | SocketClosed, Scope.Scope>;

/** Who hears a socket, and the one that follows it before it ends (`followed`). */
export interface Follower {
	/** Hears a frame of the socket in use, `socket`. */
	readonly receive: (data: string, socket: WebSocket) => void;
	/** Whether a frame is the one the server begins a socket with, which says how everything stands. */
	readonly begins: (data: string) => boolean;
	/**
	 * When the next socket is taken into use: `begun`, as soon as the server has begun it, and the
	 * one before is closed; or `ended`, only once the server has ended the one before, for a follower
	 * that hears each change once and starts nothing afresh. The next is then heard from where the
	 * one before stopped, and the frame it began with, which says what is known already, isn't.
	 */
	readonly takes: "begun" | "ended";
}

/**
 * How long before a socket ends the next one is opened: long enough to have a credential renewed, a
 * ticket issued and the socket begun on a slow line. One with less than twice that left is followed
 * halfway.
 */
const AHEAD_MS = 30_000;

/** The least by which the next socket must outlast the one in use: its end is said in whole seconds. */
const LATER_MS = 1000;

/**
 * How long after its end a socket that hasn't said it closed is taken for lost: longer than the
 * server takes to close one that has ended, which is five seconds at most, and a browser to say so.
 * A connection that died on the way says nothing of its end, and the server sends it nothing more.
 */
const LOST_AFTER_MS = 10_000;

/**
 * How long another socket has to begin in place of one that has gone silent, before whoever follows
 * it is told of the drop: it has shown what it last heard as live for a minute by then.
 */
const REPLACED_WITHIN_MS = 10_000;

/** One socket of those that follow each other. */
interface Held {
	socket?: WebSocket;
	endsAt?: number | undefined;
	/** When the server began it. */
	begunAt?: number;
	/** Done once the server has begun it, or it never will. */
	readonly settled: Deferred.Deferred<void>;
	/** Whether it has gone silent, so any other socket is better, however soon that one ends. */
	silent?: boolean;
	/** What it was sent since the next one was opened, for the one in use; and for the next, all. */
	frames: Array<string>;
}

/** A socket about to be opened. */
const toHold = (): Held => ({ settled: Deferred.makeUnsafe(), frames: [] });

/** What `frames` holds that `heard` doesn't, both in the order they were sent. */
const unheard = (frames: ReadonlyArray<string>, heard: ReadonlyArray<string>) => {
	let from = 0;

	return frames.filter((data) => {
		const at = heard.indexOf(data, from);

		if (at === -1) {
			return true;
		}

		from = at + 1;

		return false;
	});
};

/**
 * A socket, and before it ends (`OpenSocket.endsAt`), as the credential it was opened with runs
 * out, the next, so nothing is missed while they change. It answers the code the one in use closed
 * with while no other had begun, or fails as the first one's ticket was refused. A next one that
 * can't be opened, or that would end no later, as with a credential that isn't renewed, changes
 * nothing: the one in use is heard until it closes. One that hasn't said it closed some time after
 * its end (`LOST_AFTER_MS`) is taken for lost, as one that closed with 1006, and is closed. So is one
 * that has gone silent (`OpenSocket.silent`), once another has begun in its place, so whoever follows
 * it hears of no drop; or, where none does in time (`REPLACED_WITHIN_MS`), without one.
 */
export const followed = Effect.fnUntraced(function* (open: Opens, follower: Follower) {
	const scope = yield* Effect.scope;
	const clock = yield* Clock.Clock;
	const over = yield* Deferred.make<number, ApiError | SocketClosed>();
	let used = toHold();
	let next: Held | undefined;

	/** Takes `held` into use, hearing `frames` of what it was sent before. */
	const take = (held: Held, socket: WebSocket, frames: ReadonlyArray<string>) => {
		used = held;
		next = undefined;

		for (const data of frames) {
			follower.receive(data, socket);
		}
	};

	const receive = (held: Held, data: string, socket: WebSocket) => {
		if (held === used) {
			if (next !== undefined) {
				held.frames.push(data);
			}

			follower.receive(data, socket);

			return;
		}

		if (held !== next) {
			return;
		}

		held.frames.push(data);

		if (held.begunAt !== undefined || !follower.begins(data)) {
			return;
		}

		held.begunAt = clock.currentTimeMillisUnsafe();
		Deferred.doneUnsafe(held.settled, Effect.void);

		if (follower.takes === "begun") {
			const before = used;
			take(held, socket, held.frames);
			before.socket?.close();
		}
	};

	const closed = (held: Held, code: number) => {
		if (held === next) {
			next = undefined;
		}

		if (held !== used) {
			return;
		}

		if (next?.socket === undefined || next.begunAt === undefined) {
			Deferred.doneUnsafe(over, Effect.succeed(code));

			return;
		}

		// The server sent both the same from when it began the next until it ended the one before. One
		// closed for anything else, or ended before the next had begun, may have been sent less, so what
		// the next began with is heard, and all starts afresh from it.
		const carriesOn =
			code === SOCKET_ENDED_CODE && held.endsAt !== undefined && next.begunAt <= held.endsAt;

		take(
			next,
			next.socket,
			carriesOn
				? unheard(
						next.frames.filter((data) => !follower.begins(data)),
						held.frames,
					)
				: next.frames,
		);
	};

	/** The code a socket that ends at `endsAt` is taken to have closed with, once it is taken for lost. */
	const lost = Effect.fnUntraced(function* (endsAt: number) {
		yield* Effect.sleep(endsAt + LOST_AFTER_MS - (yield* Clock.currentTimeMillis));

		return ABNORMAL_CLOSURE;
	});

	/**
	 * The code `held`, which has gone silent, is taken to have closed with, once another has begun in
	 * its place or none did in time.
	 */
	const replaced = Effect.fnUntraced(function* (held: Held) {
		held.silent = true;
		yield* followOn(held);

		if (next !== undefined) {
			yield* Deferred.await(next.settled).pipe(Effect.timeoutOption(REPLACED_WITHIN_MS));
		}

		return ABNORMAL_CLOSURE;
	});

	/** Opens `held`, has the next one follow it, and answers once it has closed. */
	const hold = (held: Held): Effect.Effect<void, ApiError | SocketClosed> =>
		Effect.scoped(
			Effect.gen(function* () {
				const {
					socket,
					endsAt,
					closed: closing,
					silent,
				} = yield* open((data, from) => {
					receive(held, data, from);
				});

				held.socket = socket;
				held.endsAt = endsAt;

				if (endsAt !== undefined) {
					if (
						held === next &&
						used.silent !== true &&
						used.endsAt !== undefined &&
						endsAt < used.endsAt + LATER_MS
					) {
						next = undefined;

						return;
					}

					const left = endsAt - (yield* Clock.currentTimeMillis);

					yield* Effect.sleep(left - Math.min(AHEAD_MS, left / 2)).pipe(
						Effect.andThen(followOn(held)),
						Effect.forkScoped,
					);
				}

				const ended = endsAt === undefined ? closing : Effect.race(closing, lost(endsAt));

				closed(held, yield* Effect.race(ended, Effect.andThen(silent, replaced(held))));
			}),
		);

	/** Opens the socket that follows `held`, while `held` is the one in use. */
	const followOn = (held: Held) =>
		Effect.suspend(() => {
			if (held !== used || next !== undefined) {
				return Effect.void;
			}

			const following = toHold();
			next = following;
			held.frames = [];

			return hold(following).pipe(
				Effect.catch(() =>
					Effect.sync(() => {
						if (next === following) {
							next = undefined;
						}
					}),
				),
				Effect.ensuring(Deferred.succeed(following.settled, undefined)),
				Effect.forkIn(scope),
			);
		});

	// At once, so its ticket is asked for as whoever follows it starts, and not a turn later.
	yield* hold(used).pipe(
		Effect.catch((error) => Effect.sync(() => Deferred.doneUnsafe(over, Effect.fail(error)))),
		Effect.forkScoped({ startImmediately: true }),
	);

	return yield* Deferred.await(over);
});
