import { SafeMessage } from "@loopbacktools/server/log";
import { Context, Effect, Layer, Predicate, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

/**
 * How Messages' stores reach their storage, with the server's contract for it
 * (packages/server/src/core/space/storage.ts): what fails there is a defect with fixed text, and a
 * change's writes commit together or not at all.
 */

/** Whether what the platform threw, `cause`, is marked `mark`: by its own property, or its class's. */
const marked = (cause: unknown, mark: string) =>
	Predicate.hasProperty(cause, mark) && cause[mark] === true;

/**
 * A store's storage that failed, its SQL or a call to its alarm, which the store treats as a defect:
 * every statement it runs, and every transaction, dies of it (`stored`), never of the `SqlError`
 * itself, and so does every call to its alarm (`storedCall`). SQLite on a Durable Object wraps what
 * the platform threw in a `SqlError`, as its `reason`'s `cause`, so the marks the platform put on it,
 * that it may be tried again (`retryable`), that the object was reset (`durableObjectReset`), or that
 * it was overloaded (`overloaded`), are two levels down, where nothing reads them. This carries them
 * as its own. Its message is fixed text, and what failed, its `cause`, is read by its type alone.
 */
export class StorageFailed extends Schema.TaggedError<StorageFailed>()("StorageFailed", {
	/** The `SqlError` around what the platform threw, or what it threw from a call to the alarm. */
	cause: Schema.Unknown,
	retryable: Schema.Boolean,
	durableObjectReset: Schema.Boolean,
	overloaded: Schema.Boolean,
}) {
	static readonly [SafeMessage] = "A store's storage failed.";

	override get message(): string {
		return StorageFailed[SafeMessage];
	}
}

/**
 * The marks the platform put on what it threw, `cause`, as a `StorageFailed` carries them, and as a
 * call to a store it rejected carries them: one it may make again, one to an object it reset, or one
 * to an object overloaded, which the core tells a store that didn't answer by.
 */
export const marksOf = (cause: unknown) => ({
	retryable: marked(cause, "retryable"),
	durableObjectReset: marked(cause, "durableObjectReset"),
	overloaded: marked(cause, "overloaded"),
});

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
		Effect.catchIf(SqlError.isSqlError, (error) =>
			Effect.die(new StorageFailed({ cause: error, ...marksOf(error.reason.cause) })),
		),
	);

/**
 * Calls the store's storage outside its SQL, as an alarm does (`getAlarm`, `setAlarm`,
 * `deleteAlarm`), so that what the call rejects with is a defect, `StorageFailed`, as SQL's is: the
 * platform's marks are on what it threw already, but its message is the platform's, and what the
 * store dies of says only fixed text.
 */
export const storedCall = <A>(call: () => Promise<A>): Effect.Effect<A> =>
	Effect.tryPromise({
		try: call,
		catch: (cause) => new StorageFailed({ cause, ...marksOf(cause) }),
	}).pipe(Effect.orDie);

/** A store's storage transactions: a change's writes commit together or not at all. */
export class Transactions extends Context.Service<
	Transactions,
	{
		/** Runs `effect` as one storage transaction. Storage failing is a defect (`stored`). */
		readonly run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
	}
>()("loopback/messages/Transactions") {
	static readonly layer = Layer.effect(
		Transactions,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return Transactions.of({
				run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
					stored<A, E, R>(sql.withTransaction(effect)),
			});
		}),
	);
}

/** Runs `effect` as one of the store's storage transactions (`Transactions`). */
export const transaction = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Transactions> =>
	Effect.flatMap(Transactions, (transactions) => transactions.run(effect));
