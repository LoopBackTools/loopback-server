/**
 * Records the store's migrations as shipped (`test/arch/migrations.shipped.json`), as a release
 * ships: each one written past the last recorded is added, with its digest. It refuses, writing
 * nothing, if one already recorded is missing, out of place or changed, since that one has shipped.
 * Run by `pnpm freeze:migrations`.
 */
import { writeFileSync } from "node:fs";
import { departures, SHIPPED_FILE, shipped, written } from "../test/arch/migrations.ts";

const now = await written();
const then = await shipped();
const refused = departures(now, then);

if (refused.length > 0) {
	throw new Error(`Refusing to record the migrations: ${refused.join("; ")}`);
}

writeFileSync(
	SHIPPED_FILE,
	`${JSON.stringify(Object.fromEntries(now.map(({ name, digest }) => [name, digest])), null, "\t")}\n`,
);
