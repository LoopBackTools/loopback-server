import type { Problem } from "@loopbacktools/contract";
import type { Refusal } from "./ports.ts";

export const problem = (code: string, message: string): Problem => ({ code, message });

/** A deployment that can't serve any request until it is configured. Answered as a 500 that says why. */
export class NotConfigured extends Error {
	override readonly name = "NotConfigured";
}

/**
 * A call that failed because a workspace's core is being made or updated, and never reached it, so
 * calling again is safe. Its message is what the caller is told. Answered as a 503 asking for a retry.
 */
export class RetryLater extends Error {
	override readonly name = "RetryLater";
}

/**
 * Thrown by a `cores` adapter, from `of` or from the core's `revision()`, when an address no gate
 * vouched for (`access === null`) names a workspace with no core, or one that can't be named. An
 * adapter never creates or repairs a core for `null`. A route chooses what it answers: an upload is
 * a 404, and an event socket is refused as a bad ticket is. On a call a gate vouched for it is a
 * defect, answered as a 500 with an incident id.
 */
export class NoCore extends Error {
	override readonly name = "NoCore";
}

/**
 * A call the deployment's admission refused, thrown past a route's handler to be answered with the
 * refusal's problem, at its status, which no operation declares: an ask a caller refused new asks
 * would have opened.
 */
export class Refused extends Error {
	override readonly name = "Refused";
	readonly refusal: Refusal;
	constructor(refusal: Refusal) {
		super(refusal.message);
		this.refusal = refusal;
	}
}

/** How long a caller told to retry later is asked to wait, in seconds. */
export const RETRY_AFTER_SECONDS = 5;
