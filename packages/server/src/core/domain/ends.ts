/**
 * When a socket a store or a room holds ends: as the credential it was opened with runs out, in ms
 * since the epoch, or null for a credential that never does, as a deployment's fixed token. The
 * edge says it as it asks for the socket's pass, the pass keeps it, and the socket after it. From
 * that moment the socket is sent nothing and heard no more, and the store's alarm closes it, so its
 * client connects again, with the credential it holds by then.
 */
export type SocketEnd = number | null;

/** What a socket is told as it's closed at its end. */
export const SOCKET_ENDED = "The credential this socket was opened with has run out.";

/**
 * Whether a socket that ends at `until` has ended by `now`: null alone never does, and an end that is
 * no time, as `NaN` is, has been.
 */
export const hasEnded = (until: SocketEnd, now: number): boolean =>
	until !== null && !(until > now);

/**
 * How long a socket lasts whose edge said no end for it, as one still to be updated between a core's
 * deploy and its own: five minutes, and its client connects again. It goes a release after this one,
 * as no edge leaves it out by then.
 */
const UNSAID_LASTS_MS = 5 * 60_000;

/** When a socket ends whose pass is asked for at `now`, by what its edge said of it. */
export const socketEnd = (said: SocketEnd | undefined, now: number): SocketEnd =>
	said === undefined ? now + UNSAID_LASTS_MS : said;

/** How far apart the moments are at which a store's alarm closes the sockets that have ended. */
const CLOSED_TOGETHER_MS = 5000;

/**
 * When a store's alarm closes a socket that ends at `until`: at most five seconds after, with every
 * other that ended since the last time. A workspace's store holds a socket for each inbox open in
 * it, each with an end of its own, so an alarm for each would have the store wake the more often
 * the more people it has. Nothing passes on a socket meanwhile, as each frame looks at its end.
 */
export const closedAt = (until: number): number =>
	Math.ceil(until / CLOSED_TOGETHER_MS) * CLOSED_TOGETHER_MS;

/** The earlier of two moments, either of which may be none. */
export const earlier = (a: number | null, b: number | null): number | null =>
	a === null ? b : b === null ? a : Math.min(a, b);
