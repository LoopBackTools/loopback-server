import { TICKET_PROTOCOL_PREFIX, TICKET_REFUSED } from "@loopbacktools/contract";
import type { Problem } from "@loopbacktools/contract";
import { eventsUpgrade } from "../rpc.ts";
import type { CoreRpc } from "../rpc.ts";

/** The event ticket a socket upgrade offers, if it offers one. */
export const offeredTicket = (request: Request): string | undefined =>
	(request.headers.get("Sec-WebSocket-Protocol") ?? "")
		.split(",")
		.map((protocol) => protocol.trim())
		.find((protocol) => protocol.startsWith(TICKET_PROTOCOL_PREFIX))
		?.slice(TICKET_PROTOCOL_PREFIX.length);

/**
 * An upgrade refused for want of a ticket the core will take: a ticket the edge can't route, as the
 * core refuses one it can't read (`TICKET_REFUSED`), or `refusal`.
 */
export const ticketRefused = (refusal: Readonly<Problem> = TICKET_REFUSED) =>
	Response.json(refusal, {
		status: 401,
		headers: { "WWW-Authenticate": 'Bearer realm="loopback"' },
	});

/** The headers a socket upgrade needs, besides `Sec-WebSocket-*`, as `Headers` names them. */
const UPGRADE_HEADERS: ReadonlySet<string> = new Set(["upgrade", "connection"]);

/**
 * Hands an inbox's socket upgrade to the core, with the core's own ticket, as it came: only the core
 * reads it. The store it names spends it and answers with its own socket, onto the feed the ticket
 * was issued for, sending the store as the ticket's holder sees it first. It takes nothing else
 * from outside: of the client's headers, it is passed the upgrade's own, never a cookie or a token.
 */
export const forwardUpgrade = (core: CoreRpc, request: Request, ticket: string) => {
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (UPGRADE_HEADERS.has(name) || name.startsWith("sec-websocket-")) {
			headers.set(name, value);
		}
	}

	return core.fetch(eventsUpgrade(ticket, headers));
};
