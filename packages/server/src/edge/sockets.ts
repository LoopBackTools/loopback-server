import type { CoreRpc } from "../rpc.ts";
import { problem } from "./problems.ts";

/** The prefix a browser puts its event ticket behind in `Sec-WebSocket-Protocol`. */
const TICKET_PROTOCOL_PREFIX = "loopback.ticket.";

/** A one-time pass onto a space's events: the space it names, by object id, and its secret. */
interface Ticket {
	readonly spaceId: string;
	readonly secret: string;
}

/** A ticket as the core issues it, `<spaceId>.<secret>`, split; none when it isn't one. */
const split = (ticket: string): Ticket | undefined => {
	const dot = ticket.indexOf(".");

	if (dot <= 0 || dot === ticket.length - 1) {
		return undefined;
	}

	return { spaceId: ticket.slice(0, dot), secret: ticket.slice(dot + 1) };
};

/** The event ticket a socket upgrade offers, if it offers one. */
export const offeredTicket = (request: Request): string | undefined =>
	(request.headers.get("Sec-WebSocket-Protocol") ?? "")
		.split(",")
		.map((protocol) => protocol.trim())
		.find((protocol) => protocol.startsWith(TICKET_PROTOCOL_PREFIX))
		?.slice(TICKET_PROTOCOL_PREFIX.length);

/** An upgrade refused for want of a ticket the core will take. */
export const ticketRefused = (message: string) =>
	Response.json(problem("auth.unauthorized", message), {
		status: 401,
		headers: { "WWW-Authenticate": 'Bearer realm="loopback"' },
	});

/** The headers a socket upgrade needs, besides `Sec-WebSocket-*`, as `Headers` names them. */
const UPGRADE_HEADERS: ReadonlySet<string> = new Set(["upgrade", "connection"]);

/**
 * Hands an inbox's socket upgrade to the core, with the core's own ticket, `<store ref>.<secret>`.
 * The store the ticket names spends it and answers with its own socket, onto the feed the ticket
 * was issued for, sending the store as the ticket's holder sees it first. It takes nothing else
 * from outside: of the client's headers, it is passed the upgrade's own, never a cookie or a token.
 */
export const forwardUpgrade = (core: CoreRpc, request: Request, ticket: string) => {
	const parts = split(ticket);

	if (parts === undefined) {
		return Promise.resolve(ticketRefused("The event ticket is not valid."));
	}

	const url = new URL(`https://core/spaces/id/${encodeURIComponent(parts.spaceId)}/events`);
	url.searchParams.set("ticket", parts.secret);
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (UPGRADE_HEADERS.has(name) || name.startsWith("sec-websocket-")) {
			headers.set(name, value);
		}
	}

	return core.fetch(new Request(url, { method: request.method, headers }));
};
