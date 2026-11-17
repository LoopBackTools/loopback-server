import type { Wait } from "../rpc.ts";
import { waitFor } from "./budgets.ts";
import type { EdgeCall } from "./call.ts";

/**
 * What a callback says once its caller has gone, to the core that called it: thrown, so the core
 * leaves the reply for the caller's retry.
 */
export class CallerGone extends Error {
	override readonly name = "CallerGone";
	constructor() {
		super("The caller has gone: its request was closed, timed out or cancelled.");
	}
}

/**
 * The wait the edge hands the core for one blocking call, on every surface: as long as the plan
 * allows and the caller's credential lasts, with callbacks that say whether the caller is still there.
 *
 * The edge knows its client has gone only from its request's `signal`. A callback the core makes
 * into a request whose client has left still answers when deployed, so its answering proves nothing:
 * `progress` and `opened` each throw `CallerGone` once the signal has aborted. The core then stops
 * waiting, and a reply that lands is left undelivered, for the caller's retry, which rejoins the ask.
 * Until then `progress` tells the client the call is alive with `tell`, which a surface that says
 * nothing until the reply, as HTTP, leaves out.
 *
 * The runtime aborts the signal on a client's disconnect only with the `enable_request_signal`
 * compatibility flag, or a compatibility date of 2026-11-17 or later. A deployment without either
 * can't tell a departed caller, and hands a reply that lands after its client left to no one.
 */
export const waitOn = (
	call: Pick<EdgeCall, "signal" | "budgets" | "expiresAt">,
	tell: (step: number) => Promise<void> = async () => {},
): Wait => {
	const { signal } = call;
	const stillThere = () => {
		if (signal.aborted) throw new CallerGone();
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
	};
};
