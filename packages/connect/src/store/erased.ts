import { Effect } from "effect";
import { refuse } from "../domain/refusals.ts";
import { query } from "./storage.ts";

/** Refuses a person whose account was deleted. It belongs in the change it allows. */
export const notErased = Effect.gen(function* () {
	const erased = yield* query`SELECT 1 FROM person WHERE erased_until IS NOT NULL`;

	if (erased.length > 0) {
		return yield* refuse("account.deleted");
	}

	return undefined;
});
