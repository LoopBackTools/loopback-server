import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The two-week dependency-age rule, read from the workspace's own files: pnpm resolves no release
 * younger than two weeks, and a release let in younger is an exact version the lockfile holds, with
 * the day it was published and the day it is two weeks old, when it leaves the list; or one of our
 * own packages, which is kept by name.
 */

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

/** Two weeks, in the minutes pnpm counts a release's age in. */
const TWO_WEEKS = 20_160;

/**
 * Our own packages, kept out of the rule by name with no day: our scope, and the one package of ours
 * published without it. The only entries the list may hold that aren't an exact version.
 */
const OURS: ReadonlySet<string> = new Set(["@loopbacktools/*", "typespec-http-mcp"]);

/** Whether `spec` names one exact version, as `name@version` or `@scope/name@version`. */
const isVersion = (spec: string) => /^(?:@[^/@*\s]+\/)?[^@*\s]+@[^@*\s]+$/.test(spec);

/** An exclude: the version it names, and the comment on its line. */
interface Exclude {
	readonly spec: string;
	readonly comment: string | undefined;
}

/** An entry's line: a dash, then a version double-quoted, single-quoted or plain, and a comment. */
const ENTRY = /^\s*-\s+(?:"([^"\\]*)"|'([^']*)'|([^\s"'#]+))\s*(?:#\s*(.*))?$/;

/**
 * Every exclude `minimumReleaseAgeExclude` lists in `yaml`, read past every blank line and comment
 * line to the next setting. A line inside the list that isn't an entry this can read, or a list
 * written any other way than one entry a line, throws, so no entry is passed over unread.
 */
const excludesIn = (yaml: string): Array<Exclude> => {
	const lines = yaml.split("\n");
	const from = lines.findIndex((line) => line.startsWith("minimumReleaseAgeExclude:"));

	if (from === -1) {
		return [];
	}

	if (lines[from]?.trimEnd() !== "minimumReleaseAgeExclude:") {
		throw new Error(`minimumReleaseAgeExclude is written in a way this test can't read.`);
	}

	const found: Array<Exclude> = [];

	for (const line of lines.slice(from + 1)) {
		const text = line.trim();

		if (text === "" || text.startsWith("#")) {
			continue;
		}

		// The next setting.
		if (!/^[\s-]/.test(line)) {
			break;
		}

		const entry = ENTRY.exec(line);
		const spec = entry?.[1] ?? entry?.[2] ?? entry?.[3];

		if (entry === null || spec === undefined) {
			throw new Error(`minimumReleaseAgeExclude holds a line this test can't read: ${line}`);
		}

		found.push({ spec, comment: entry[4] });
	}

	return found;
};

/** Every package the lockfile holds, at each version it holds, as `name@version`. */
const lockedIn = (lockfile: string): ReadonlySet<string> => {
	const start = lockfile.indexOf("\npackages:\n");
	const end = lockfile.indexOf("\nsnapshots:\n");

	return new Set(
		Array.from(
			lockfile.slice(start, end).matchAll(/^ {2}'?((?:@[^/@'\s]+\/)?[^@'\s]+@[^':\s()]+)'?:$/gm),
			([, spec]) => spec ?? "",
		),
	);
};

/** Why a release is in the list: the day it was published, and the day it is two weeks old. */
const REASON = /^published (\d{4}-\d\d-\d\d), two weeks old on (\d{4}-\d\d-\d\d)$/;

const DAY = 24 * 60 * 60 * 1000;

describe("the two-week dependency-age rule", () => {
	it("reads every exclude, quoted either way or not, past blank and comment lines", () => {
		const yaml = [
			"minimumReleaseAgeExclude:",
			'  - "a@1.0.0" # first',
			"",
			"  # a comment between entries",
			"  - 'b@2.0.0' # second",
			"# a comment at the margin",
			"  - c@3.0.0",
			"- d@4.0.0 # at the key's own indent",
			"",
			"allowBuilds:",
			"  - e@5.0.0",
		].join("\n");

		expect(excludesIn(yaml)).toEqual([
			{ spec: "a@1.0.0", comment: "first" },
			{ spec: "b@2.0.0", comment: "second" },
			{ spec: "c@3.0.0", comment: undefined },
			{ spec: "d@4.0.0", comment: "at the key's own indent" },
		]);
		expect(() => excludesIn('minimumReleaseAgeExclude: ["a@1.0.0"]')).toThrow();
		expect(() => excludesIn("minimumReleaseAgeExclude:\n  -\n")).toThrow();
	});

	it("sets minimumReleaseAge and gives every exclude a reason", () => {
		const workspace = read("pnpm-workspace.yaml");
		expect(/^minimumReleaseAge: (\d+)$/m.exec(workspace)?.[1]).toBe(String(TWO_WEEKS));

		const excludes = excludesIn(workspace);
		expect(excludes.length).toBeGreaterThan(0);

		expect(
			excludes.map(({ spec }) => spec).filter((spec) => !isVersion(spec) && !OURS.has(spec)),
			"names and patterns that aren't ours",
		).toEqual([]);

		for (const { spec, comment } of excludes.filter((exclude) => isVersion(exclude.spec))) {
			const [, published, old] = REASON.exec(comment ?? "") ?? [];

			expect(
				(Date.parse(old ?? "") - Date.parse(published ?? "")) / DAY,
				`${spec} gives no reason, or dates that aren't two weeks apart`,
			).toBe(14);
		}
	});

	it("keeps no exclude past the day it is two weeks old, when the rule takes it as it is", () => {
		const today = new Date().toISOString().slice(0, 10);

		const past = excludesIn(read("pnpm-workspace.yaml")).flatMap(({ spec, comment }) => {
			const old = REASON.exec(comment ?? "")?.[2];

			return old !== undefined && old < today ? [`${spec} (two weeks old on ${old})`] : [];
		});

		expect(past).toEqual([]);
	});

	it("excludes only exact versions the lockfile holds, and our own packages where it holds them", () => {
		const locked = lockedIn(read("pnpm-lock.yaml"));
		expect(locked.size).toBeGreaterThan(100);

		const excludes = excludesIn(read("pnpm-workspace.yaml"));

		for (const { spec } of excludes.filter((exclude) => OURS.has(exclude.spec))) {
			const prefix = spec.endsWith("/*") ? spec.slice(0, -"*".length) : `${spec}@`;
			expect(
				[...locked].some((held) => held.startsWith(prefix)),
				`the lockfile holds nothing of ${spec}`,
			).toBe(true);
		}

		for (const { spec } of excludes.filter((exclude) => !OURS.has(exclude.spec))) {
			expect(locked.has(spec), `${spec} is no version the lockfile holds`).toBe(true);
		}
	});
});
