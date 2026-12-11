import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import {
	Claimed as Claimed091,
	Page as Page091,
	Posted as Posted091,
	Released as Released091,
} from "@loopbacktools/messages-091/contract/schema";
import type { ClaimInput, PostInput, ReadInput, WaitInput } from "../../src/contract/index.ts";
import { boardName } from "../../src/core/rpc.ts";
import type { MessagesCaller } from "../../src/rpc/index.ts";
import { answered, recording } from "../core/messages.ts";
import type { MessagesCore091, MessagesCore091Over010 } from "./worker.ts";

/**
 * What the tests that bind the published 0.9.1 share: 0.9.1's core, over its own stores and over
 * this code's, reached through the Worker's bindings as an edge reaches a core; its answers decoded by
 * 0.9.1's own schemas; and a board's tables moved from one code's object to the other's of the same
 * name, as a rollback and a roll forward leave them.
 */

/** 0.9.1's core over 0.9.1's stores, through `MESSAGES_CORE_091` (worker.ts). */
// SAFETY: the project binds MESSAGES_CORE_091 to this Worker's own MessagesCore091 entrypoint.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher
export const core091 = () => env.MESSAGES_CORE_091 as Service<MessagesCore091>;

/** 0.9.1's core over this code's stores, through `MESSAGES_CORE_091_OVER_010` (worker.ts). */
export const core091Over010 = () => {
	// SAFETY: the project binds it to this Worker's own MessagesCore091Over010 entrypoint.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
	const bound = env.MESSAGES_CORE_091_OVER_010 as Service<MessagesCore091Over010>;

	return bound;
};

/** Which code's object a board is: this code's `Board`, or 0.9.1's `Board091`. */
export type Code = "Board" | "Board091";

/** The object of `code` for the board `board` of `space`. */
export const objectOf = (code: Code, space: string, board: string) =>
	exports[code].getByName(boardName(space, board));

/** Everything a board's SQLite holds of its own: each table's, index's and trigger's SQL, and every row. */
interface Tables {
	readonly schema: ReadonlyArray<{ readonly type: string; readonly sql: string }>;
	readonly rows: ReadonlyArray<readonly [string, ReadonlyArray<Record<string, SqlStorageValue>>]>;
}

/** The board's own tables, the platform's and SQLite's left out. */
const OWN = String.raw`name NOT LIKE '\_cf\_%' ESCAPE '\' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`;

/** Every table, index and trigger the object's SQLite holds of its own, with every row. */
const tablesIn = (state: DurableObjectState): Tables => {
	const sql = state.storage.sql;

	const schema = sql
		.exec<{ type: string; name: string; sql: string }>(
			`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND ${OWN} ORDER BY rowid`,
		)
		.toArray();

	return {
		schema: schema.map(({ type, sql: made }) => ({ type, sql: made })),
		rows: schema
			.filter(({ type }) => type === "table")
			.map(({ name }) => [name, sql.exec(`SELECT * FROM "${name}"`).toArray()] as const),
	};
};

/** Replaces everything the object's SQLite holds of its own with `tables`. */
const replaceIn = (state: DurableObjectState, tables: Tables) => {
	const sql = state.storage.sql;

	const own = sql
		.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${OWN}`)
		.toArray();

	for (const { name } of own) {
		sql.exec(`DROP TABLE "${name}"`);
	}

	for (const { sql: made } of tables.schema.filter(({ type }) => type === "table")) {
		sql.exec(made);
	}

	for (const [table, rows] of tables.rows) {
		for (const row of rows) {
			const columns = Object.keys(row);

			sql.exec(
				`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				...columns.map((column) => row[column] ?? null),
			);
		}
	}

	for (const { sql: made } of tables.schema.filter(({ type }) => type !== "table")) {
		sql.exec(made);
	}
};

/**
 * Moves the board `board` of `space` from `from`'s object to `to`'s, as a deploy of the other code
 * leaves it: every table, the migrations each code recorded included, copied whole into `to`'s
 * object, which is then evicted, so it starts again on what it was given, as a board does when newer
 * or older code first calls it.
 */
export const moveBoard = (space: string, board: string, from: Code, to: Code) =>
	Effect.promise(async () => {
		const tables = await runInDurableObject(objectOf(from, space, board), (_object, state) =>
			tablesIn(state),
		);

		await runInDurableObject(objectOf(to, space, board), (_object, state) => {
			replaceIn(state, tables);
		});

		await evictDurableObject(objectOf(to, space, board));
	});

/** The rows a query reads in `code`'s object for the board `board` of `space`. */
export const queryIn = (
	code: Code,
	space: string,
	board: string,
	sql: string,
	...bindings: Array<string | number>
) =>
	Effect.promise(() =>
		runInDurableObject(objectOf(code, space, board), (_object, state) =>
			state.storage.sql.exec(sql, ...bindings).toArray(),
		),
	);

/** A claim through 0.9.1's core, decoded by 0.9.1's schema. */
export const claim091 = (caller: MessagesCaller, input: ClaimInput) =>
	answered(core091().claim(caller, input), Claimed091);

/** A post or a reply through 0.9.1's core, decoded by 0.9.1's schema. */
export const post091 = (caller: MessagesCaller, input: PostInput) =>
	answered(core091().post(caller, input), Posted091);

/** A read through 0.9.1's core, decoded by 0.9.1's schema. */
export const read091 = (caller: MessagesCaller, input: ReadInput) =>
	answered(core091().read(caller, input), Page091);

/** A held wait through 0.9.1's core that answers at once with what it has, decoded by 0.9.1's schema. */
export const wait091 = (caller: MessagesCaller, input: WaitInput) =>
	answered(core091().wait(caller, input, recording(10_000, 10_000).wait), Page091);

/** A release through 0.9.1's core, decoded by 0.9.1's schema. */
export const release091 = (
	caller: MessagesCaller,
	input: Parameters<MessagesCore091["release"]>[1],
) => answered(core091().release(caller, input), Released091);
