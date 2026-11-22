import type { ProblemCode } from "./generated/requests.gen.ts";

/**
 * How the parts of a deployment name the code they run, over HTTP. Every API response names the
 * revision of the contract its server writes, and the build of the deploy it is from. A client names
 * the revision it writes on every request; one naming any other revision than the server's, as a
 * page from newer code does after a rollback, is refused with `409` and the problem code `reload`.
 * See docs/versioned-messages.md.
 */
export const REVISION_HEADER = "Loopback-Revision";
export const BUILD_HEADER = "Loopback-Build";

/** The problem code a request from newer code than the server's is refused with: reload onto it. */
export const RELOAD_CODE = "reload" satisfies ProblemCode;

/**
 * The subprotocol an inbox speaks on the event socket, `/api/v1/events`, which the server answers
 * with when it opens one.
 */
export const EVENTS_PROTOCOL = "loopback.v1";

/**
 * The prefix a client offers its event ticket under, as a subprotocol beside `EVENTS_PROTOCOL`, since
 * a browser can't set headers on a socket: `loopback.ticket.<ticket>`, the ticket as it was issued.
 * A token itself only ever travels in `Authorization`, which Cloudflare keeps out of logs.
 */
export const TICKET_PROTOCOL_PREFIX = "loopback.ticket.";
