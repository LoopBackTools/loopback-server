import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";

/**
 * A store's migrations as they are written, each by its name and a digest of its source: its text,
 * without its comments, with each run of white space read as one space, so a comment or a reflow
 * leaves its digest as it was, and a change to what it runs doesn't. What a migration calls from
 * outside its own entry (a constant or a helper above `MIGRATIONS`) is not in its digest.
 */
export interface Written {
	readonly name: string;
	readonly digest: string;
}

/** The file the migrations are written in. */
export const MIGRATIONS_FILE = join(
	import.meta.dirname,
	"..",
	"..",
	"src",
	"core",
	"space",
	"migrations.ts",
);

/** The record of every migration that has shipped, by name, with its digest when it shipped. */
export const SHIPPED_FILE = join(import.meta.dirname, "migrations.shipped.json");

/** Where an entry of `MIGRATIONS` starts: its name, quoted, at the object's own indent. */
const ENTRY = /^\t"(\d{4}_[a-z0-9_]+)": /gmu;

/** The text of a migration, read for its digest: without comments, and with white space as one space. */
const normal = (text: string) =>
	text
		.replaceAll(/\/\*[\s\S]*?\*\//gu, "")
		.replaceAll(/(^|\s)\/\/.*$/gmu, "$1")
		.replaceAll(/\s+/gu, " ")
		.trim();

/** Each migration in `source`, in its order there. */
export const writtenIn = (source: string): ReadonlyArray<Written> => {
	const start = source.indexOf("export const MIGRATIONS = {");
	const end = source.indexOf("\n};\n", start);

	if (start === -1 || end === -1) {
		throw new Error(`${MIGRATIONS_FILE} declares no MIGRATIONS object`);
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

/** The migrations as they are written now. */
export const written = async () => writtenIn(await readFile(MIGRATIONS_FILE, "utf8"));

/** The record of what shipped: each migration's name, and its digest. */
const Shipped = Schema.Record(Schema.String, Schema.String);

/** The migrations that have shipped, as they were recorded, in order. */
export const shipped = async (): Promise<ReadonlyArray<Written>> => {
	const record = Schema.decodeUnknownSync(Shipped)(
		JSON.parse(await readFile(SHIPPED_FILE, "utf8")),
	);

	return Object.entries(record).map(([name, digest]) => ({ name, digest }));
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
