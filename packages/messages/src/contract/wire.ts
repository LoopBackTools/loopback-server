/**
 * The wire of Messages' edge, declared once, here: where the unit answers, where its HTTP API and
 * its MCP server are, where that server's protected resource metadata is, what a path it has no
 * route for is answered with, and the headers a board's live socket is opened with. The edge imports these and writes none of them (the workspace's wire test holds
 * it to that). It imports nothing, so it loads in any runtime.
 */

/** Where every route of the unit is, but for its protected resource metadata. */
export const PREFIX = "/messages/";

/** Where the HTTP API is: the contract's server (spec/main.tsp), which the generated routes mount under. */
export const API_PATH = "/messages/v1";

/** The Messages MCP server's address, which its protected resource metadata names. */
export const MCP_PATH = "/messages/mcp";

/**
 * Where the Messages MCP server's protected resource metadata is: the well-known path, then the
 * resource's own path, as RFC 9728 places it.
 */
export const RESOURCE_METADATA = `/.well-known/oauth-protected-resource${MCP_PATH}`;

/** What a path under /messages/ the unit has no route for is answered with, as a 404. */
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
