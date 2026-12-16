/**
 * A board's whole SQLite, read out of one Durable Object and put into another, as the tests that run an
 * older release beside this code move a board between the two codes' objects (test/core-091/stores.ts,
 * test/core-0114/stores.ts).
 */

/** Everything a board's SQLite holds of its own: each table's, index's and trigger's SQL, and every row. */
interface Tables {
	readonly schema: ReadonlyArray<{ readonly type: string; readonly sql: string }>;
	readonly rows: ReadonlyArray<readonly [string, ReadonlyArray<Record<string, SqlStorageValue>>]>;
}

/** The board's own tables, the platform's and SQLite's left out. */
const OWN = String.raw`name NOT LIKE '\_cf\_%' ESCAPE '\' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`;

/** Every table, index and trigger the object's SQLite holds of its own, with every row. */
export const tablesIn = (state: DurableObjectState): Tables => {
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
export const replaceIn = (state: DurableObjectState, tables: Tables) => {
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
