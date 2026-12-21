import { Predicate } from "effect";
import { lastsFor } from "./budgets.ts";
import { Unauthorized } from "./ports.ts";
import type { Admitted } from "./ports.ts";

/** What a caller is told whose credential has run out, by a gate as they come, or by the edge after. */
export const EXPIRED = "The token has expired.";

/**
 * Refuses a caller whose credential has run out since the gate let them in, as the gate refuses one
 * who comes with it: `Unauthorized`, with the challenge the gate named (`Admitted.challenge`), which
 * the edge answers with the same 401.
 *
 * The gate judges a request as it begins, before its body is read, and a body may be long in coming,
 * a core long in answering. So the edge looks again, at the clock of that moment, once the request is
 * in, and as the call goes to what it acts on (`looking`). It looks at the end the gate gave, and
 * never at the credential again: who a caller is stays the gate's to say.
 */
export const stillIn = ({
	expiresAt,
	challenge,
}: Pick<Admitted, "expiresAt" | "challenge">): void => {
	if (lastsFor(expiresAt) === 0) {
		throw new Unauthorized(
			challenge === undefined ? { reason: EXPIRED } : { reason: EXPIRED, challenge },
		);
	}
};

declare const LOOKS: unique symbol;

/**
 * Something a call acts on for its caller, as its core is, each of whose methods looks before it runs
 * whether the caller is still let in. Only `looking` makes one, so what is declared to hand out one
 * can't hand out the thing itself.
 */
export type Looking<T extends object> = T & { readonly [LOOKS]: true };

/**
 * `target`, with `look` run before each of its methods: what `look` throws, as `stillIn` does for a
 * credential that has run out, is thrown from the call, and the method isn't run.
 */
export const looking = <T extends object>(target: T, look: () => void): Looking<T> =>
	// SAFETY: the mark is in the type alone, and this is where it is given.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a mark only types hold has no value to check
	new Proxy(target, {
		get(from, name) {
			// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
			const value: unknown = Reflect.get(from, name);

			if (!Predicate.isFunction(value)) {
				return value;
			}

			return (...args: Array<unknown>) => {
				look();

				// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply -- calls the method on its own target; a typed value.call would be read off an RPC stub as a remote method
				const answer: unknown = Reflect.apply(value, from, args);

				return answer;
			};
		},
	}) as Looking<T>;
