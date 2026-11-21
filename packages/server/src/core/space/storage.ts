import { Data, Effect, Predicate } from "effect";
import { SqlError } from "effect/sql";
import { SafeMessage } from "../../log/index.ts";

/** Whether what the platform threw, `cause`, is marked `mark`: by its own property, or its class's. */
const marked = (cause: unknown, mark: string) =>
	Predicate.hasProperty(cause, mark) && cause[mark] === true;

/**
 * A store's SQL that failed, which the store treats as a defect: every statement it runs, and every
 * transaction, dies of it (`stored`), never of the `SqlError` itself. SQLite on a Durable Object
 * wraps what the platform threw in a `SqlError`, as its `reason`'s `cause`, so the marks the platform
 * put on it, that it may be tried again (`retryable`), that the object was reset
 * (`durableObjectReset`), or that it was overloaded (`overloaded`), are two levels down, where
 * nothing reads them. This carries them as its own, where `platformRetryable` reads them, as it
 * reads them on a call's rejection: a storage operation that ran past its timeout and reset the store
 * as a socket opened is answered as a reset, not as a fault. Its message is fixed text, and what
 * failed, its `cause`, is read by its type alone.
 */
export class StorageFailed extends Data.TaggedError("StorageFailed")<{
	readonly cause: SqlError.SqlError;
	readonly retryable: boolean;
	readonly durableObjectReset: boolean;
	readonly overloaded: boolean;
}> {
	static readonly [SafeMessage] = "A store's storage failed.";

	override get message(): string {
		return StorageFailed[SafeMessage];
	}
}

/**
 * Runs SQL, a statement or a transaction, so that its `SqlError` is a defect, `StorageFailed`, with
 * the platform's marks lifted off what the platform threw. Any other failure it has is its own, and
 * named as `E`, as a transaction names its effect's (`stored<A, E, R>(…)`): a statement fails with a
 * `SqlError` alone, so `E`, never inferred, is never.
 */
export const stored = <A, E = never, R = never>(
	sql: Effect.Effect<A, NoInfer<E> | SqlError.SqlError, R>,
): Effect.Effect<A, E, R> =>
	sql.pipe(
		Effect.catchIf(SqlError.isSqlError, (error) => {
			const thrown = error.reason.cause;

			return Effect.die(
				new StorageFailed({
					cause: error,
					retryable: marked(thrown, "retryable"),
					durableObjectReset: marked(thrown, "durableObjectReset"),
					overloaded: marked(thrown, "overloaded"),
				}),
			);
		}),
	);
