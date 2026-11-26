import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../../src/core/space/migrations.ts";

/**
 * Effect's migrator runs a store's migrations newer than the newest it has recorded, by number, and
 * skips any at or below it: a branch whose migration takes a number another release has gone past
 * would never run it, and a store reading its column would fail every read. So the numbers run from
 * 1 with no gap, and a branch missing one fails here.
 */
describe("a store's migrations", () => {
	it("are numbered from 1 with no gap, each once", () => {
		const numbers = Object.keys(MIGRATIONS).map((name) => Number(/^(\d+)_/.exec(name)?.[1]));
		expect(numbers.every(Number.isSafeInteger)).toBe(true);
		expect(numbers).toEqual(numbers.map((_, index) => index + 1));
	});
});
