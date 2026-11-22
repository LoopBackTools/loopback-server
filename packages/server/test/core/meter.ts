// The harness's row meter, lifted into the test suite (test-only): it wraps `sql.exec` on a
// store's own `SqlStorage` and keeps every cursor, so a test can read the rows a call was billed.
import { UNSHARED } from "@loopbacktools/contract";
import type { Audience } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import type { MeteredPerson, MeteredSpace } from "./worker.ts";

/** A store whose SQL is metered: the workspace's, or a person's. */
type Metered = MeteredSpace | MeteredPerson;

/** One SQL statement an object ran, and the rows it was billed. */
export interface MeterLine {
	readonly sql: string;
	readonly bindings: ReadonlyArray<unknown>;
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
	#cursors: Array<{
		sql: string;
		bindings: Array<unknown>;
		cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
	}> = [];

	constructor(sql: SqlStorage) {
		const exec = sql.exec.bind<SqlStorage["exec"]>(sql);
		this.exec = exec;
		Object.assign(sql, {
			exec: (query: string, ...bindings: Array<SqlStorageValue>) => {
				const cursor = exec(query, ...bindings);
				this.#cursors.push({ sql: query, bindings, cursor });

				return cursor;
			},
		});
	}

	/** Every statement run since the last take, with its billed rows. */
	take(): Array<MeterLine> {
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
export const rowsDuring = async <A>(
	stub: DurableObjectStub<MeteredSpace> | DurableObjectStub<MeteredPerson>,
	action: () => Promise<A>,
): Promise<{ rowsRead: number; rowsWritten: number; lines: Array<MeterLine> }> => {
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
	questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
});

/** Whose agent raised what `populate` writes: someone, as every ask names, whom no test reads it as. */
const RAISED_BY = JSON.stringify({ id: "populated" });

/** An ask `populate` wrote: its id, and when it opened and, if closed, closed. */
export interface Populated {
	readonly id: string;
	readonly createdAt: string;
	readonly closedAt: string | null;
}

/**
 * Fills a store, of either kind, metered or not, with `open` open and `closed` closed questions,
 * unmetered: each is a row of its own a minute after the last, the closed ones older than the open,
 * shared with `audience` when given, and with no one otherwise. The store's schema is applied before any callback runs, as its
 * constructor holds requests until then. Answers what it wrote, oldest first.
 */
export const populate = async (
	stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>,
	{ open, closed, audience }: { open: number; closed: number; audience?: Audience | undefined },
): Promise<ReadonlyArray<Populated>> => {
	const base = Date.now() - (open + closed + 1) * 60_000;

	return runInDurableObject(stub, (object, state) => {
		// A metered store's own SQL counts what runs through it; this goes round it.
		const exec =
			// SAFETY: a metered store has a meter, and any other store none, which is read as such.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the store is read for a meter where it has one: telling a metered one apart would take a class check, or one of its own that adds a refusal no test makes today
			(object as Partial<Metered>).meter?.exec ?? state.storage.sql.exec.bind(state.storage.sql);

		const written: Array<Populated> = [];

		const insert = (index: number, isClosed: boolean) => {
			const id = crypto.randomUUID();
			const created = new Date(base + index * 60_000).toISOString();
			const closedAt = isClosed ? new Date(base + index * 60_000 + 30_000).toISOString() : null;
			exec(
				`INSERT INTO asks (id, kind, key, status, prompt, raised_by, audience, created_at,
					updated_at, closed_at, revision, state, sort_at)
				 VALUES (?, 'question', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				id,
				crypto.randomUUID(),
				isClosed ? "closed" : "awaiting_human",
				PROMPT,
				RAISED_BY,
				JSON.stringify(audience ?? UNSHARED),
				created,
				closedAt ?? created,
				closedAt,
				REVISION,
				isClosed ? 1 : 0,
				Date.parse(closedAt ?? created),
			);
			written.push({ id, createdAt: created, closedAt });
		};

		state.storage.transactionSync(() => {
			for (let index = 0; index < closed; index += 1) {
				insert(index, true);
			}

			for (let index = 0; index < open; index += 1) {
				insert(closed + index, false);
			}
		});

		return written;
	});
};
