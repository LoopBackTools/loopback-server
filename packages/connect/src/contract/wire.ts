/**
 * The wire of Connect's edge, declared once, here. It imports nothing, so it loads in any runtime.
 */

/** Where every route is: the paths it answers, `/connect/*`. */
export const PREFIX = "/connect/";

/** Where the HTTP API is: the contract's server (spec/main.tsp). */
export const API_PATH = "/connect/v1";

/** The header every response names the server's latest revision of Connect's contract in. */
export const REVISION_HEADER = "Loopback-Connect-Revision";

/**
 * The headers a refusal's code is in, and with `signature.clock` our time, as in its body. A client that
 * was refused a WebSocket may be given the headers and never the body.
 */
export const REFUSAL_HEADER = "Loopback-Connect-Refusal";
export const NOW_HEADER = "Loopback-Connect-Now";

/**
 * The header a Mac's pass is in, on every call it makes. Its name has `token` in it, so a request log
 * hides its value. A pass is no secret, but it needn't be kept beside the key it goes with.
 */
export const PASS_HEADER = "Loopback-Connect-Pass-Token";

/**
 * The header the holder of a pairing window says it is with. Its name has `token` in it, so a request
 * log hides its value.
 */
export const SEAT_HEADER = "Loopback-Connect-Seat-Token";

/** Why one of our WebSockets was closed (spec/main.tsp says what to do on each). */
export const CLOSE = {
	/** The Mac is updating. The Mac sends this one; the service never does. */
	updating: 4001,
	/** The other side left the pairing window. */
	left: 4002,
	/** The pairing window's time is up. */
	ended: 4003,
	/** A newer connection from the same Mac took over. */
	replaced: 4004,
	/** A message couldn't be read. */
	unreadable: 4005,
	/** This Mac was removed: don't connect again until the person adds it back. */
	removed: 4006,
	/** This Mac said too much in a minute. Connect again, waiting longer each time. */
	tooMuch: 4009,
} as const;

/** What a Mac sends every 30 seconds, and is answered, without waking its store. */
export const PING = "ping";
export const PONG = "pong";
