import { EDGE_ROUTES } from "@loopbacktools/contract";

/**
 * What the edge hands out carries the workspace, so the edge can route it to the workspace's core
 * with no table of its own. The workspace is a routing hint, never a credential: the core checks the
 * secret, and a workspace swapped onto another's ticket or upload reaches a core that doesn't hold it.
 */

/** An inbox's event ticket, as the browser holds it, split: its workspace, and the core's ticket. */
export interface WrappedTicket {
	readonly workspace: string;
	/** The core's own ticket, as the core issued it, which only the core reads. */
	readonly ticket: string;
}

/**
 * What `encodeURIComponent` leaves as it is that a ticket can't hold, escaped: the dots, the first of
 * which ends the workspace, and the parentheses, which a `Sec-WebSocket-Protocol` value's token may
 * not contain.
 */
interface TicketEscapes {
	readonly [character: string]: string;
}

const ESCAPED_IN_TICKET: TicketEscapes = { ".": "%2E", "(": "%28", ")": "%29" };

/**
 * The ticket a browser is given: the workspace, a dot, then the core's ticket, as it came. The
 * workspace is escaped, its dots included, so the first dot ends it, and the whole is a token the
 * browser can offer as a subprotocol.
 */
export const wrapTicket = (workspace: string, coreTicket: string): string =>
	`${encodeURIComponent(workspace).replaceAll(/[.()]/g, (unsafe) => ESCAPED_IN_TICKET[unsafe] ?? unsafe)}.${coreTicket}`;

/**
 * A browser's ticket split at its first dot, if it is one: a workspace, and the core's ticket after
 * it, neither empty. The core's ticket is passed on as it came, for the core to read. Published for
 * a deployment that routes an event socket by its workspace before the edge reads it.
 */
export const unwrapTicket = (offered: string): WrappedTicket | undefined => {
	const dot = offered.indexOf(".");

	if (dot <= 0 || dot === offered.length - 1) {
		return undefined;
	}

	try {
		return {
			workspace: decodeURIComponent(offered.slice(0, dot)),
			ticket: offered.slice(dot + 1),
		};
	} catch {
		return undefined;
	}
};

/** Where the contract's uploads are, under its API: each at its workspace, store and token. */
export const UPLOADS_PATH = `${EDGE_ROUTES.api}/uploads`;

/**
 * Where an agent uploads an image: the workspace, then the ref of the person's store that issued the
 * upload, and its one-time token.
 */
export const uploadPath = (a: {
	readonly workspace: string;
	readonly storeRef: string;
	readonly token: string;
}): string =>
	`${UPLOADS_PATH}/${[a.workspace, a.storeRef, a.token].map(encodeURIComponent).join("/")}`;
