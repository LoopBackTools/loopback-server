import {
	EVENTS_PROTOCOL,
	problem,
	TICKET_PROTOCOL_PREFIX,
	TICKET_REFUSED,
} from "@loopbacktools/contract";
import type { Problem } from "@loopbacktools/contract";
import { isCallFailed } from "../log/service.ts";
import { RETRY_AFTER_SECONDS } from "./problems.ts";
import { eventsUpgrade } from "../rpc/types.ts";
import type { CoreCalls } from "../rpc/types.ts";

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
 * Hands an inbox's socket upgrade to the core, with the core's own ticket, as it came: only the core
 * reads it, from the request's `?ticket=`. The store it names spends it and answers with its own
 * socket, onto the feed the ticket was issued for, sending the store as the ticket's holder sees it
 * first, then which code serves it. It takes nothing else from outside: of the client's headers, it
 * is passed the upgrade's own, never a cookie or a token, and of the subprotocols it offers,
 * `loopback.v1` alone, so the ticket a browser offers beside it goes no further than the edge. The
 * edge names its own build beside them, `build`, when it has one, and never one a client named. A
 * store the core couldn't reach is answered 503 `core.retry_later`, whether the core answered it so
 * or, as a 0.10.0 core does, threw it.
 */
export const forwardUpgrade = async (
	core: CoreCalls,
	request: Request,
	ticket: string,
	build: string | undefined,
) => {
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (
			UPGRADE_HEADERS.has(name) ||
			(name.startsWith("sec-websocket-") && name !== "sec-websocket-protocol")
		) {
			headers.set(name, value);
		}
	}

	if (offeredProtocols(request).includes(EVENTS_PROTOCOL)) {
		headers.set("Sec-WebSocket-Protocol", EVENTS_PROTOCOL);
	}

	try {
		return await core.fetch(eventsUpgrade(ticket, headers, build));
	} catch (error) {
		// A 0.10.0 core throws a store that didn't answer, where this code's answers it 503: answered as
		// this code's core answers it, so an inbox tries again whichever core it reached. The adapter
		// paged it as it read it.
		if (isCallFailed(error) && error.code === "StoreUnreachable") {
			return Response.json(problem("core.retry_later", "A store didn't answer. Try again."), {
				status: 503,
				headers: { "Retry-After": String(RETRY_AFTER_SECONDS) },
			});
		}

		throw error;
	}
};
