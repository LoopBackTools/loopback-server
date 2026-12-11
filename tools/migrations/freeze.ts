/**
 * Records a package's stores' migrations as shipped, in the commit that adds each, as the line's test
 * holds (`scripts/server-line.test.ts`): in each store's record, each migration written past the last
 * recorded is added, with its digest (`migrations.ts`). It refuses,
 * writing nothing for any store, if one already recorded is missing, out of place or changed in any
 * of them, since that one has shipped.
 *
 * Each package whose stores migrate runs it as its `pnpm freeze:migrations`, from its own folder, as
 * `node ../../tools/migrations/freeze.ts <migrations> <shipped> ...`: for each store, the file that
 * declares its `MIGRATIONS` and its record, each from the package's folder.
 */
import { writeFileSync } from "node:fs";
import { departures, recordOf, shipped, storesNamed, written } from "./migrations.ts";

/** The package's folder, where pnpm runs each of its scripts. */
const root = process.cwd();

const stores = storesNamed(root, process.argv.slice(2));

const recorded = await Promise.all(
	stores.map(async (store) => ({ store, now: await written(store), before: await shipped(store) })),
);

const refused = recorded.flatMap(({ store, now, before }) =>
	departures(now, before).map((departure) => `${store.migrations}, ${departure}`),
);

if (refused.length > 0) {
	throw new Error(`Refusing to record the migrations: ${refused.join("; ")}`);
}

for (const { store, now } of recorded) {
	writeFileSync(store.shipped, recordOf(now));
}
