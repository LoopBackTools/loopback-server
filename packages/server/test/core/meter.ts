// The harness's row meter, lifted into the test suite (test-only): it wraps `sql.exec` on a
// store's own `SqlStorage` and keeps every cursor, so a test can read the rows a call was billed.
import { REVISION } from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import type { MeteredPerson, MeteredSpace } from "./worker.ts";

/** A store whose SQL is metered: the workspace's, or a person's. */
type Metered = MeteredSpace | MeteredPerson;

/** One SQL statement an object ran, and the rows it was billed. */
export interface MeterLine {
	readonly sql: string;
	readonly bindings: readonly unknown[];
	readonly rowsRead: number;
	readonly rowsWritten: number;
}

/**
 * Wraps `sql.exec` on the object's own `SqlStorage`, the one its SQL client captures, keeping every
 * cursor it returns. `take()` reads each cursor's `rowsRead` and `rowsWritten` once the statement
 * has been consumed.
 */
export class Meter {
	/** The unwrapped `exec`: what runs without being counted. */
	readonly exec: SqlStorage["exec"];
	#cursors: {
		sql: string;
		bindings: unknown[];
		cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
	}[] = [];

	constructor(sql: SqlStorage) {
		const exec = sql.exec.bind(sql) as SqlStorage["exec"];
		this.exec = exec;
		(sql as { exec: unknown }).exec = (query: string, ...bindings: unknown[]) => {
			const cursor = exec(query, ...(bindings as SqlStorageValue[]));
			this.#cursors.push({ sql: query, bindings, cursor });
			return cursor;
		};
	}

	/** Every statement run since the last take, with its billed rows. */
	take(): MeterLine[] {
		const lines = this.#cursors.map(({ sql, bindings, cursor }) => ({
			sql,
			bindings,
			rowsRead: cursor.rowsRead,
			rowsWritten: cursor.rowsWritten,
		}));
		this.#cursors = [];
		return lines;
	}
}

/** The rows `action` was billed on `stub`, and the statements behind them. */
export const rowsDuring = async (
	stub: DurableObjectStub<MeteredSpace> | DurableObjectStub<MeteredPerson>,
	action: () => Promise<unknown>,
): Promise<{ rowsRead: number; rowsWritten: number; lines: MeterLine[] }> => {
	await runInDurableObject(stub, (object: Metered) => void object.meter.take());
	await action();
	const lines = await runInDurableObject(stub, (object: Metered) => object.meter.take());
	return {
		rowsRead: lines.reduce((n, line) => n + line.rowsRead, 0),
		rowsWritten: lines.reduce((n, line) => n + line.rowsWritten, 0),
		lines,
	};
};

const PROMPT = JSON.stringify({
	question: "Which?",
	options: [{ label: "A" }, { label: "B" }],
	multiple: false,
});

/**
 * Fills a store with `open` open and `closed` closed questions, unmetered: each is a row of its own
 * a minute after the last, the closed ones older than the open. The store's schema is applied
 * before any callback runs, as its constructor holds requests until then.
 */
export const populate = async (
	stub: DurableObjectStub<MeteredSpace> | DurableObjectStub<MeteredPerson>,
	{ open, closed }: { open: number; closed: number },
) => {
	const base = Date.now() - (open + closed + 1) * 60_000;
	await runInDurableObject(stub, (object: Metered, state) => {
		state.storage.transactionSync(() => {
			const insert = (index: number, isClosed: boolean) => {
				const created = new Date(base + index * 60_000).toISOString();
				const closedAt = isClosed ? new Date(base + index * 60_000 + 30_000).toISOString() : null;
				object.meter.exec(
					`INSERT INTO asks (id, kind, key, status, prompt, created_at, updated_at, closed_at,
						revision, state, sort_at)
					 VALUES (?, 'question', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					crypto.randomUUID(),
					crypto.randomUUID(),
					isClosed ? "closed" : "awaiting_human",
					PROMPT,
					created,
					closedAt ?? created,
					closedAt,
					REVISION,
					isClosed ? 1 : 0,
					Date.parse(closedAt ?? created),
				);
			};
			for (let index = 0; index < closed; index += 1) insert(index, true);
			for (let index = 0; index < open; index += 1) insert(closed + index, false);
		});
	});
};
