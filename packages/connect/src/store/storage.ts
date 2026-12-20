import { SafeMessage } from "@loopbacktools/server/log";
import { platformRetryable } from "@loopbacktools/server/restart";
import { Effect, Exit, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

/**
 * How the store reaches its storage: what fails there is a defect with fixed text, and a change's
 * writes commit together or not at all.
 */

/** The store's storage failed. `retryable` says whether the platform would have it tried again. */
export class StorageFailed extends Schema.TaggedError<StorageFailed>()("StorageFailed", {
	cause: Schema.Unknown,
	retryable: Schema.Boolean,
}) {
	static readonly [SafeMessage] = "A store's storage failed.";

	override get message(): string {
		return StorageFailed[SafeMessage];
	}
}

/** Runs SQL, so that its failing is a defect and any other failure is its own. */
export const stored = <A, E = never, R = never>(
	sql: Effect.Effect<A, NoInfer<E> | SqlError.SqlError, R>,
): Effect.Effect<A, E, R> =>
	sql.pipe(
		Effect.catchIf(SqlError.isSqlError, (cause) =>
			Effect.die(new StorageFailed({ cause, retryable: platformRetryable(cause.reason.cause) })),
		),
	);

/** Calls the store's storage outside its SQL, as for its alarm. */
export const storedCall = <A>(call: () => Promise<A>): Effect.Effect<A> =>
	Effect.tryPromise({
		try: call,
		catch: (cause) => new StorageFailed({ cause, retryable: platformRetryable(cause) }),
	}).pipe(Effect.orDie);

/**
 * Runs `effect` as one change: what it reads stands until its writes are made, and they are made
 * together or not at all. A check and the write it allows belong in one.
 */
export const change = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => stored<A, E, R>(sql.withTransaction(effect)));

/**
 * Does `work` for each of these, one after another. One that dies keeps none of the rest from its turn: what
 * died does so once all have had theirs, together.
 */
export const eachByItself = <A, R>(
	items: Iterable<A>,
	work: (item: A) => Effect.Effect<unknown, never, R>,
): Effect.Effect<void, never, R> =>
	Effect.flatMap(
		Effect.forEach(items, (item) => Effect.exit(work(item))),
		(exits) => Exit.asVoidAll(exits),
	);

/** The store's SQL, as a query whose failing is a defect. */
export const query = <Row extends object>(
	strings: TemplateStringsArray,
	...values: ReadonlyArray<string | number | null>
): Effect.Effect<ReadonlyArray<Row>, never, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => stored(sql<Row>(strings, ...values)));
