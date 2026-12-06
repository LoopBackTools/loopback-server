import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/**
 * A store's migrations, held as they shipped. A store runs each migration once, the first time it
 * starts on code that has it, and never again. A migration changed after it shipped runs as changed
 * only in stores made since, so old and new stores would hold different schemas without a word; one
 * renamed would run again under its new name wherever its number was not yet passed. So each that has
 * shipped is recorded with a digest of its source, in a JSON file beside the package's architecture
 * tests (`freeze.ts` writes it as a release ships), and a test holds it as it was, in its place, by
 * its name.
 *
 * Every package of the line whose stores migrate shares this, the server's and Messages': each one's
 * architecture tests import it, and its `pnpm freeze:migrations` runs `freeze.ts`. It imports only
 * Node's own modules, since no package of the workspace resolves from here.
 */

/**
 * A migration as it is written, by its name and a digest of its source: its text, without its
 * comments, with each run of white space read as one space, so a comment or a reflow leaves its digest
 * as it was, and a change to what it runs doesn't. What a migration calls from outside its own entry
 * (a constant or a helper above `MIGRATIONS`) is not in its digest.
 */
export interface Written {
	readonly name: string;
	readonly digest: string;
}

/**
 * A store's migrations, as a package names them: the file that declares its `MIGRATIONS`, and the
 * record of those that have shipped.
 */
export interface Store {
	readonly migrations: string;
	readonly shipped: string;
}

/** Where an entry of `MIGRATIONS` starts: its name, quoted, at the object's own indent. */
const ENTRY = /^\t"(\d{4}_[a-z0-9_]+)": /gmu;

/** The text of a migration, read for its digest: without comments, and with white space as one space. */
const normal = (text: string) =>
	text
		.replaceAll(/\/\*[\s\S]*?\*\//gu, "")
		.replaceAll(/(^|\s)\/\/.*$/gmu, "$1")
		.replaceAll(/\s+/gu, " ")
		.trim();

/** Each migration in `source`, the text of `file`, in its order there. */
export const writtenIn = (source: string, file: string): ReadonlyArray<Written> => {
	const start = source.indexOf("export const MIGRATIONS = {");
	const end = source.indexOf("\n};\n", start);

	if (start === -1 || end === -1) {
		throw new Error(`${file} declares no MIGRATIONS object`);
	}

	const body = source.slice(start, end);
	const starts = [...body.matchAll(ENTRY)];

	return starts.map((match, index) => ({
		name: match[1] ?? "",
		digest: createHash("sha256")
			.update(normal(body.slice(match.index, starts[index + 1]?.index ?? body.length)))
			.digest("hex"),
	}));
};

/** A store's migrations as they are written now. */
export const written = async ({ migrations }: Store) =>
	writtenIn(await readFile(migrations, "utf8"), migrations);

/**
 * A store's migrations that have shipped, as they were recorded, in order: a JSON object of each
 * one's name to its digest, read only as `recordOf` writes one. A record that is anything else, which
 * written again would not be the same text, is refused, naming its file.
 */
export const shipped = async ({ shipped: file }: Store): Promise<ReadonlyArray<Written>> => {
	const text = await readFile(file, "utf8");
	// SAFETY: read as `recordOf` writes a record, an object of names to digests, and checked just below
	// by writing it again: anything else, an array, a digest that is no string, reads back as other text.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no package resolves from here to parse it with, and the check below refuses what isn't one
	const record = JSON.parse(text) as Readonly<Record<string, string>>;
	const then = Object.entries(record).map(([name, digest]) => ({ name, digest }));

	if (recordOf(then) !== text) {
		throw new Error(`${file} is no record of migrations as freeze.ts writes one`);
	}

	return then;
};

/**
 * Each way the migrations written now differ from those that shipped, as `"<name>: <how>"`: one
 * missing, out of its place, or changed. Migrations past the last that shipped are new, and free.
 */
export const departures = (now: ReadonlyArray<Written>, then: ReadonlyArray<Written>) =>
	then.flatMap(({ name, digest }, index) => {
		const there = now[index];

		if (there === undefined) {
			return [`${name}: missing`];
		}

		if (there.name !== name) {
			return [`${name}: shipped in place ${index + 1}, where ${there.name} is now`];
		}

		return there.digest === digest ? [] : [`${name}: changed since it shipped`];
	});

/** The record of `now` as shipped, as `freeze.ts` writes it. */
export const recordOf = (now: ReadonlyArray<Written>): string =>
	`${JSON.stringify(Object.fromEntries(now.map(({ name, digest }) => [name, digest])), null, "\t")}\n`;
