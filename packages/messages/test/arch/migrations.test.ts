import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departures, shipped, written } from "../../../../tools/migrations/migrations.ts";
import type { Store } from "../../../../tools/migrations/migrations.ts";

/**
 * Messages' stores' migrations, frozen as the server's store's are (tools/migrations): a board's and
 * a workspace's directory's. Each runs once, the first time a store starts on code that has it, so
 * each that has shipped is recorded with a digest of its source (`migrations.board.shipped.json` and
 * `migrations.directory.shipped.json`, written by `pnpm freeze:migrations` in the commit that adds
 * each), and
 * stays as it was, in its place, by its name.
 */

/** The package's source folder, from here. */
const src = join(import.meta.dirname, "..", "..", "src");

const STORES = {
	board: {
		migrations: join(src, "core", "board", "migrations.ts"),
		shipped: join(import.meta.dirname, "migrations.board.shipped.json"),
	},
	directory: {
		migrations: join(src, "core", "directory.ts"),
		shipped: join(import.meta.dirname, "migrations.directory.shipped.json"),
	},
} satisfies Readonly<Record<string, Store>>;

describe.each(Object.entries(STORES))("the %s's migrations", (_, store) => {
	it("are written, and recorded as shipped", async () => {
		expect((await written(store)).length).toBeGreaterThan(0);
		expect((await shipped(store)).length).toBeGreaterThan(0);
	});

	it("keep every one that has shipped as it shipped, in its place and by its name", async () => {
		expect(departures(await written(store), await shipped(store))).toEqual([]);
	});
});
