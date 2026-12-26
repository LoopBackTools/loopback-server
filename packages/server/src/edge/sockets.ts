import { EVENTS_PROTOCOL, TICKET_PROTOCOL_PREFIX, TICKET_REFUSED } from "@loopbacktools/contract";
import type { Problem } from "@loopbacktools/contract";
import { eventsUpgrade } from "../rpc/types.ts";
import type { CoreCalls } from "../rpc/types.ts";
import type { EdgeCall } from "./call.ts";

/**
 * When a socket opened for a call's caller ends, as the core is told it: as their credential runs out,
 * in ms since the epoch, or null for one that never does, which `Infinity` alone says. A moment that
 * is no time, as `NaN` is, counts as one that has been, as everywhere at the edge (`lastsFor`), so it
 * is told as the first there is: a room is told its sockets' ends as JSON, which has no `NaN`.
 */
export const socketUntil = ({ expiresAt }: Pick<EdgeCall, "expiresAt">): number | null => {
	if (expiresAt === Number.POSITIVE_INFINITY) {
		return null;
	}

	return Number.isFinite(expiresAt) ? expiresAt : 0;
};

/** The subprotocols a socket upgrade offers, in its order. */
const offeredProtocols = (request: Request): Array<string> =>
	(request.headers.get("Sec-WebSocket-Protocol") ?? "")
		.split(",")
		.map((protocol) => protocol.trim());

/** The event ticket a socket upgrade offers, if it offers one. */
export const offeredTicket = (request: Request): string | undefined =>
	offeredProtocols(request)
		.find((protocol) => protocol.startsWith(TICKET_PROTOCOL_PREFIX))
		?.slice(TICKET_PROTOCOL_PREFIX.length);

/**
 * An upgrade refused for want of a ticket the core will take: a ticket the edge can't route, as the
 * core and the store refuse one they can't read or didn't issue (`TICKET_REFUSED`). One answer for
 * them all, its status, headers and body alike, so it tells no one which refused it, nor whether the
 * workspace it names has a core. A ticket is no bearer credential, so the answer carries no
 * challenge.
 */
export const ticketRefused = () => Response.json(TICKET_REFUSED, { status: 401 });

/**
 * An upgrade refused on the header path, `refusal`: a client that offered no ticket, whose token the
 * gate refused, or whom the core refused a ticket. It asks for a bearer token, so it carries the
 * challenge the edge's other 401s do.
 */
export const bearerRefused = (refusal: Readonly<Problem>) =>
	Response.json(refusal, {
		status: 401,
		headers: { "WWW-Authenticate": 'Bearer realm="loopback"' },
	});

/** The headers a socket upgrade needs, besides `Sec-WebSocket-*`, as `Headers` names them. */
const UPGRADE_HEADERS: ReadonlySet<string> = new Set(["upgrade", "connection"]);

/**
 * The client's headers an upgrade is handed on with: the upgrade's own, and none of the rest, as a
 * cookie or a token, nor the subprotocols it offers, which each says for itself.
 */
const upgradeHeaders = (request: Request): Headers => {
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (
			UPGRADE_HEADERS.has(name) ||
			(name.startsWith("sec-websocket-") && name !== "sec-websocket-protocol")
		) {
			headers.set(name, value);
		}
	}

	return headers;
};

/**
 * A browser's upgrade to a mount's path, with the ticket it offers, if it is a `GET` that asks to
 * upgrade to a WebSocket and offers one (`Mount.opens`): the ticket, and the request the mount is
 * handed, at the URL called, with the upgrade's own headers and the subprotocols offered beside the
 * ticket, and nothing else of the client's.
 */
export const ticketUpgrade = (
	request: Request,
): { readonly ticket: string; readonly request: Request } | undefined => {
	if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return undefined;
	}

	const ticket = offeredTicket(request);

	if (ticket === undefined) {
		return undefined;
	}

	const headers = upgradeHeaders(request);

	const protocols = offeredProtocols(request).filter(
		(protocol) => protocol !== "" && !protocol.startsWith(TICKET_PROTOCOL_PREFIX),
	);

	if (protocols.length > 0) {
		headers.set("Sec-WebSocket-Protocol", protocols.join(", "));
	}

	return { ticket, request: new Request(request.url, { headers }) };
};

/**
 * Hands an inbox's socket upgrade to the core, with the core's own ticket, as it came: only the core
 * reads it, from the request's `?ticket=`. The store it names spends it and answers with its own
 * socket, onto the feed the ticket was issued for, sending the store as the ticket's holder sees it
 * first, then which code serves it. It takes nothing else from outside: of the client's headers, it
 * is passed the upgrade's own, never a cookie or a token, and of the subprotocols it offers,
 * `loopback.v1` alone, so the ticket a browser offers beside it goes no further than the edge. The
 * edge names its own build beside them, `build`, when it has one, and never one a client named. A
 * store the core couldn't reach is answered 503 `core.retry_later`, as the core answers it.
 */
export const forwardUpgrade = async (
	core: CoreCalls,
	request: Request,
	ticket: string,
	build: string | undefined,
) => {
	const headers = upgradeHeaders(request);

	if (offeredProtocols(request).includes(EVENTS_PROTOCOL)) {
		headers.set("Sec-WebSocket-Protocol", EVENTS_PROTOCOL);
	}

	return core.fetch(eventsUpgrade(ticket, headers, build));
};
