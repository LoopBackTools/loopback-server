import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Json, JsonObject } from "./json.ts";

export interface ReleasedPackage {
	/** An `@loopbacktools/*` package. */
	readonly name: string;
	/** Every file in the package's tarball, by its path inside the package, to its sha256 in hex. */
	readonly files: Readonly<Record<string, string>>;
}

/**
 * A release of a line: packages released together, at one version, from one commit. `packRelease`
 * writes it as `release.json` into the tarball of one of them, the carrier.
 */
export interface Release {
	readonly version: string;
	/** The commit the packages were built from. */
	readonly commit: string;
	/** The package whose root holds `release.json`, beside its package.json. */
	readonly carrier: string;
	/** In the order they depend on each other. */
	readonly packages: ReadonlyArray<ReleasedPackage>;
	/** The packages the line's packages replaced: each one installed is a violation. */
	readonly superseded: ReadonlyArray<string>;
	/** Each peer the packages declare, other than one another, to the exact version the release was tested with. */
	readonly peers: Readonly<Record<string, string>>;
	/**
	 * Each of those peers, to the range the packages declare for it. A peer released by another line
	 * checked beside this one is held to its range, not its tested version: that line holds its files.
	 */
	readonly peerRanges: Readonly<Record<string, string>>;
	/**
	 * Each package the released packages depend on directly, other than one another, to the exact
	 * version the release was tested with.
	 */
	readonly dependencies: Readonly<Record<string, string>>;
	/**
	 * Each of those peers and dependencies, as `<name>@<version>`, to the digest of the files the
	 * release was tested with (`digestOf`): what a deployment's copy of it must hold.
	 */
	readonly contents: Readonly<Record<string, string>>;
}

/**
 * The release a deployment runs, which it names in its own code: the version it depends on, the
 * commit that version was packed from, and the sha256 of its manifest's exact bytes, which
 * `pnpm pack:release` prints. A fork packed the same way, or a patch that rewrites the manifest in
 * an installed copy, carries a manifest its own files match, so the installed manifest is held to
 * the deployment's pin, byte for byte.
 */
export interface Pin {
	readonly version: string;
	readonly commit: string;
	/** The sha256 of the release's `release.json`, in hex. */
	readonly manifest: string;
}

/** A release a deployment runs, and the release it pins it to. */
export interface Line {
	readonly release: Release;
	readonly pin: Pin;
}

/** The manifest of a release, which its carrier holds at its root, beside its package.json. */
export const RELEASE_FILE = "release.json";

const isObject = (value: unknown): value is JsonObject =>
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- the release check imports only its own files and Node's, as the architecture test holds, so Effect's Predicate can't stand in for typeof, the one check that tells an object apart
	typeof value === "object" && value !== null && !Array.isArray(value);

// oxlint-disable-next-line anti-slop/no-runtime-typeof -- the release check imports only its own files and Node's, as the architecture test holds, so Effect's Predicate can't stand in for typeof, the one check that tells a string apart
const isString = <A>(value: A): value is A & string => typeof value === "string";

const isStrings = (value: unknown): value is Record<string, string> =>
	isObject(value) && Object.values(value).every((entry) => isString(entry));

const isRelease = (value: unknown): value is Release =>
	isObject(value) &&
	isString(value["version"]) &&
	isString(value["commit"]) &&
	isString(value["carrier"]) &&
	Array.isArray(value["packages"]) &&
	value["packages"].every(
		(entry) => isObject(entry) && isString(entry["name"]) && isStrings(entry["files"]),
	) &&
	Array.isArray(value["superseded"]) &&
	value["superseded"].every((name) => isString(name)) &&
	isStrings(value["peers"]) &&
	isStrings(value["peerRanges"]) &&
	isStrings(value["dependencies"]) &&
	isStrings(value["contents"]);

/** What a line releases, as `packRelease` is told it and a manifest records it. */
interface LineDeclaration {
	readonly carrier: string;
	readonly packages: ReadonlyArray<string>;
	readonly superseded: ReadonlyArray<string>;
}

/**
 * Why a line cannot be released as it stands, or `undefined` when it can: its carrier is one of its
 * packages, which are each released once, it supersedes none of them, and every name is one of ours.
 */
export const problemWith = ({
	carrier,
	packages,
	superseded,
}: LineDeclaration): string | undefined => {
	const stranger = [...packages, ...superseded].find(
		(name) => !/^@loopbacktools\/[^/]+$/.test(name),
	);

	if (stranger !== undefined) {
		return `${stranger} is not a @loopbacktools package`;
	}

	const twice = packages.find((name, at) => packages.indexOf(name) !== at);

	if (twice !== undefined) {
		return `${twice} is released twice`;
	}

	if (!packages.includes(carrier)) {
		return `the carrier, ${carrier}, is not one of its packages`;
	}

	const both = superseded.find((name) => packages.includes(name));

	if (both !== undefined) {
		return `${both} is both released and superseded`;
	}

	return undefined;
};

/** The release whose manifest is in `folder`. */
export const releaseIn = (folder: string): Release => {
	const file = join(folder, RELEASE_FILE);

	if (!existsSync(file)) {
		throw new Error(`${file} is missing: this is not a packed release`);
	}

	const release: unknown = JSON.parse(readFileSync(file, "utf8"));

	if (!isRelease(release)) {
		throw new Error(`${file} is not a release manifest`);
	}

	const problem = problemWith({
		carrier: release.carrier,
		packages: release.packages.map((entry) => entry.name),
		superseded: release.superseded,
	});

	if (problem !== undefined) {
		throw new Error(`${file} is not a release manifest: ${problem}`);
	}

	return release;
};

/**
 * The server package's root, from this module's folder: `src/release` in the source, and
 * `dist/src/release` once built and installed.
 */
const packageRoot = (here: string) => {
	const above = dirname(dirname(here));

	return basename(above) === "dist" ? dirname(above) : above;
};

/** The folder of the server package this module is in. */
const SERVER_ROOT = packageRoot(import.meta.dirname);

/** The release this installed server package belongs to: its own `release.json`. */
export const readRelease = (): Release => releaseIn(SERVER_ROOT);

/**
 * The release `carrier` holds, read from the copy of it that code in `root` imports: how a deployment
 * reads the release of a line other than the server's. `root` is the folder of a package that depends
 * on the carrier, which is not always the install's root: in a workspace whose `apps/app` depends on
 * `@loopbacktools/app`, it is that package's folder.
 */
export const releaseOf = (root: string, carrier: string): Release => {
	const folder = resolvedFolder(root, carrier);

	if (folder === undefined) {
		throw new Error(`${carrier} does not resolve from ${root}`);
	}

	const release = releaseIn(folder);

	if (release.carrier !== carrier) {
		throw new Error(
			`${join(folder, RELEASE_FILE)} names ${release.carrier} as its carrier, not ${carrier}`,
		);
	}

	return release;
};

/** `work` done for each of `items`, at most `limit` at a time, the results in the items' order. */
const pooled = async <T, R>(
	items: ReadonlyArray<T>,
	limit: number,
	work: (item: T) => Promise<R>,
): Promise<Array<R>> => {
	const results: Array<R> = [];
	const queue = items.entries();

	const worker = async (): Promise<void> => {
		const taken = queue.next();

		if (taken.done === true) {
			return;
		}

		const [at, item] = taken.value;
		results[at] = await work(item);

		return worker();
	};

	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

	return results;
};

/**
 * Every file under `folder`, by its path inside it with `/` between segments, to the sha256 of its
 * bytes in hex. Anything that is neither a file nor a folder, a link included, is listed with an empty
 * digest, which no file's matches. Files are read a few at a time, since a package can hold thousands.
 */
export const filesOf = async (folder: string): Promise<Record<string, string>> => {
	const entries = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(
		(entry) => !entry.isDirectory(),
	);

	const files = await pooled(entries, 32, async (entry) => {
		const file = join(entry.parentPath, entry.name);

		const digest = entry.isFile()
			? createHash("sha256")
					.update(await readFile(file))
					.digest("hex")
			: "";

		return [relative(folder, file).split(sep).join("/"), digest] as const;
	});

	return Object.fromEntries(files.toSorted(([a], [b]) => (a < b ? -1 : 1)));
};

/** Where pnpm links the commands of a package's dependencies, inside the package's folder. */
const COMMAND_LINKS = "node_modules/.bin/";

/**
 * The digest of a package's contents: the sha256 of one `<sha256 of the file>  <path>` line for each
 * of its files, in path order. The command shims pnpm writes into the package's `node_modules/.bin`
 * are left out, as each install writes its own; packages it bundles in its `node_modules` are in.
 * Two folders that hold the same files have the same digest, wherever they are and whatever they are
 * named.
 */
export const digestOf = async (folder: string) => {
	const lines = Object.entries(await filesOf(folder))
		.filter(([path]) => !path.startsWith(COMMAND_LINKS))
		.map(([path, digest]) => `${digest}  ${path}\n`);

	return createHash("sha256").update(lines.join("")).digest("hex");
};

/**
 * The `node_modules/<name>` folder that code in `folder` imports `name` from, or `undefined` when it
 * resolves to nothing. `import` takes the first `node_modules/<name>` folder up from the importing
 * file, and nothing else: not `NODE_PATH`, which pnpm points at its hoisted packages while it runs a
 * script, nor the global folders `require` also searches. So this walks up the folders itself.
 */
export const resolvedFolder = (folder: string, name: string): string | undefined => {
	for (let at = folder; ; at = dirname(at)) {
		const found = join(at, "node_modules", name);

		if (existsSync(found)) {
			return found;
		}

		if (dirname(at) === at) {
			return undefined;
		}
	}
};

/** The version the package in `folder` declares, if it has a package.json that declares one. */
const versionIn = (folder: string) => {
	const manifest = join(folder, "package.json");

	if (!existsSync(manifest)) {
		return undefined;
	}

	// SAFETY: a package.json is a JSON object, and its version is read as unknown and checked here.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: checking it's an object would add a refusal, in words of its own, where one that isn't declares no version here or throws as it's read
	const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };

	return isString(version) ? version : undefined;
};

/** The version of `name` that code in `folder` imports, or `undefined` when it resolves to nothing. */
export const resolvedVersion = (folder: string, name: string): string | undefined => {
	const found = resolvedFolder(folder, name);

	return found === undefined ? undefined : versionIn(found);
};

/** An installed copy of a package: the virtual store's folder for it, and the package's folder inside. */
interface Copy {
	readonly name: string;
	readonly dir: string;
	readonly folder: string;
}

/** Every copy of `name` in pnpm's virtual store, whose folders are named `<name with "/" as "+">@…`. */
const copiesOf = (store: string, dirs: ReadonlyArray<string>, name: string): Array<Copy> => {
	const prefix = `${name.replace("/", "+")}@`;

	return dirs.flatMap((dir) => {
		if (!dir.startsWith(prefix)) {
			return [];
		}

		const copy = { name, dir, folder: join(store, dir, "node_modules", name) };

		return existsSync(copy.folder) ? [copy] : [];
	});
};

/** The folders in pnpm's virtual store, or none when there is no store. */
const storeFolders = async (store: string) => {
	if (!existsSync(store)) {
		return [];
	}

	const entries = await readdir(store, { withFileTypes: true });

	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.toSorted();
};

/** The real path of a folder, or the path itself when there is nothing there. */
const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

/** Where pnpm records the packages of the workspace it installed, from the install's root. */
const WORKSPACE_STATE = "node_modules/.pnpm-workspace-state-v1.json";

/**
 * The real paths of the packages pnpm recorded installing, or `undefined` when the record is
 * missing, unreadable, not in the shape read here (`projects`, keyed by absolute path), or out of
 * date: a record pnpm wrote for this workspace names its root, every package it names is there, and none
 * is inside a `node_modules`.
 * One naming folders that are gone is from before the workspace moved, or from another workspace.
 */
const recordedProjects = (root: string) => {
	try {
		const record: unknown = JSON.parse(readFileSync(join(root, WORKSPACE_STATE), "utf8"));
		const projects = isObject(record) ? record["projects"] : undefined;

		if (!isObject(projects)) {
			return undefined;
		}

		const paths = Object.keys(projects);

		if (!paths.every((path) => isAbsolute(path) && existsSync(path))) {
			return undefined;
		}

		const folders = paths.map((path) => realpathSync(path));
		// pnpm never records a project inside a `node_modules`: a record that does is not pnpm's, and
		// would exempt a store folder from the check.
		// Read from the workspace's root, which may itself sit under a `node_modules`.
		const base = real(root);

		if (folders.some((folder) => relative(base, folder).split(sep).includes("node_modules"))) {
			return undefined;
		}

		return folders.includes(real(root)) ? folders : undefined;
	} catch {
		return undefined;
	}
};

/**
 * The folders whose `node_modules` pnpm links packages into: the root, and each package of its
 * workspace, as pnpm recorded them. A root with a `pnpm-workspace.yaml` must have that record, so
 * that a workspace's packages are never left unchecked without a word: `unrecorded` says it has not.
 * Any other root is the one folder.
 */
const importersOf = (root: string) => {
	const projects = recordedProjects(root);

	return {
		importers: [...new Set([real(root), ...(projects ?? []).toSorted()])],
		unrecorded: projects === undefined && existsSync(join(root, "pnpm-workspace.yaml")),
	};
};

/** What the check knows of the install it reads. */
interface Install {
	/** The real path of the install's root. */
	readonly root: string;
	/** The real path of pnpm's virtual store. */
	readonly store: string;
	/** Each package of the lines checked, to the line that releases it. */
	readonly lines: ReadonlyMap<string, Line>;
	/** Each package of the lines checked, to the real paths of the copies of it in the virtual store. */
	readonly copies: ReadonlyMap<string, ReadonlySet<string>>;
	/** The digest of each folder hashed so far, by its real path, so each is hashed once. */
	readonly digests: Map<string, Promise<string>>;
	/** semver's `satisfies`, once it is verified, or why it is not: `verifiedSemver`, run once. */
	readonly semver: () => Promise<Satisfies | string>;
}

/** semver's `satisfies`, as the check calls it. */
type Satisfies = (
	version: string,
	range: string,
	options: { readonly includePrerelease: boolean },
) => boolean;

/** The digest of the package in `folder`, hashed once for each real folder. */
const digestIn = (install: Install, folder: string) => {
	const at = realpathSync(folder);
	const known = install.digests.get(at);

	if (known !== undefined) {
		return known;
	}

	const digest = digestOf(at);
	install.digests.set(at, digest);

	return digest;
};

/** Where `path` really is, from the install's root, with `/` between segments. */
const shown = (install: Install, path: string) =>
	relative(install.root, realpathSync(path)).split(sep).join("/");

/** Whether `path` is one of the installed copies of `name`, a package of the lines checked, which are checked. */
const isCopy = (install: Install, name: string, path: string) =>
	install.copies.get(name)?.has(realpathSync(path)) === true;

const NOT_A_COPY = "not an installed copy of the release";

interface Manifest {
	readonly version?: unknown;
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
	readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

/** What a manifest's bytes hold, or `undefined` when they are not JSON. */
const parsed = (bytes: Buffer): Json | undefined => {
	try {
		// oxlint-disable-next-line typescript/no-unsafe-assignment -- conflict: JSON.parse returns any, and what it parses is JSON
		const value: Json = JSON.parse(bytes.toString("utf8"));

		return value;
	} catch {
		return undefined;
	}
};

/**
 * How the manifest a copy of a line's carrier holds differs from the one the deployment pins, by
 * the sha256 of its bytes, and from the release checked. Every other rule reads the release from a
 * manifest; this one holds the manifest itself to the pin, and the release checked to the manifest.
 */
const manifestDifference = async (folder: string, label: string, { release, pin }: Line) => {
	const file = join(folder, RELEASE_FILE);

	if (!existsSync(file)) {
		return [`${label}: ${RELEASE_FILE} is missing, and this deployment pins ${pin.manifest}`];
	}

	const bytes = await readFile(file);
	const digest = createHash("sha256").update(bytes).digest("hex");

	if (digest !== pin.manifest) {
		return [
			`${label}: ${RELEASE_FILE} has sha256 ${digest}, but this deployment pins ${pin.manifest}`,
		];
	}

	// A release that leaves out a package the manifest holds would leave its copies unchecked.
	return isDeepStrictEqual(parsed(bytes), release)
		? []
		: [`${label}: ${RELEASE_FILE} holds another release than the one checked`];
};

/** How one installed copy differs from the package its line releases, and its line's manifest from the pin. */
const differences = async (
	install: Install,
	copy: Copy,
	released: ReleasedPackage,
	line: Line,
): Promise<Array<string>> => {
	const { release } = line;
	const manifestFile = join(copy.folder, "package.json");

	if (!existsSync(manifestFile)) {
		return [`${copy.name} (${copy.dir}): has no package.json`];
	}

	// SAFETY: an installed package.json is a JSON object, its version read as unknown, and the
	// ranges each of these lists names are the strings pnpm installed it by.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: checking its shape would add a refusal, in words of its own, of a copy whose differences are reported today
	const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
	const label = `${copy.name}@${String(manifest.version)} (${copy.dir})`;

	// Another version is another package: its files and peers say nothing more about the release.
	if (manifest.version !== release.version) {
		return [`${label}: the release is ${release.version}`];
	}

	const found: Array<string> = [];
	const installed = await filesOf(copy.folder);

	if (copy.name === release.carrier) {
		found.push(...(await manifestDifference(copy.folder, label, line)));
		delete installed[RELEASE_FILE];
	}

	// pnpm writes a shim for each command of the package's dependencies into the copy it installs,
	// under `node_modules/.bin`; no tarball holds them, and nothing a deployment runs reads them.
	for (const path of Object.keys(installed)) {
		if (path.startsWith(COMMAND_LINKS)) {
			delete installed[path];
		}
	}

	const paths = [
		...new Set([...Object.keys(installed), ...Object.keys(released.files)]),
	].toSorted();

	for (const path of paths) {
		const digest = installed[path];
		const expected = released.files[path];

		if (digest === undefined) {
			found.push(`${label}: ${path} is missing`);
		} else if (expected === undefined) {
			found.push(`${label}: ${path} is not in the release`);
		} else if (digest !== expected) {
			found.push(`${label}: ${path} differs from the release`);
		}
	}

	// An optional peer the install leaves out is code that never runs.
	const optional = (peer: string) => manifest.peerDependenciesMeta?.[peer]?.optional === true;
	const peers = Object.keys(manifest.peerDependencies ?? {}).toSorted();
	const dependencies = Object.keys(manifest.dependencies ?? {}).toSorted();

	const resolved = await Promise.all([
		...peers.map((name) => resolution(install, copy, label, line, name, "peers", optional(name))),
		...dependencies.map((name) =>
			resolution(install, copy, label, line, name, "dependencies", false),
		),
	]);

	return [...found, ...resolved.flat()];
};

/**
 * How `name`, a peer or dependency of a copy of one of `line`'s packages, resolves from it, where that
 * is not what the release holds it to:
 *
 * - a package of the same line is one of its installed copies, which the line checks;
 * - a peer another line checked here releases is one of that line's copies, which it checks, at a
 *   version in the range the packages declare. At the version the release was tested with, it is
 *   the build it was tested with, as dev builds share a version the range can't tell apart;
 * - anything else is the version the release was tested with (from `release[kind]`), holding the
 *   files it was tested with, and one of the copies of a line checked here, if one releases it.
 *
 * Its contents are what count, not where pnpm put it: a fork from another registry, a folder, a
 * tarball, git or a URL, a package aliased under the name, or a patch, each at the tested version,
 * holds other files.
 */
const resolution = async (
	install: Install,
	copy: Copy,
	label: string,
	line: Line,
	name: string,
	kind: "peers" | "dependencies",
	optional: boolean,
): Promise<Array<string>> => {
	const { release } = line;
	const of = install.lines.get(name);
	const resolved = resolvedFolder(copy.folder, name);

	const notCopy = (at: string) => [
		`${label}: ${name} resolves to ${shown(install, at)}, ${NOT_A_COPY}`,
	];

	if (of === line) {
		if (resolved === undefined) {
			return optional
				? []
				: [`${label}: ${name} does not resolve, the release was tested with ${release.version}`];
		}

		return isCopy(install, name, resolved) ? [] : notCopy(resolved);
	}

	if (of !== undefined && kind === "peers") {
		const range = release.peerRanges[name];

		const declared =
			range === undefined
				? "the release declares no range for it"
				: `the release's range is ${range}`;

		if (resolved === undefined) {
			return optional ? [] : [`${label}: ${name} does not resolve, ${declared}`];
		}

		if (!isCopy(install, name, resolved)) {
			return notCopy(resolved);
		}

		const version = versionIn(resolved);

		if (range === undefined) {
			return [`${label}: ${name} resolves to ${String(version)}, ${declared}`];
		}

		const satisfies = await install.semver();

		if (isString(satisfies)) {
			return [
				`${label}: ${name} resolves to ${String(version)}, not matched to the release's range ${range}: ${satisfies}`,
			];
		}

		// A prerelease is in a range that spans it: the lines are released as prereleases until 1.0.
		if (version === undefined || !satisfies(version, range, { includePrerelease: true })) {
			return [
				`${label}: ${name} resolves to ${String(version)}, outside the release's range ${range}`,
			];
		}

		// Another version in the range is held to the range alone, and its files to its own line. The
		// version the release was tested with is held to the build it was tested with: dev builds share
		// a version, which the range can't tell apart.
		if (version !== release.peers[name]) {
			return [];
		}

		return (await digestIn(install, resolved)) === release.contents[`${name}@${version}`]
			? []
			: [
					`${label}: ${name}@${version} is not the build ${release.carrier}'s release was tested with`,
				];
	}

	const expected = release[kind][name];

	const testedWith =
		expected === undefined
			? "the release was not tested with it"
			: `the release was tested with ${expected}`;

	const version = resolved === undefined ? undefined : versionIn(resolved);

	if (resolved === undefined || version === undefined) {
		return optional ? [] : [`${label}: ${name} does not resolve, ${testedWith}`];
	}

	if (version !== expected) {
		return [`${label}: ${name} resolves to ${version}, ${testedWith}`];
	}

	if (of !== undefined && !isCopy(install, name, resolved)) {
		return notCopy(resolved);
	}

	const tested = release.contents[`${name}@${version}`];

	return (await digestIn(install, resolved)) === tested
		? []
		: [`${label}: ${name}@${version} differs from the release's tested contents`];
};

/** The folders of the packages in a store folder's `node_modules`: its own, not the links beside it. */
const packagesIn = async (modules: string): Promise<Array<string>> => {
	if (!existsSync(modules)) {
		return [];
	}

	const entries = await readdir(modules, { withFileTypes: true });
	const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));

	const scoped = await Promise.all(
		folders
			.filter((entry) => entry.name.startsWith("@"))
			.map(async (scope) =>
				(await readdir(join(modules, scope.name), { withFileTypes: true }))
					.filter((entry) => entry.isDirectory())
					.map((entry) => join(modules, scope.name, entry.name)),
			),
	);

	return [
		...folders
			.filter((entry) => !entry.name.startsWith("@"))
			.map((entry) => join(modules, entry.name)),
		...scoped.flat(),
	];
};

/** The scope every package a line releases or supersedes is in. */
const SCOPE = "@loopbacktools";

/** A package of ours at the end of a path inside a `node_modules` folder, as its name, or `undefined`. */
const OURS = new RegExp(`(?:^|/node_modules/)(${SCOPE}/[^/]+)$`);

/**
 * Every copy of one of `names`, or of any package of ours, bundled inside one of `packages`, at any
 * depth of its own `node_modules`, as `[name, path]`. pnpm links a package's dependencies beside it,
 * not inside it, so what is inside came in the package itself.
 */
const bundledIn = async (packages: ReadonlyArray<string>, names: ReadonlyArray<string>) => {
	const found = await Promise.all(
		packages.map(async (folder) => {
			const modules = join(folder, "node_modules");

			if (!existsSync(modules)) {
				return [];
			}

			const entries = await readdir(modules, { recursive: true, withFileTypes: true });

			return entries.flatMap((entry) => {
				if (!entry.isDirectory() && !entry.isSymbolicLink()) {
					return [];
				}

				const at = join(entry.parentPath, entry.name);
				const path = relative(modules, at).split(sep).join("/");

				const name =
					names.find((of) => path === of || path.endsWith(`/node_modules/${of}`)) ??
					OURS.exec(path)?.[1];

				return name === undefined ? [] : [[name, at] as const];
			});
		}),
	);

	return found.flat();
};

/** The packages of ours in a `node_modules` folder, linked or not, as `[name, path]`. */
const oursIn = async (modules: string) => {
	const scope = join(modules, SCOPE);

	if (!existsSync(scope)) {
		return [];
	}

	return (await readdir(scope))
		.filter((entry) => !entry.startsWith("."))
		.map((entry) => [`${SCOPE}/${entry}`, join(scope, entry)] as const);
};

/**
 * semver's `satisfies`, loaded once the semver this module would load is the one the server line was
 * tested with, or why it is not loaded. The check runs no package it has not verified, so it matches a
 * range only when the server line is among the lines checked, and its semver is the one it records.
 */
const verifiedSemver = async (install: Install): Promise<Satisfies | string> => {
	const manifest = join(SERVER_ROOT, "package.json");
	// SAFETY: the server's own package.json is a JSON object, and its name is read as unknown and
	// checked on the next line.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: checking it's an object would add a refusal, in words of its own, where one that isn't names no line below or throws as it's read
	const { name: own } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
	const line = isString(own) ? install.lines.get(own) : undefined;

	if (!isString(own) || line === undefined) {
		return `semver is not verified, as the ${String(own)} line is not among the lines checked`;
	}

	const { release } = line;
	// What `import("semver")` below loads: the first `node_modules/semver` up from this module.
	const folder = resolvedFolder(import.meta.dirname, "semver");
	const version = folder === undefined ? undefined : versionIn(folder);

	if (folder === undefined || version === undefined) {
		return "semver is not verified, as it does not resolve";
	}

	const expected = release.dependencies["semver"];

	if (version !== expected) {
		return `semver is not verified, as it resolves to ${version}, and the ${own} release was tested with ${expected ?? "none"}`;
	}

	if ((await digestIn(install, folder)) !== release.contents[`semver@${version}`]) {
		return `semver is not verified, semver@${version} differs from the ${own} release's tested contents`;
	}

	const { satisfies } = await import("semver");

	return satisfies;
};

/** How the copies of one line's packages differ from its release, and its release from its pin. */
const lineDifferences = async (
	install: Install,
	copies: ReadonlyMap<string, ReadonlyArray<Copy>>,
	line: Line,
) => {
	const { release, pin } = line;

	const pinned =
		release.version === pin.version && release.commit === pin.commit
			? []
			: [
					`the installed ${release.carrier} release is ${release.version} at ${release.commit}, but this deployment pins ${pin.version} at ${pin.commit}`,
				];

	// The carrier's copies hold the manifest to the pin, so a release without it is held to nothing.
	const carried = release.packages.some(({ name }) => name === release.carrier)
		? []
		: [`${release.carrier} is not in the release`];

	const released = await Promise.all(
		release.packages.map(async (held) => {
			const of = copies.get(held.name) ?? [];

			if (of.length === 0) {
				return [`${held.name} is not installed`];
			}

			const found = await Promise.all(of.map((copy) => differences(install, copy, held, line)));

			return found.flat();
		}),
	);

	return [...pinned, ...carried, ...released.flat()];
};

/**
 * Every way the install under `root` differs from the releases of `lines`, and each release from the
 * one the deployment pins; empty when the install is the pinned releases. A deployment checks every
 * line it installs in one call: each line's packages are held to its release, and every import of one
 * of them, from the deployment, from a package in the store or from another line, to one of their
 * installed copies. A peer one line takes from another is held to the range it declares for it,
 * since the other line checks its files, and at the version it was tested with, to that build. A
 * package of ours installed that none of the lines releases or supersedes is named: a line left out
 * of the call fails the check, rather than going unchecked.
 *
 * It runs inside the package it checks, so it is a tripwire against drift made through the package
 * manager, not a guard against an install that edits the check itself.
 */
export const checkReleases = async (
	root: string,
	lines: ReadonlyArray<Line>,
): Promise<ReadonlyArray<string>> => {
	if (lines.length === 0) {
		return ["no release line was given to check"];
	}

	// Each package of the lines, to the line that releases it. One that two of them release would be
	// held to two releases, so nothing else is checked until it is in one.
	const owners = new Map<string, Line>();
	const shared = new Set<string>();

	for (const line of lines) {
		for (const { name } of line.release.packages) {
			if (owners.has(name)) {
				shared.add(`${name} is in more than one of the lines checked`);
			} else {
				owners.set(name, line);
			}
		}
	}

	if (shared.size > 0) {
		return [...shared];
	}

	const released = [...owners.keys()];
	const store = join(root, "node_modules", ".pnpm");
	const dirs = await storeFolders(store);
	const copies = new Map(released.map((name) => [name, copiesOf(store, dirs, name)] as const));
	let semver: Promise<Satisfies | string> | undefined;

	const install: Install = {
		root: real(root),
		store: real(store),
		lines: owners,
		copies: new Map(
			[...copies].map(([name, of]) => [name, new Set(of.map((copy) => realpathSync(copy.folder)))]),
		),
		digests: new Map(),
		semver: () => (semver ??= verifiedSemver(install)),
	};

	const checked = await Promise.all(lines.map((line) => lineDifferences(install, copies, line)));
	// What the deployment itself imports: the links in the root's node_modules, and in each of its
	// workspace's packages', each to an installed copy of a release.
	const { importers, unrecorded } = importersOf(root);

	const workspace = unrecorded
		? [
				`the workspace's packages can't be found: ${WORKSPACE_STATE} is missing, unreadable or out of date (run pnpm install)`,
			]
		: [];

	// Every other package in the store imports a released package through its own folder's links, or
	// through the store's hoisted ones. A released copy's links to the others are its dependencies and
	// peers, already held to the copies above, and its link to itself is itself.
	const held = new Set([...copies.values()].flat().map((copy) => copy.dir));

	const stored = dirs
		.filter((dir) => !held.has(dir) && dir !== "node_modules")
		.map((dir) => join(install.store, dir, "node_modules"));

	const modules = [
		...stored,
		join(install.store, "node_modules"),
		...importers.map((importer) => join(importer, "node_modules")),
	];

	const links = modules.flatMap((folder) =>
		released.flatMap((name) => {
			const at = join(folder, name);

			if (!existsSync(at) || isCopy(install, name, at)) {
				return [];
			}

			const path = relative(install.root, at).split(sep).join("/");

			return [`${path} resolves to ${shown(install, at)}, ${NOT_A_COPY}`];
		}),
	);

	// A package in the store can bundle a copy of one of them inside its own folder, where its code
	// imports that copy first.
	const superseded = lines.flatMap(({ release }) => release.superseded);

	const bundles = await bundledIn((await Promise.all(stored.map(packagesIn))).flat(), [
		...released,
		...superseded,
	]);

	const bundled = bundles.flatMap(([name, at]) => {
		if (!owners.has(name) || isCopy(install, name, at)) {
			return [];
		}

		const path = relative(install.root, at).split(sep).join("/");

		return [
			lstatSync(at).isSymbolicLink()
				? `${path} resolves to ${shown(install, at)}, ${NOT_A_COPY}`
				: `${path} is bundled, ${NOT_A_COPY}`,
		];
	});

	// A superseded package is installed when it is in the store, linked into an importer or a
	// package in the store, as a workspace's own package is, or bundled in one.
	const replaced = lines.flatMap(({ release }) =>
		release.superseded.flatMap((name) =>
			copiesOf(store, dirs, name).length > 0 ||
			modules.some((folder) => existsSync(join(folder, name))) ||
			bundles.some(([bundledName]) => bundledName === name)
				? [`${name} is installed: it is superseded by the ${release.carrier} release`]
				: [],
		),
	);

	// Every package of ours installed the same ways, a copy in the store included, is released or
	// superseded by one of the lines, so a line left out of the call is named, not left unchecked. The
	// workspace's own packages are the importers themselves, which the deployment builds rather than
	// installs: a link to one is not installed.
	const projects = new Set(importers);
	const linked = (await Promise.all(modules.map(oursIn))).flat();

	const ours = new Set(
		[...linked, ...bundles].flatMap(([name, at]) =>
			existsSync(at) && !projects.has(realpathSync(at)) ? [name] : [],
		),
	);

	const accounted = new Set([...owners.keys(), ...superseded]);

	const unreleased = [...ours]
		.filter((name) => !accounted.has(name))
		.toSorted()
		.map((name) => `${name} is installed, but none of the lines checked releases it`);

	return [...checked.flat(), ...workspace, ...links, ...bundled, ...replaced, ...unreleased];
};
