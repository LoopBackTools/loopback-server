/**
 * What the edge hands out carries the workspace, so the edge can route it to the workspace's core
 * with no table of its own. The workspace is a routing hint, never a credential: the core checks the
 * secret, and a workspace swapped onto another's ticket or upload reaches a core that doesn't hold it.
 */

/** An inbox's event ticket, as the browser holds it, split: its workspace, and the core's ticket. */
export interface WrappedTicket {
	readonly workspace: string;
	/** The core's own ticket, `<spaceId>.<secret>`. */
	readonly ticket: string;
}

/**
 * What `encodeURIComponent` leaves as it is that a ticket can't hold, escaped: the dots the parts are
 * split on, and the parentheses, which a `Sec-WebSocket-Protocol` value's token may not contain.
 */
const ESCAPED_IN_TICKET: Readonly<Record<string, string>> = { ".": "%2E", "(": "%28", ")": "%29" };

/**
 * The ticket a browser is given: the workspace, then the core's `<spaceId>.<secret>`. The workspace is
 * escaped, its dots included, so the three parts split on the dots between them, and the whole is a
 * token the browser can offer as a subprotocol.
 */
export const wrapTicket = (workspace: string, coreTicket: string): string =>
	`${encodeURIComponent(workspace).replaceAll(/[.()]/g, (unsafe) => ESCAPED_IN_TICKET[unsafe] ?? unsafe)}.${coreTicket}`;

/**
 * A browser's ticket split, if it is one: three non-empty parts, the workspace first. A revision 2
 * ticket, `<spaceId>.<secret>`, names no workspace and is read as that of the space of the same name,
 * which is how a revision 2 deployment named them.
 */
export const unwrapTicket = (offered: string): WrappedTicket | undefined => {
	const parts = offered.split(".");
	if (parts.some((part) => part === "")) return undefined;
	if (parts.length === 2) return { workspace: parts[0] ?? "", ticket: offered };
	if (parts.length !== 3) return undefined;
	const [workspace = "", spaceId = "", secret = ""] = parts;
	try {
		return { workspace: decodeURIComponent(workspace), ticket: `${spaceId}.${secret}` };
	} catch {
		return undefined;
	}
};

/** Where an agent uploads an image: the workspace, then the core's space and one-time token. */
export const uploadPath = (a: {
	readonly workspace: string;
	readonly spaceId: string;
	readonly token: string;
}): string =>
	`/api/v1/uploads/${[a.workspace, a.spaceId, a.token].map(encodeURIComponent).join("/")}`;
