import { readBody } from "../body.ts";
import type { BodyUnread } from "../body.ts";

/**
 * How the edge takes in a request's body: once, whole, after the gate let its caller in and before
 * anything reads it, and at most `BODY_MAX` within the deployment's `bodyMs` (`Budgets`). Every
 * request is taken in so, at the contract's routes, at `/mcp` and at a mount's paths, but for an
 * upload, whose body stays a stream the core holds to its own limits, and one a mount takes as it
 * comes (`Mount.streams`), which it holds to its own. A GET or a HEAD has none by then: the edge
 * lets it go as the request comes in (`withoutStrayBody`, ./edge.ts).
 */

/**
 * The most bytes a request's body may have: what the MCP SDK takes, and many times the largest ask.
 */
export const BODY_MAX = 4 * 1024 * 1024;

/** A refused body: the status its request is answered, and what its client is told. */
interface BodyRefusal {
	readonly status: 400 | 408 | 413;
	readonly message: string;
}

const REFUSALS: Readonly<Record<BodyUnread, BodyRefusal>> = {
	"too large": {
		status: 413,
		message: `The request is too large: its body may be up to ${BODY_MAX / 1024 / 1024} MB.`,
	},
	"too slow": {
		status: 408,
		message: "The rest of the request didn't arrive in time. Send it again.",
	},
	"broken off": {
		status: 400,
		message: "The request ended before all of it was sent. Send it again.",
	},
};

/** A request whose body is in memory, with its bytes, or why it was refused. */
export type TakenIn =
	| { readonly request: Request; readonly bytes: Uint8Array<ArrayBuffer> }
	| { readonly refused: BodyRefusal };

/**
 * Takes in a request's body: the request with its body in memory, which reads as often as it is
 * cloned and breaks off nowhere, or why it is refused. It keeps the request's own signal, by which
 * the edge hears its client leave. One without a body is handed back as it is.
 */
export const takeIn = async (request: Request, withinMs: number): Promise<TakenIn> => {
	if (request.body === null) {
		return { request, bytes: new Uint8Array(0) };
	}

	const read = await readBody(request, { most: BODY_MAX, withinMs });

	return "unread" in read
		? { refused: REFUSALS[read.unread] }
		: {
				request: new Request(request, {
					method: request.method,
					body: read.bytes,
					signal: request.signal,
				}),
				bytes: read.bytes,
			};
};
