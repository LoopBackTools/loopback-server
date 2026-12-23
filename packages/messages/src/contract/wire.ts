/**
 * The wire of Messages' edge, declared once, here: where the mount answers, where its HTTP API is,
 * what a path it has no route for is answered with, and the headers a board's live socket is opened
 * with. Its MCP tools are on the edge's own /mcp, with the inbox's, behind the edge's gate and its
 * protected resource metadata, so it names neither. The edge imports these and writes none of them
 * (the workspace's wire test holds it to that). It imports nothing, so it loads in any runtime.
 */

/** Where every route of the mount is: the paths it answers, `/messages/*`. */
export const PREFIX = "/messages/";

/** Where the HTTP API is: the contract's server (spec/main.tsp), which the generated routes mount under. */
export const API_PATH = "/messages/v1";

/** What a path under /messages/ the mount has no route for is answered with, as a 404. */
export const NO_ROUTE = { code: "not_found", message: "No such route." } as const;

/**
 * The header a board's live socket carries its label filter in, percent-encoded UTF-8, as
 * `encodeURIComponent` writes it: a header, so no address holds a label's value.
 */
export const LABEL_HEADER = "Loopback-Messages-Label";

/**
 * The header a board's live socket that follows a name carries the name's holder token in: a header,
 * so no address holds a token.
 */
export const FOR_HEADER = "Loopback-Messages-For";

/**
 * The header every response over HTTP names the revision of Messages' contract the server writes in,
 * and every request of a client the revision it writes: Messages' own, apart from Loopback's
 * `Loopback-Revision`, as the two contracts' revisions move apart. A request naming one that isn't
 * served, a later one or one before `OLDEST_SERVED`, is refused with 409 `reload` before anything runs
 * (`RELOAD_CODE`). See docs/messages.md, "Versions".
 */
export const REVISION_HEADER = "Loopback-Messages-Revision";

/**
 * The oldest revision of Messages' contract its edge still serves over HTTP. From this one on a
 * revision only ever adds to the one before it, so a client built on an older package goes on being
 * served. Revision 2 gave two of revision 1's fields another meaning (`upgrades.ts`), so 1 isn't.
 */
export const OLDEST_SERVED = 2;
