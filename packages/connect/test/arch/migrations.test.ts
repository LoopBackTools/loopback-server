import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departures, shipped, written } from "../../../../tools/migrations/migrations.ts";
import { OPEN_REVISION } from "../../scripts/open-revision.ts";

/**
 * The store's migrations, held as they shipped (tools/migrations). Each runs once in a store, so one
 * that has shipped never changes. `pnpm freeze:migrations` records them, in the commit that releases
 * them first, and until Connect's first release none is.
 */
const STORE = {
	migrations: join(import.meta.dirname, "../../src/store/migrations.ts"),
	shipped: join(import.meta.dirname, "migrations.shipped.json"),
};

describe("the store's migrations", () => {
	it("are written, and recorded once Connect's first revision is released", async () => {
		expect((await written(STORE)).length).toBeGreaterThan(0);
		expect((await shipped(STORE)).length > 0).toBe(OPEN_REVISION !== 1);
	});

	it("keep every one that has shipped as it shipped, in its place and by its name", async () => {
		expect(departures(await written(STORE), await shipped(STORE))).toEqual([]);
	});
});
