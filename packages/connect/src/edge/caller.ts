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
	 * Which sign-in this is, by an id that stays the same as its tokens are renewed. It is kept with each
	 * device it registers, so whoever ends it can be told what it added. It opens nothing.
	 */
	readonly signIn?: string;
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

/**
 * What a call counts against. `live` is a Mac's one connection, where it hears of removals, and is to be
 * counted apart from its other `calls`: nothing else a Mac asks may use up what that has.
 */
export type Counted =
	/** One Mac's key, which has proved itself. */
	| { readonly per: "key"; readonly id: string; readonly of: "live" | "calls" }
	/**
	 * The store a Mac's call names, whatever its key. Anybody can sign with new keys without end, and only
	 * the store can say that it doesn't know one, so this protects the store. Set it far above what any
	 * household makes: set low, it would let a stranger who knows the address keep its Macs from calling.
	 */
	| { readonly per: "store"; readonly id: string; readonly of: "live" | "calls" }
	/** One sign-in of a person's, or the person, where their token names none. */
	| { readonly per: "sign-in"; readonly id: string };

/** Whether one more may be made now. It is asked before any store is reached. */
export type Limit = (counted: Counted) => Effect.Effect<boolean, CannotSay>;
