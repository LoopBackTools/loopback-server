/**
 * Records a package's stores' migrations as shipped, as a release ships: in each store's record, each
 * migration written past the last recorded is added, with its digest (`migrations.ts`). It refuses,
 * writing nothing for any store, if one already recorded is missing, out of place or changed in any
 * of them, since that one has shipped.
 *
 * Each package whose stores migrate runs it as its `pnpm freeze:migrations`, from its own folder, as
 * `node ../../tools/migrations/freeze.ts <migrations> <shipped> ...`: for each store, the file that
 * declares its `MIGRATIONS` and its record, each from the package's folder.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { departures, recordOf, shipped, written } from "./migrations.ts";
import type { Store } from "./migrations.ts";

/** The package's folder, where pnpm runs each of its scripts. */
const root = process.cwd();

const named = process.argv.slice(2);

if (named.length === 0 || named.length % 2 !== 0) {
	throw new Error(
		"Name each store's migrations and its record of those shipped, in pairs: <migrations> <shipped> ...",
	);
}

const stores: ReadonlyArray<Store> = named.flatMap((migrations, index) =>
	index % 2 === 0
		? [{ migrations: join(root, migrations), shipped: join(root, named[index + 1] ?? "") }]
		: [],
);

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
