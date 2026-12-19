import { Data } from "effect";
import type { Effect } from "effect";

/** Who calls by a token: a person, as the deployment says. */

/** A person calling, and what their sign-in allows. */
export interface Caller {
	/** The person, by an id that is theirs for good. Their store is worked out from it. */
	readonly person: string;
	/** `list-and-remove` for a sign-in bound to no key, as the web's is. */
	readonly may: "everything" | "list-and-remove";
}

/** No sign-in, or one the deployment doesn't take. `challenge` is for `WWW-Authenticate`. */
export class Unauthorized extends Data.TaggedError("Unauthorized")<{
	readonly challenge?: string;
}> {}

/** How a deployment says who a request is from. It answers nothing it didn't check. */
export type Callers = (request: Request) => Effect.Effect<Caller, Unauthorized>;

/**
 * Whether a Mac's key may call again now. It is asked with the key's id once the signature was proved,
 * and before any store is reached.
 */
export type Limit = (keyId: string) => Effect.Effect<boolean>;
