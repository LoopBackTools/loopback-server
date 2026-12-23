import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The docs say what the code does where the code can say it too: the paths a comment sends its
 * reader to are there, every entry point a package exports is listed wherever its entry points are,
 * and the edge's `Access` is described with every field it has. Each is read from the files
 * themselves, so a rename or a new export leaves no doc behind unseen.
 */

const root = join(import.meta.dirname, "..");

const read = (path: string) => readFileSync(join(root, path), "utf8");

/**
 * The source this repository writes: the packages, its scripts, what the packages' `pnpm generate`
 * shares, the import reader it shares, the record of the stores' shipped migrations, the rule that a
 * later revision only adds, the safe
 * messages' rule, and the stores' storage rule.
 */
const SOURCES = [
	"packages",
	"scripts",
	"tools/architecture",
	"tools/generate",
	"tools/migrations",
	"tools/revisions",
	"tools/safe-messages",
	"tools/storage",
	"oxlint.config.ts",
];

/**
 * What is installed, built or generated, which nothing here writes by hand: a folder of these names,
 * or a hidden one, as a test's tools or a local build leaves.
 */
const MADE = new Set(["node_modules", "dist", "generated"]);

/** A file whose comments are read: TypeScript, JavaScript and TypeSpec. */
const SOURCE = /\.(?:[cm]?[jt]sx?|tsp)$/;

/** Every source file at or under `path`, from the root, in order, leaving out what is made. */
const sourcesIn = (path: string): Array<string> => {
	if (SOURCE.test(path)) {
		return [path];
	}

	return readdirSync(join(root, path), { withFileTypes: true })
		.flatMap((entry) => {
			const file = `${path}/${entry.name}`;

			if (entry.isDirectory()) {
				return MADE.has(entry.name) || entry.name.startsWith(".") ? [] : sourcesIn(file);
			}

			return entry.isFile() && SOURCE.test(entry.name) ? [file] : [];
		})
		.toSorted();
};

/**
 * A source file's comments, a line each: each line comment, and every line of a block comment. The
 * formatter puts every comment here on lines of its own, so a comment begins at the start of a line.
 */
const commentsOf = (source: string): Array<string> => {
	const lines: Array<string> = [];
	let inBlock = false;

	for (const line of source.split("\n").map((text) => text.trim())) {
		if (inBlock || line.startsWith("/*")) {
			lines.push(line);
			inBlock = !line.includes("*/");
		} else if (line.startsWith("//")) {
			lines.push(line);
		}
	}

	return lines;
};

/**
 * A doc a comment names, from the root. One it gives as an example, "such as `docs/plan.md`", as a
 * field's description does for a note's file, names no doc of ours.
 */
const DOC = /(?<!such as `?)\bdocs\/[\w./-]*?\.md\b/g;

/** The names a package's `exports` gives, as an importer writes them. */
const entryPointsOf = (folder: string) => {
	const manifest: { readonly name: string; readonly exports: Readonly<Record<string, string>> } =
		JSON.parse(read(`${folder}/package.json`));

	return Object.keys(manifest.exports).map((key) =>
		key === "." ? manifest.name : `${manifest.name}${key.slice(1)}`,
	);
};

/**
 * The architecture's section on the server's entry points, from its heading to the next, and how
 * many its heading says there are.
 */
const entryPointsSection = () => {
	const markdown = read("docs/architecture.md");
	const heading = /^## The (\w+) entry points of `server`$/m.exec(markdown);

	if (heading === null) {
		throw new Error("docs/architecture.md has no section on the server's entry points.");
	}

	const end = markdown.indexOf("\n## ", heading.index + 1);

	return {
		count: heading[1],
		section: markdown.slice(heading.index, end === -1 ? undefined : end),
	};
};

/** Each entry point a markdown table lists in its first column, in order. */
const tabledIn = (markdown: string, prefix: string) =>
	[...markdown.matchAll(/^\| `([^`]+)` +\|/gm)].flatMap(([, name]) =>
		name !== undefined && name.startsWith(prefix) ? [name] : [],
	);

/** How many, in the words a heading or a sentence counts in. */
const COUNTS = ["none", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const SERVER = entryPointsOf("packages/server");

/** How many entry points the server has, in words. */
const serverCount = COUNTS[SERVER.length] ?? String(SERVER.length);

describe("the paths a comment names", () => {
	const named = SOURCES.flatMap(sourcesIn).flatMap((file) =>
		commentsOf(read(file)).flatMap((line) =>
			[...line.matchAll(DOC)].map(([path]) => ({ file, path })),
		),
	);

	it("reads comments from the source", () => {
		// A reader that found none would pass any path.
		expect(named.length).toBeGreaterThan(30);
	});

	it("are each a doc that is there", () => {
		expect(named.filter(({ path }) => !existsSync(join(root, path)))).toEqual([]);
	});
});

describe("the server's entry points", () => {
	it("are what the architecture's table lists, and as many as its heading says", () => {
		const { count, section } = entryPointsSection();

		expect(tabledIn(section, "@loopbacktools/server").toSorted()).toEqual(SERVER.toSorted());
		expect(count).toBe(serverCount);
	});

	it("are what the server's README lists, and as many as it says", () => {
		const readme = read("packages/server/README.md");

		expect(tabledIn(readme, "@loopbacktools/server").toSorted()).toEqual(SERVER.toSorted());
		expect(readme).toContain(`in ${serverCount} entry points:`);
	});

	it("are each named in the repository's README", () => {
		const row = read("README.md")
			.split("\n")
			.find((line) => line.startsWith("| [`@loopbacktools/server`]"));

		for (const entry of SERVER) {
			expect(row, entry).toContain(`(\`${entry.slice("@loopbacktools/server".length)}\`)`);
		}
	});
});

/** The names a line of `export { ... } from "@loopbacktools/server/core"` exports, in order. */
const coreWorkerOf = (text: string) =>
	(/export \{ ([\w, ]+) \} from "@loopbacktools\/server\/core"/.exec(text)?.[1] ?? "")
		.split(", ")
		.filter((name) => name !== "");

describe("the core Worker the server's README writes", () => {
	it("exports every class the core's own entry point says a core Worker exports, and declares each Durable Object", () => {
		const readme = read("packages/server/README.md");
		const index = read("packages/server/src/core/index.ts");
		const exported = coreWorkerOf(readme);
		const objects = exported.filter((name) => name !== "Core");

		expect(exported.toSorted()).toEqual(coreWorkerOf(index).toSorted());
		expect(exported).toContain("Room");

		for (const name of exported) {
			expect(index, name).toMatch(new RegExp(`^export \\{[^}]*\\b${name}\\b[^}]*\\}`, "m"));
		}

		const declared = /Declare ((?:`\w+`(?:, | and )?)+) as SQLite Durable Objects/.exec(
			readme.replaceAll(/\s+/g, " "),
		)?.[1];

		const named = [...(declared ?? "").matchAll(/`(\w+)`/g)].flatMap(([, name]) =>
			name === undefined ? [] : [name],
		);

		expect(named.toSorted()).toEqual(objects.toSorted());
	});
});

describe("Messages' entry points", () => {
	const MESSAGES = entryPointsOf("packages/messages");

	it("are what its README's table lists", () => {
		expect(
			tabledIn(read("packages/messages/README.md"), "@loopbacktools/messages").toSorted(),
		).toEqual(MESSAGES.toSorted());
	});

	it("are what its design's table lists", () => {
		const section = /^## The package$[\s\S]*?(?=^## )/m.exec(read("docs/messages.md"))?.[0] ?? "";

		expect(tabledIn(section, "@loopbacktools/messages").toSorted()).toEqual(MESSAGES.toSorted());
	});

	it("are each named in the repository's README", () => {
		const row = read("README.md")
			.split("\n")
			.find((line) => line.startsWith("| [`@loopbacktools/messages`]"));

		for (const entry of MESSAGES) {
			expect(row, entry).toContain(`(\`${entry.slice("@loopbacktools/messages".length)}\`)`);
		}
	});
});

describe("Connect's entry points", () => {
	const CONNECT = entryPointsOf("packages/connect");

	it.each(["packages/connect/README.md", "docs/connect.md"])("are what %s lists", (file) => {
		expect(tabledIn(read(file), "@loopbacktools/connect").toSorted()).toEqual(CONNECT.toSorted());
	});

	it("are each named in the repository's README", () => {
		const row = read("README.md")
			.split("\n")
			.find((line) => line.startsWith("| [`@loopbacktools/connect`]"));

		for (const entry of CONNECT) {
			expect(row, entry).toContain(`(\`${entry.slice("@loopbacktools/connect".length)}\`)`);
		}
	});
});

describe("the callers Connect's page writes", () => {
	it("are the tested ones, line for line, but for what a comment says", () => {
		const page = readFileSync(join(root, "docs/connect.md"), "utf8");
		const [, written] = /```ts\n(const callersOf =\n.*?)```/s.exec(page) ?? [];
		const source = readFileSync(join(root, "packages/connect/dev/callers.ts"), "utf8");

		const tested = source
			.slice(source.indexOf("export const callersOf"))
			.replace("export ", "")
			.replaceAll(/^\s*\/\/.*\n/gm, "");

		expect(written).toBe(tested);
	});
});

describe("the contract's entry points", () => {
	it("are each named in its README", () => {
		const readme = read("packages/contract/README.md");

		for (const entry of entryPointsOf("packages/contract")) {
			expect(readme, entry).toContain(`- \`${entry}\`:`);
		}
	});
});

describe("the edge's Access", () => {
	it("is described with every field it has", () => {
		const declared = /export interface Access \{([^}]*)\}/.exec(
			read("packages/server/src/edge/ports.ts"),
		)?.[1];

		const fields = [...(declared ?? "").matchAll(/^\s*readonly (\w+)\??:/gm)].map(
			([, field]) => field,
		);

		const described = /`Admitted` holds the `access` \(([^)]*)\)/.exec(
			read("docs/architecture.md").replaceAll(/\s+/g, " "),
		)?.[1];

		expect(fields.length).toBeGreaterThan(0);
		expect([...(described ?? "").matchAll(/`(\w+)`/g)].map(([, field]) => field)).toEqual(fields);
	});
});
