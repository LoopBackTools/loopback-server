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
 * Whether a Mac's key may call again now. It is asked with the key's id once the signature was proved,
 * and before any store is reached. `live` is the Mac's one connection, where it hears of removals, and
 * is counted apart from its other `calls`: nothing else a Mac asks may use up what that has.
 */
export type Limit = (keyId: string, of: "live" | "calls") => Effect.Effect<boolean, CannotSay>;
