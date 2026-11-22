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

/** Characters, each with the percent-escape that stands for it. */
interface Escapes {
	readonly [character: string]: string;
}

/**
 * What `encodeURIComponent` leaves as it is that a ticket can't hold, escaped: the dots, the first of
 * which ends the workspace, and the parentheses, which a `Sec-WebSocket-Protocol` value's token may
 * not contain.
 */
const ESCAPED_IN_TICKET: Escapes = { ".": "%2E", "(": "%28", ")": "%29" };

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
 * What `encodeURIComponent` leaves as it is that an address part escapes: the `!`, `'`, `(`, `)` and
 * `*` RFC 3986 reserves, of which `'` would end the quotes an agent's command puts round the address.
 */
const ESCAPED_IN_ADDRESS: Escapes = {
	"!": "%21",
	"'": "%27",
	"(": "%28",
	")": "%29",
	"*": "%2A",
};

/**
 * A part of an address, escaped: what `encodeURIComponent` escapes, and what it leaves that
 * `ESCAPED_IN_ADDRESS` names. What is left is letters, digits, `-`, `.`, `_`, `~` and `%`.
 */
const addressPart = (part: string): string =>
	encodeURIComponent(part).replaceAll(
		/[!'()*]/g,
		(reserved) => ESCAPED_IN_ADDRESS[reserved] ?? reserved,
	);

/**
 * Where an agent uploads an image: the workspace, then the ref of the person's store that issued the
 * upload, and its one-time token, each escaped (`addressPart`).
 */
export const uploadPath = (a: {
	readonly workspace: string;
	readonly storeRef: string;
	readonly token: string;
}): string => `${UPLOADS_PATH}/${[a.workspace, a.storeRef, a.token].map(addressPart).join("/")}`;
