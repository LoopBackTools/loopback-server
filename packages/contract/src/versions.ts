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

/**
 * How a revision of the contract is written wherever one is named: in `REVISION_HEADER`, in a
 * release's stamp and in the names of generated files, as its decimal, as `4`. Every part of a
 * deployment writes it this way, and reads it back with `readRevision`.
 */
export const writeRevision: (revision: number) => string = String;

/**
 * The revision a header, a release stamp or a generated file's name gives, read only as
 * `writeRevision` writes one, its exact decimal, a whole number from 0 up: none for one that is
 * missing or written any other way, as `04`, `4.0`, `0x4`, `4e0`, `+4` or `-4`, which no code
 * writes, so none of them is taken for a revision, this one or a newer. The one rule the edge reads
 * a client's revision by, a store the core's, a client the server's, and the generator its files'.
 * The release check holds a copy of it (`revisionOf`, in the server's release module), which may
 * import nothing, and a test holds the two equal.
 */
export const readRevision = (header: string | null | undefined): number | undefined => {
	if (header === null || header === undefined) {
		return undefined;
	}

	const revision = Number(header);

	return Number.isSafeInteger(revision) && revision >= 0 && writeRevision(revision) === header
		? revision
		: undefined;
};

/** The problem code a request from newer code than the server's is refused with: reload onto it. */
export const RELOAD_CODE = "reload" satisfies ProblemCode;

/**
 * The subprotocol an inbox speaks on the event socket, `/api/v1/events`, which the server answers
 * with when it opens one.
 */
export const EVENTS_PROTOCOL = "loopback.v1";

/**
 * The close code a space closes an inbox's event socket with when it has moved onto other code, which
 * older code accepted the socket under: 1012, Service Restart, its reason "Loopback was updated.". The
 * inbox reconnects onto the new code, and asks the edge at once whether the page it serves is later.
 * A thread's room closes a socket older code admitted with it too, as the socket next speaks.
 */
export const RECONNECT_ONTO_NEW_CODE = 1012;

/**
 * The prefix a client offers its event ticket under, as a subprotocol beside `EVENTS_PROTOCOL`, since
 * a browser can't set headers on a socket: `loopback.ticket.<ticket>`, the ticket as it was issued.
 * A token itself only ever travels in `Authorization`, which Cloudflare keeps out of logs.
 */
export const TICKET_PROTOCOL_PREFIX = "loopback.ticket.";

/**
 * The WebSocket close code of a feed's or a room's socket the server ends as the credential it was
 * opened with runs out. The socket was sent everything until then, so a client with its next one
 * open carries on from there; any other connects again, as after every close but a finished room's
 * 1000. One in the range applications define.
 */
export const SOCKET_ENDED_CODE = 4002;

/**
 * How long the socket lasts that a ticket opens, in whole seconds from the ticket's issue, named on
 * the answer that issues it: what was left of the credential it was asked for with, after which the
 * server ends the socket (`SOCKET_ENDED_CODE`). None on the ticket of a credential that never runs
 * out. A client that reads it has its next socket open before this one ends. It is a header, as a
 * revision's messages never change, so a client that doesn't read it needs nothing.
 */
export const SOCKET_LASTS_HEADER = "Loopback-Socket-Lasts";

/**
 * The versions of the Loopback plugin's calls this server serves, each named by the calls' own `v`. A
 * version is never taken out while a plugin that sends it may be installed. A call that names none is
 * a plugin's from before versions, served as it was then. Any other is refused with the code
 * `plugin.version_unsupported`, the refusal listing these.
 */
export const PLUGIN_VERSIONS: ReadonlyArray<number> = [1];
