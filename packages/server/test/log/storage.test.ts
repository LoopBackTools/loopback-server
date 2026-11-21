// What a store's SQL dies of when it fails, as SQLite on a Durable Object hands the failure back, and
// a call to its alarm when the platform rejects it, and whether the platform's marks on it still say
// it may be tried again: run on Node, as the mapping uses nothing of the Workers runtime.
import { Cause, Data, Effect, Exit, Predicate } from "effect";
import { SqlError } from "effect/sql";
import { assert, describe, expect, it } from "vitest";
import { platformRetryable } from "../../src/core/space/rpc.ts";
import { StorageFailed, stored, storedCall } from "../../src/core/space/storage.ts";

/** What the platform throws from a statement, quoting `words`, with the marks it puts on it. */
const thrown = (words: string, marks: Readonly<Record<string, boolean>>) =>
	Object.assign(new Error(`Durable Object reset: ${words}`), marks);

/**
 * A statement failing as SQLite on a Durable Object fails one: what the platform threw, wrapped in a
 * `SqlError` as its `reason`'s `cause` (`runStatement` in `@effect/sql-sqlite-do`).
 */
const failing = (cause: Error) =>
	Effect.fail(
		new SqlError.SqlError({
			reason: SqlError.classifySqliteError(cause, {
				message: "Failed to execute statement",
				operation: "execute",
			}),
		}),
	);

/** What `effect` died of, its one reason, once it ran to its end. */
const defectIn = (exit: Exit.Exit<unknown, unknown>) => {
	assert(Exit.isFailure(exit), "it failed");
	const [reason, ...others] = exit.cause.reasons;
	expect(others).toEqual([]);
	assert(reason !== undefined && Cause.isDieReason(reason), "it died");

	return reason.defect;
};

/** What `effect` died of, its one reason. */
const defectOf = (effect: Effect.Effect<unknown, unknown>) => defectIn(Effect.runSyncExit(effect));

/** What a call to a store's alarm died of, its one reason, as the platform rejected it with `cause`. */
const calledDefect = async (cause: Error) =>
	defectIn(await Effect.runPromiseExit(storedCall(() => Promise.reject(cause))));

class AskGone extends Data.TaggedError("AskGone") {}

describe("a store's SQL that fails", () => {
	it.each([
		["reset", true, { durableObjectReset: true }],
		["marked retryable", true, { retryable: true }],
		["reset while overloaded", false, { durableObjectReset: true, overloaded: true }],
		["marked nothing", false, {}],
	])(
		"dies as StorageFailed with the platform's marks when it was %s, which platformRetryable reads as retryable: %s",
		(_what, retryable, marks: Readonly<Record<string, boolean>>) => {
			const cause = thrown("tulip", marks);
			const defect = defectOf(stored(failing(cause)));

			expect(defect).toBeInstanceOf(StorageFailed);
			expect(defect).toMatchObject({
				message: "A store's storage failed.",
				retryable: marks.retryable === true,
				durableObjectReset: marks.durableObjectReset === true,
				overloaded: marks.overloaded === true,
			});
			expect(platformRetryable(defect)).toBe(retryable);
			// What it lifted them off: the SqlError, whose own marks are none, around what was thrown.
			const sqlError = Predicate.hasProperty(defect, "cause") ? defect.cause : undefined;
			expect(SqlError.isSqlError(sqlError)).toBe(true);
			expect(sqlError).toHaveProperty(["reason", "cause"], cause);
			expect(platformRetryable(sqlError)).toBe(false);
		},
	);

	it("holds no word of what the platform threw in its message", () => {
		const defect = defectOf(stored(failing(thrown("tulip-411", { durableObjectReset: true }))));

		expect(defect).toHaveProperty("message", "A store's storage failed.");
		expect(String(defect)).not.toContain("tulip-411");
	});

	it("leaves a transaction's own failure as it was, and still maps its SqlError", () => {
		const own = Effect.runSyncExit(stored<never, AskGone, never>(Effect.fail(new AskGone())));

		expect(own).toEqual(Exit.fail(new AskGone()));
		expect(
			defectOf(stored<never, AskGone, never>(failing(thrown("tulip", { retryable: true })))),
		).toBeInstanceOf(StorageFailed);
	});
});

describe("a call to a store's alarm that fails", () => {
	it.each([
		["reset", true, { durableObjectReset: true }],
		["marked retryable", true, { retryable: true }],
		["reset while overloaded", false, { durableObjectReset: true, overloaded: true }],
		["marked nothing", false, {}],
	])(
		"dies as StorageFailed with the platform's marks when it was %s, which platformRetryable reads as retryable: %s",
		async (_what, retryable, marks: Readonly<Record<string, boolean>>) => {
			const cause = thrown("tulip", marks);
			const defect = await calledDefect(cause);

			expect(defect).toBeInstanceOf(StorageFailed);
			expect(defect).toMatchObject({
				message: "A store's storage failed.",
				retryable: marks.retryable === true,
				durableObjectReset: marks.durableObjectReset === true,
				overloaded: marks.overloaded === true,
			});
			expect(platformRetryable(defect)).toBe(retryable);
			// What it lifted them off: what the platform threw, as it threw it.
			expect(defect).toHaveProperty("cause", cause);
		},
	);

	it("holds no word of what the platform threw in its message", async () => {
		const defect = await calledDefect(thrown("tulip-411", { durableObjectReset: true }));

		expect(defect).toHaveProperty("message", "A store's storage failed.");
		expect(String(defect)).not.toContain("tulip-411");
	});

	it("answers what the call answers", async () => {
		expect(await Effect.runPromise(storedCall(async () => 4000))).toBe(4000);
	});
});
