import { Predicate, Result, Schema } from "effect";

/**
 * Reading what a space is handed or holds: decoded with the schemas generated from the contract,
 * never cast. A message holding something from a newer revision of the contract, a member of a union
 * those schemas decode as `unknown`, can't be read either: this code would only guess at it. See
 * docs/design/versioned-messages.md.
 */
export const read = <A>(
	schema: Schema.Codec<A, unknown>,
	value: Schema.Json | ReadonlyArray<unknown>,
): Result.Result<A, string> => {
	const decoded = Schema.decodeUnknownResult(schema)(value);

	if (Result.isFailure(decoded)) {
		return Result.fail(decoded.failure.message);
	}

	const found = unreadable(decoded.success);

	return found === undefined
		? Result.succeed(decoded.success)
		: Result.fail(`it holds ${found}, from a newer revision of the contract`);
};

/** What a decoded message holds that this code can't read, if anything. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a value the walk recurses into, which is of any kind, as Object.values hands it on, and no declared type takes every one
const unreadable = <A>(value: A): string | undefined => {
	if (!Predicate.isObjectOrArray(value)) {
		return undefined;
	}

	for (const tag of ["kind", "type", "outcome"] as const) {
		if (
			Predicate.hasProperty(value, tag) &&
			value[tag] === "unknown" &&
			Predicate.hasProperty(value, "was") &&
			Predicate.isString(value.was)
		) {
			return `the ${tag} "${value.was}"`;
		}
	}

	for (const inner of Object.values(value)) {
		const found = unreadable(inner);

		if (found !== undefined) {
			return found;
		}
	}

	return undefined;
};
