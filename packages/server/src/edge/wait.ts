import { DEPARTURES } from "../rpc/types.ts";
import type { Departed, Wait } from "../rpc/types.ts";
import { holdFor, lastsFor, waitFor } from "./budgets.ts";
import type { EdgeCall } from "./call.ts";

/** A way the edge hears that its caller has gone: a signal, and what its aborting means. */
export interface Departure {
	readonly signal: AbortSignal;
	/** What the signal's aborting means, which the core notes: one of `DEPARTURES`, nothing else. */
	readonly means: Departed;
}

/**
 * What a callback says once its caller has gone, to the core that called it: thrown, so the core
 * leaves the reply for the caller's retry. Its message is the fixed text of the departure heard
 * (`DEPARTURES`), which the core names, and nothing else: never why the signal says it aborted, which
 * could be anything.
 */
export class CallerGone extends Error {
	override readonly name = "CallerGone";
	constructor(departure: Pick<Departure, "means"> & Partial<Departure>) {
		super(DEPARTURES[departure.means]);
	}
}

/**
 * The wait the edge hands the core for one blocking call, on every surface: as long as the plan
 * allows and the caller's credential lasts, with a `progress` that says whether the caller is still
 * there.
 *
 * The edge hears that its client has gone from its request's `signal`, and from any other departure
 * the surface gives, as MCP gives the SDK's end of the call. A callback the core makes into a request
 * whose client has left may still answer, so its answering proves nothing: `progress` throws
 * `CallerGone` once any of the signals has aborted, the request's checked first. The core then
 * stops waiting, and a reply that lands is left undelivered, for the caller's retry, which rejoins
 * the ask. Until then `progress` tells the client the call is alive with `tell`, which a surface
 * that says nothing until the reply, as HTTP, leaves out.
 *
 * A caller whose credential has run out has gone the same way, however near its end the wait was
 * cut: the core asks `progress` before it hands a reply over, so one that lands after the end is left
 * for the retry, which comes with a credential the gate checks again.
 *
 * The runtime aborts the request's signal on a client's disconnect only with the
 * `enable_request_signal` compatibility flag, or a compatibility date of 2026-11-17 or later, so a
 * deployment needs one of them.
 *
 * A client that cancels the call without leaving, as a 2025-era MCP client does on a request of its
 * own, aborts neither signal: a surface that can hear that cancel names the call (`named`), and tells
 * the core when it is cancelled (`CoreCalls.cancelCall`).
 */
export const waitOn = (
	call: Pick<EdgeCall, "signal" | "budgets" | "expiresAt">,
	tell: (step: number) => Promise<void> = async () => {},
	also: ReadonlyArray<Departure> = [],
	named?: string,
): Wait => {
	const departures: ReadonlyArray<Departure> = [{ signal: call.signal, means: "signal" }, ...also];

	const stillThere = () => {
		const gone = departures.find((departure) => departure.signal.aborted);

		if (gone !== undefined) {
			throw new CallerGone(gone);
		}

		if (lastsFor(call.expiresAt) === 0) {
			throw new CallerGone({ means: "credential" });
		}
	};

	const wait: Wait = {
		budgetMs: waitFor(call.budgets, call.expiresAt),
		keepAliveMs: call.budgets.keepAliveMs,
		progress: async (step) => {
			stillThere();
			await tell(step);
		},
	};

	return named === undefined ? wait : { ...wait, call: named };
};

/**
 * The wait the edge hands the core for one check of a task (`tasks/get`), which the core holds while
 * the task works: for the plan's hold, cut short before the caller's credential runs out
 * (`holdFor`), with a `progress` that says whether the caller is still there, as a blocking call's
 * does (`waitOn`), from the request's signal and any other departure the surface gives (`also`). It
 * tells the client nothing: a task's check sends no progress.
 */
export const checkOn = (
	call: Pick<EdgeCall, "signal" | "budgets" | "expiresAt">,
	also: ReadonlyArray<Departure> = [],
): Wait => ({
	...waitOn(call, undefined, also),
	budgetMs: holdFor(call.budgets, call.expiresAt),
});
