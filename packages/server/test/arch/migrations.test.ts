import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departures, shipped, written } from "../../../../tools/migrations/migrations.ts";
import type { Store } from "../../../../tools/migrations/migrations.ts";

/**
 * A store runs each migration once, the first time it starts on code that has it, and never again.
 * A migration changed after it shipped runs as changed only in stores made since, so old and new
 * stores would hold different schemas without a word; one renamed would run again under its new name
 * wherever its number was not yet passed. So each that has shipped is recorded with a digest of its
 * source (`migrations.shipped.json`, written by `pnpm freeze:migrations` in the commit that adds
 * it), and
 * stays as it was, in its place, by its name, as tools/migrations reads them.
 */

/** The server's store: its migrations, and the record of those that shipped. */
const STORE: Store = {
	migrations: join(import.meta.dirname, "..", "..", "src", "core", "space", "migrations.ts"),
	shipped: join(import.meta.dirname, "migrations.shipped.json"),
};

describe("a store's migrations", () => {
	it("are written, and recorded as shipped", async () => {
		expect((await written(STORE)).length).toBeGreaterThan(0);
		expect((await shipped(STORE)).length).toBeGreaterThan(0);
	});

	it("keep every one that has shipped as it shipped, in its place and by its name", async () => {
		expect(departures(await written(STORE), await shipped(STORE))).toEqual([]);
	});
});
