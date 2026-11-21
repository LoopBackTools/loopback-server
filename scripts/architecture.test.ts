import { readdir, readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { init, parse } from "es-module-lexer";
import { describe, expect, it } from "vitest";

/**
 * Every dependency in the workspace points inward, towards the contract:
 *
 *     server/core     →  contract, server/log
 *     server/rpc.ts   →  contract
 *     server/edge     →  contract, server/rpc.ts, server/log
 *     server/log      →  nothing of the workspace
 *     server/release  →  Node's own modules, and semver once it has verified it
 *     client          →  contract
 *
 * The core and the edge in front of it are the build every deployment shares, and a deployment
 * differs only in the ports it hands the edge. The edge reaches the core only through `rpc.ts`, as
 * an edge Worker reaches a core Worker, and the core knows nothing of the edge or a release. Both
 * write their lines through `log/`.
 * `release/` checks a deployment's install, so it depends on as little of that install as it can:
 * Node, and semver to read the ranges one release line declares for another. `log/` is the line the
 * core, the edge and every deployment write, so it depends on none of them.
 * These rules read each part's source; tests may import what they test. The core's own rules, inside
 * it, are in packages/server/test/arch.
 */

const root = resolve(import.meta.dirname, "..");

/** Modules by the part of the workspace they're in or for: what each may or may not import. */
interface Reach {
	readonly [part: string]: ReadonlyArray<string>;
}

/** Each part of the workspace, by the folder or file its source is in, and the workspace modules it may import. */
const ALLOWED: Reach = {
	"packages/contract/src": [],
	"packages/server/src/core": ["@loopbacktools/contract"],
	"packages/server/src/rpc.ts": ["@loopbacktools/contract"],
	// The edge reaches the core only through `rpc.ts`, and carries no other workspace module.
	"packages/server/src/edge": ["@loopbacktools/contract"],
	"packages/server/src/log": [],
	"packages/client/src": ["@loopbacktools/contract"],
};

/**
 * Where each part's relative imports may lead: inside its own package. A part's package is the first
 * two segments of its path.
 */
const packageOf = (part: string) => part.split("/").slice(0, 2).join("/");

/**
 * Relative imports that are refused inside `packages/server/src`, as the folder a file is in and the
 * folders it may not reach. Each part named here must exist and hold code, so none passes by matching
 * nothing.
 */
const SERVER_SRC = "packages/server/src";

const FORBIDDEN_REACH: Reach = {
	[`${SERVER_SRC}/core`]: [`${SERVER_SRC}/edge`, `${SERVER_SRC}/release`],
};

/**
 * An allowlist for the parts that may reach only a few places: every relative import from the folder
 * must resolve inside it, or to one of the entries here (a file, or a folder and what is in it). The
 * edge reaches the core through `rpc.ts` alone, so no other part of the package, tests included, and
 * no part added later, is open to it. A part that needs one more adds that entry here.
 */
const ALLOWED_REACH: Reach = {
	// Not the package's manifest: the version is generated into `log/`, so no package.json ships. The
	// line's helper, which the edge writes through, and which names that version.
	[`${SERVER_SRC}/edge`]: [`${SERVER_SRC}/rpc.ts`, `${SERVER_SRC}/log`],
	[`${SERVER_SRC}/log`]: [],
	[`${SERVER_SRC}/release`]: [],
};

/**
 * The parts that import nothing but Node's own modules (`node:*`) and their own files, and the
 * packages named for them only with `import()`, which they call once they have verified the package.
 * The release check reads a deployment's install: a package it imported first could be the one that
 * drifted, and the check would run it to find out. It needs semver to match a version to a range, so
 * it holds the semver it would load to the server line's tested version and contents, then loads it.
 * A module named only at run time is refused, since no rule can read which it is.
 */
const NODE_AND: Reach = {
	[`${SERVER_SRC}/release`]: ["semver"],
};

/** Every relative import in `folder` that resolves outside it and outside `allowed`, as `"<file> imports <specifier>"`. */
const strays = async (folder: string, allowed: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await filesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const specifier of await importsOf(file)) {
			if (!specifier.startsWith(".")) {
				continue;
			}

			const target = relative(root, resolve(root, dirname(file), specifier));

			const inside = [folder, ...allowed].some(
				(to) => target === to || target.startsWith(`${to}/`),
			);

			if (!inside) {
				found.push(`${file} imports ${specifier}`);
			}
		}
	}

	return found;
};

/**
 * Whether `specifier` is one of `allowed`: the module itself, or one of its subpaths, except that a
 * module ending in a subpath allows only that subpath. `@loopbacktools/contract` allows
 * `@loopbacktools/contract/schema`; `@loopbacktools/server/rpc` does not allow `@loopbacktools/server`.
 */
const allows = (allowed: ReadonlyArray<string>, specifier: string) =>
	allowed.some((module) => specifier === module || specifier.startsWith(`${module}/`));

const SOURCE = /\.(ts|tsx)$/;

/** Every source file under a folder, or the file itself, relative to the workspace. */
const filesIn = async (part: string): Promise<Array<string>> => {
	if (SOURCE.test(part)) {
		// Reading it fails if it is gone, so a moved file cannot leave its rule matching nothing.
		await readFile(join(root, part), "utf8");

		return [part];
	}

	return (await readdir(join(root, part), { recursive: true }))
		.filter((name) => SOURCE.test(name) && !name.endsWith(".d.ts"))
		.map((name) => join(part, name));
};

/**
 * The modules a file names, read by a JavaScript lexer from the file with TypeScript's own syntax
 * erased, type-only imports kept as imports: a type is a dependency too. JSX is erased with it, so
 * the lexer reads only the imports at the top of a `.tsx` file.
 */
const importsOf = async (file: string): Promise<Array<string>> =>
	(await loadsOf(file)).flatMap(({ specifier }) => (specifier === undefined ? [] : [specifier]));

/**
 * The modules a file names, as `importsOf` reads them, each with whether it is loaded with `import()`,
 * and `undefined` for one whose name only the running code knows.
 */
const loadsOf = async (
	file: string,
): Promise<Array<{ readonly specifier: string | undefined; readonly dynamic: boolean }>> => {
	await init();
	const source = await readFile(join(root, file), "utf8");

	const typesAsValues = source
		.replaceAll(/\bimport\s+type\s+(?=[{*]|[\w$]+\s+from\b)/g, "import ")
		.replaceAll(/\bexport\s+type\s+(?=[{*])/g, "export ");

	const imports = file.endsWith(".tsx")
		? (
				typesAsValues.match(
					/^(?:import|export)\b[^;]*?\bfrom\s+["'][^"']+["'];?|^import\s+["'][^"']+["'];?/gm,
				) ?? []
			).join("\n")
		: typesAsValues;

	return parse(stripTypeScriptTypes(imports, { mode: "strip" }))[0].flatMap((entry) => {
		if (entry.type === "import-meta") {
			return [];
		}

		const { specifier } = entry;

		return [{ specifier, dynamic: entry.type === "dynamic" }];
	});
};

/** Every import in a part that its rule refuses, as `"<file> imports <module>"`. */
const offenders = async (part: string, allowed: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await filesIn(part)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const specifier of await importsOf(file)) {
			if (specifier.startsWith(".")) {
				const target = relative(root, resolve(root, dirname(file), specifier));

				if (!target.startsWith(`${packageOf(part)}/`)) {
					found.push(`${file} imports ${specifier}, outside ${packageOf(part)}`);
				}
			} else if (specifier.startsWith("@loopbacktools/") && !allows(allowed, specifier)) {
				found.push(`${file} imports ${specifier}`);
			}
		}
	}

	return found;
};

/** The import cycles among a folder's files, each as the files it passes through. */
const cyclesIn = async (folder: string): Promise<Array<Array<string>>> => {
	const files = await filesIn(folder);
	const known = new Set(files);
	const edges = new Map<string, Array<string>>();

	for (const file of files) {
		edges.set(
			file,
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			(await importsOf(file))
				.filter((specifier) => specifier.startsWith("."))
				.map((specifier) => relative(root, resolve(root, dirname(file), specifier)))
				.filter((target) => known.has(target)),
		);
	}

	const cycles: Array<Array<string>> = [];
	const done = new Set<string>();

	const visit = (file: string, path: ReadonlyArray<string>) => {
		const seen = path.indexOf(file);

		if (seen !== -1) {
			cycles.push([...path.slice(seen), file]);

			return;
		}

		if (done.has(file)) {
			return;
		}

		for (const next of edges.get(file) ?? []) {
			visit(next, [...path, file]);
		}

		done.add(file);
	};

	for (const file of files) {
		visit(file, []);
	}

	return cycles;
};

/**
 * Every module a part imports that is neither one of Node's own, one of its files, nor one of
 * `verified` loaded with `import()`, as `"<file> imports <module>"`.
 */
const beyondNode = async (part: string, verified: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await filesIn(part)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const { specifier, dynamic } of await loadsOf(file)) {
			if (specifier === undefined) {
				found.push(`${file} imports a module named at run time`);
			} else if (specifier.startsWith(".") || specifier.startsWith("node:")) {
				continue;
			} else if (!verified.includes(specifier)) {
				found.push(`${file} imports ${specifier}`);
			} else if (!dynamic) {
				found.push(`${file} imports ${specifier} before it can verify it`);
			}
		}
	}

	return found;
};

/** Every relative import in `folder` that leads into one of `forbidden`, as `"<file> imports <specifier>"`. */
const reaches = async (folder: string, forbidden: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await filesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const specifier of await importsOf(file)) {
			if (!specifier.startsWith(".")) {
				continue;
			}

			const target = relative(root, resolve(root, dirname(file), specifier));

			if (forbidden.some((into) => target === into || target.startsWith(`${into}/`))) {
				found.push(`${file} imports ${specifier}`);
			}
		}
	}

	return found;
};

describe("the workspace's dependencies", () => {
	// A rule over a folder that does not exist passes by matching nothing: a renamed folder would
	// disarm it without a word. So each must exist, and hold code.
	it.each([
		...new Set([
			...Object.keys(ALLOWED),
			...Object.keys(FORBIDDEN_REACH),
			...Object.keys(ALLOWED_REACH),
			...Object.keys(NODE_AND),
		]),
	])("include %s, with code in it", async (part) => {
		expect((await filesIn(part)).length).toBeGreaterThan(0);
	});

	it.each(Object.entries(ALLOWED))(
		"let %s import only the workspace modules inward of it",
		async (part, allowed) => {
			expect(await offenders(part, allowed)).toEqual([]);
		},
	);

	it.each(Object.entries(FORBIDDEN_REACH))(
		"keep %s from reaching into the folders it is blind to",
		async (folder, forbidden) => {
			expect(await reaches(folder, forbidden)).toEqual([]);
		},
	);

	it.each(Object.entries(ALLOWED_REACH))(
		"let %s reach no further than its own folder and the modules named for it",
		async (folder, allowed) => {
			expect(await strays(folder, allowed)).toEqual([]);
		},
	);

	it.each(Object.entries(NODE_AND))(
		"let %s import nothing but Node's own modules, and load only %s, once verified",
		async (part, allowed) => {
			expect(await beyondNode(part, allowed)).toEqual([]);
		},
	);

	it.each(["packages/client/src"])("have no import cycles in %s", async (folder) => {
		expect(await cyclesIn(folder)).toEqual([]);
	});
});
