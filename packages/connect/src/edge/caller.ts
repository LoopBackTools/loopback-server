import { Data } from "effect";
import type { Effect } from "effect";
import type { May } from "../domain/may.ts";

/** Who calls by a token: a person, as the deployment says. */

/** A person calling, and what their sign-in allows. */
export interface Caller {
	/** The person, by an id that is theirs for good. Their store is worked out from it. */
	readonly person: string;
	readonly may: May;
	/**
	 * Which sign-in this is, by an id that stays the same as its tokens are renewed, such as its session's,
	 * and never a token. Each has its own limits, so that whoever holds a stolen phone can't use up what the
	 * person needs to remove it. It is kept with each device it registers, so whoever ends it can be told
	 * what it added. It opens nothing.
	 */
	readonly signIn: string;
	/**
	 * When the token this call came by ends, in milliseconds, as a gate of the inbox's says it: `Infinity`
	 * for one that never does. The store looks at it again as it acts on the call, which may have been a long
	 * time on its way.
	 */
	readonly expiresAt: number;
}

/** No sign-in, or one the deployment doesn't take. `challenge` is for `WWW-Authenticate`. */
export class Unauthorized extends Data.TaggedError("Unauthorized")<{
	readonly challenge?: string;
}> {}

/**
 * The deployment couldn't ask what it needed to, as when its sign-in's keys or its limiter are out of
 * reach. The caller is told to try again, and is never let in for want of an answer.
 */
export class CannotSay extends Data.TaggedError("CannotSay") {}

/** How a deployment says who a request is from. It answers nothing it didn't check. */
export type Callers = (request: Request) => Effect.Effect<Caller, Unauthorized | CannotSay>;

/** What a Mac's call is for, as it is counted. */
export type OfKey = "live" | "tunnel" | "calls";

/**
 * What a call counts against. `live` is a Mac's one connection, where it hears of removals, and `tunnel`
 * is it asking how its tunnel is, as it must whenever it is told on that connection, or that ends. Each is
 * to be counted apart from its other `calls`: nothing else a Mac asks may use up what those have. So are
 * a sign-in's `removals` from its other `calls`.
 */
export type Counted =
	/** One Mac's key, which has proved itself. */
	| { readonly per: "key"; readonly id: string; readonly of: OfKey }
	/** One sign-in of a person's. */
	| { readonly per: "sign-in"; readonly id: string; readonly of: "removals" | "calls" };

/** Whether one more may be made now. It is asked before any store is reached. */
export type Limit = (counted: Counted) => Effect.Effect<boolean, CannotSay>;
