import type { Wait } from "../rpc.ts";
import { waitFor } from "./budgets.ts";
import type { EdgeCall } from "./call.ts";

/** A way the edge hears that its caller has gone: a signal, and what its aborting means. */
export interface Departure {
	readonly signal: AbortSignal;
	/** What the signal's aborting means, for the core's note of the departure: nothing of the caller. */
	readonly means: string;
}

/** What an abort's reason says, when it says anything: at most 200 characters. */
const reasonOf = (reason: unknown): string | undefined => {
	if (typeof reason === "string") return reason.slice(0, 200);
	if (typeof reason === "object" && reason !== null && "message" in reason) {
		const { message } = reason;
		if (typeof message === "string" && message !== "") return message.slice(0, 200);
	}
	return undefined;
};

/**
 * What a callback says once its caller has gone, to the core that called it: thrown, so the core
 * leaves the reply for the caller's retry. Its message says which departure was heard, and why when
 * the signal says, which the core notes.
 */
export class CallerGone extends Error {
	override readonly name = "CallerGone";
	constructor(departure: Departure) {
		const reason = reasonOf(departure.signal.reason);
		super(`The caller has gone: ${departure.means}${reason === undefined ? "" : ` (${reason})`}.`);
	}
}

/**
 * The wait the edge hands the core for one blocking call, on every surface: as long as the plan
 * allows and the caller's credential lasts, with callbacks that say whether the caller is still there.
 *
 * The edge hears that its client has gone from its request's `signal`, and from any other departure
 * the surface gives, as MCP gives the SDK's end of the call. A callback the core makes into a request
 * whose client has left may still answer, so its answering proves nothing: `progress` and `opened`
 * each throw `CallerGone` once any of the signals has aborted, the request's checked first. The core
 * then stops waiting, and a reply that lands is left undelivered, for the caller's retry, which
 * rejoins the ask. Until then `progress` tells the client the call is alive with `tell`, which a
 * surface that says nothing until the reply, as HTTP, leaves out.
 *
 * The runtime aborts the request's signal on a client's disconnect only with the
 * `enable_request_signal` compatibility flag, or a compatibility date of 2026-11-17 or later, so a
 * deployment needs one of them.
 *
 * A client that cancels the call without leaving, as a 2025-era MCP client does on a request of its
 * own, aborts neither signal: a surface that can hear that cancel names the call (`named`), and tells
 * the core when it is cancelled (`CoreRpc.cancelCall`).
 */
export const waitOn = (
	call: Pick<EdgeCall, "signal" | "budgets" | "expiresAt">,
	tell: (step: number) => Promise<void> = async () => {},
	also: readonly Departure[] = [],
	named?: string,
): Wait => {
	const departures: readonly Departure[] = [
		{ signal: call.signal, means: "its request's signal aborted" },
		...also,
	];
	const stillThere = () => {
		const gone = departures.find((departure) => departure.signal.aborted);
		if (gone !== undefined) throw new CallerGone(gone);
	};
	return {
		budgetMs: waitFor(call.budgets, call.expiresAt),
		keepAliveMs: call.budgets.keepAliveMs,
		progress: async (step) => {
			stillThere();
			await tell(step);
		},
		opened: async () => {
			stillThere();
		},
		...(named === undefined ? {} : { call: named }),
	};
};
