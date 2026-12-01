import { describe, expect, it } from "vitest";
import { departures, shipped, written } from "./migrations.ts";

/**
 * A store runs each migration once, the first time it starts on code that has it, and never again.
 * A migration changed after it shipped runs as changed only in stores made since, so old and new
 * stores would hold different schemas without a word; one renamed would run again under its new name
 * wherever its number was not yet passed. So each that has shipped is recorded with a digest of its
 * source (`migrations.shipped.json`, written by `pnpm freeze:migrations` as a release ships), and
 * stays as it was, in its place, by its name.
 */
describe("a store's migrations", () => {
	it("are written, and recorded as shipped", async () => {
		expect((await written()).length).toBeGreaterThan(0);
		expect((await shipped()).length).toBeGreaterThan(0);
	});

	it("keep every one that has shipped as it shipped, in its place and by its name", async () => {
		expect(departures(await written(), await shipped())).toEqual([]);
	});
});
