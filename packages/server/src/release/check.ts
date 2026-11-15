import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

/** The packages released together, at one version, in the order they depend on each other. */
export const RELEASED = [
	"@loopbacktools/contract",
	"@loopbacktools/server",
	"@loopbacktools/client",
] as const;

export interface ReleasedPackage {
	readonly name: (typeof RELEASED)[number];
	/** Every file in the package's tarball, by its path inside the package, to its sha256 in hex. */
	readonly files: Readonly<Record<string, string>>;
}

export interface Release {
	readonly version: string;
	/** The commit the packages were built from. */
	readonly commit: string;
	readonly packages: readonly ReleasedPackage[];
	/** Each peer the packages declare, to the exact version the release was tested with. */
	readonly peers: Readonly<Record<string, string>>;
	/**
	 * Each package the released packages depend on directly, other than one another, to the exact
	 * version the release was tested with.
	 */
	readonly dependencies: Readonly<Record<string, string>>;
}

/**
 * The release a deployment runs, which it names in its own code: the version it depends on, and the
 * commit that version was packed from. A fork packed the same way carries a manifest its own files
 * match, so the installed manifest is held to the deployment's pin.
 */
export interface Pin {
	readonly version: string;
	readonly commit: string;
}

/** The packages these replaced. Each is replaced by the released package at the same place in `RELEASED`. */
export const SUPERSEDED = [
	"@loopbacktools/protocol",
	"@loopbacktools/core",
	"@loopbacktools/sdk",
] as const;

/** The manifest of the release, which the server package carries at its root, beside its package.json. */
export const RELEASE_FILE = "release.json";

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStrings = (value: unknown): value is Record<string, string> =>
	isObject(value) && Object.values(value).every((entry) => typeof entry === "string");

const isRelease = (value: unknown): value is Release =>
	isObject(value) &&
	typeof value["version"] === "string" &&
	typeof value["commit"] === "string" &&
	Array.isArray(value["packages"]) &&
	value["packages"].every(
		(entry: unknown) =>
			isObject(entry) &&
			RELEASED.some((name) => name === entry["name"]) &&
			isStrings(entry["files"]),
	) &&
	isStrings(value["peers"]) &&
	isStrings(value["dependencies"]);

/** The release whose manifest is in `folder`. */
export const releaseIn = (folder: string): Release => {
	const file = join(folder, RELEASE_FILE);
	if (!existsSync(file)) throw new Error(`${file} is missing: this is not a packed release`);
	const release: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isRelease(release)) throw new Error(`${file} is not a release manifest`);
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

/** The release this installed server package belongs to: its own `release.json`. */
export const readRelease = (): Release => releaseIn(packageRoot(import.meta.dirname));

/**
 * Every file under `folder`, by its path inside it with `/` between segments, to the sha256 of its
 * bytes in hex. Anything that is neither a file nor a folder, a link included, is listed with an empty
 * digest, which no file's matches.
 */
export const filesOf = async (folder: string): Promise<Record<string, string>> => {
	const entries = await readdir(folder, { recursive: true, withFileTypes: true });
	const files = await Promise.all(
		entries
			.filter((entry) => !entry.isDirectory())
			.map(async (entry) => {
				const file = join(entry.parentPath, entry.name);
				const digest = entry.isFile()
					? createHash("sha256")
							.update(await readFile(file))
							.digest("hex")
					: "";
				return [relative(folder, file).split(sep).join("/"), digest] as const;
			}),
	);
	return Object.fromEntries(files.toSorted(([a], [b]) => (a < b ? -1 : 1)));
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
		if (existsSync(found)) return found;
		if (dirname(at) === at) return undefined;
	}
};

/** The version the package in `folder` declares, if it has a package.json that declares one. */
const versionIn = (folder: string) => {
	const manifest = join(folder, "package.json");
	if (!existsSync(manifest)) return undefined;
	const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };
	return typeof version === "string" ? version : undefined;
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
const copiesOf = (store: string, dirs: readonly string[], name: string): Copy[] => {
	const prefix = `${name.replace("/", "+")}@`;
	return dirs
		.filter((dir) => dir.startsWith(prefix))
		.map((dir) => ({ name, dir, folder: join(store, dir, "node_modules", name) }))
		.filter((copy) => existsSync(copy.folder));
};

/** The folders in pnpm's virtual store, or none when there is no store. */
const storeFolders = async (store: string) => {
	if (!existsSync(store)) return [];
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
 * date: a record pnpm wrote for this workspace names its root, and every package it names is there.
 * One naming folders that are gone is from before the workspace moved, or from another workspace.
 */
const recordedProjects = (root: string) => {
	try {
		const { projects } = JSON.parse(readFileSync(join(root, WORKSPACE_STATE), "utf8")) as {
			projects?: unknown;
		};
		if (!isObject(projects)) return undefined;
		const paths = Object.keys(projects);
		if (!paths.every((path) => isAbsolute(path) && existsSync(path))) return undefined;
		const folders = paths.map((path) => realpathSync(path));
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
	/** Each released package, to the real paths of the copies of it in the virtual store. */
	readonly copies: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Where `path` really is, from the install's root, with `/` between segments. */
const shown = (install: Install, path: string) =>
	relative(install.root, realpathSync(path)).split(sep).join("/");

/**
 * How the package at `path`, which code imports as `name`, is not `name` at `version` as the registry
 * publishes it, or `undefined` when it is. pnpm installs a registry package at
 * `<name with "/" as "+">@<version>/node_modules/<name>` in its store, the folder's name followed by
 * `_` and the peers it resolved when it has any. Anything else is another build, whatever its
 * package.json says: a folder outside the store; a copy pnpm patched, in `<name>@<version>_patch_hash=…`
 * (a patch further along the name is a peer's); a folder, tarball, git or URL source, which pnpm
 * stores as `<name>@file+…`, `<name>@git+…` or `<name>@https+…`; or another package under the name.
 */
const unpublished = (install: Install, path: string, name: string, version: string) => {
	const [dir = "", ...inside] = relative(install.store, realpathSync(path)).split(sep);
	if (dir === "" || dir === ".." || isAbsolute(dir) || inside.length === 0) {
		return `${shown(install, path)}, not a package pnpm installed`;
	}
	const published = `${name.replace("/", "+")}@${version}`;
	if (dir.startsWith(`${published}_patch_hash=`)) return `a patched copy (${dir})`;
	const fromRegistry =
		(dir === published || dir.startsWith(`${published}_`)) &&
		inside.join("/") === `node_modules/${name}`;
	return fromRegistry
		? undefined
		: `${shown(install, path)}, not ${name}@${version} from the registry`;
};

/** Whether `path` is one of the installed copies of the released package `name`, which are checked. */
const isCopy = (install: Install, name: string, path: string) =>
	install.copies.get(name)?.has(realpathSync(path)) === true;

interface Manifest {
	readonly version?: unknown;
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
	readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

/** Where pnpm links the commands of a package's dependencies, inside the package's folder. */
const COMMAND_LINKS = "node_modules/.bin/";

/** How one installed copy differs from the package the release holds. */
const differences = async (
	install: Install,
	copy: Copy,
	released: ReleasedPackage,
	release: Release,
): Promise<string[]> => {
	const manifestFile = join(copy.folder, "package.json");
	if (!existsSync(manifestFile)) return [`${copy.name} (${copy.dir}): has no package.json`];
	const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
	const label = `${copy.name}@${String(manifest.version)} (${copy.dir})`;
	// Another version is another package: its files and peers say nothing more about the release.
	if (manifest.version !== release.version) return [`${label}: the release is ${release.version}`];

	const found: string[] = [];
	const installed = await filesOf(copy.folder);
	if (copy.name === "@loopbacktools/server") delete installed[RELEASE_FILE];
	// pnpm writes a shim for each command of the package's dependencies into the copy it installs,
	// under `node_modules/.bin`; no tarball holds them, and nothing a deployment runs reads them.
	for (const path of Object.keys(installed)) {
		if (path.startsWith(COMMAND_LINKS)) delete installed[path];
	}
	const paths = [
		...new Set([...Object.keys(installed), ...Object.keys(released.files)]),
	].toSorted();
	for (const path of paths) {
		const digest = installed[path];
		const expected = released.files[path];
		if (digest === undefined) found.push(`${label}: ${path} is missing`);
		else if (expected === undefined) found.push(`${label}: ${path} is not in the release`);
		else if (digest !== expected) found.push(`${label}: ${path} differs from the release`);
	}

	// An optional peer the install leaves out is code that never runs.
	const optional = (peer: string) => manifest.peerDependenciesMeta?.[peer]?.optional === true;
	const peers = Object.keys(manifest.peerDependencies ?? {});
	found.push(...resolutions(install, copy, label, peers, release.peers, optional));
	const isSibling = (name: string) => RELEASED.some((sibling) => sibling === name);
	const dependencies = Object.keys(manifest.dependencies ?? {});
	const others = dependencies.filter((name) => !isSibling(name));
	found.push(...resolutions(install, copy, label, others, release.dependencies, () => false));
	// The released packages depend on one another at the release's version. Each must import one of
	// the installed copies, whose files are checked as their own, and nothing else in its place.
	for (const sibling of dependencies.filter(isSibling).toSorted()) {
		const resolved = resolvedFolder(copy.folder, sibling);
		if (resolved === undefined) {
			found.push(
				`${label}: ${sibling} does not resolve, the release was tested with ${release.version}`,
			);
		} else if (!isCopy(install, sibling, resolved)) {
			found.push(
				`${label}: ${sibling} resolves to ${shown(install, resolved)}, not an installed copy of the release`,
			);
		}
	}
	return found;
};

/**
 * How each of `names` resolves from a copy, where it is not the package pnpm installed at the
 * version the release was tested with.
 */
const resolutions = (
	install: Install,
	copy: Copy,
	label: string,
	names: readonly string[],
	tested: Readonly<Record<string, string>>,
	optional: (name: string) => boolean,
) =>
	names.toSorted().flatMap((name) => {
		const expected = tested[name];
		const testedWith =
			expected === undefined
				? "the release was not tested with it"
				: `the release was tested with ${expected}`;
		const resolved = resolvedFolder(copy.folder, name);
		const version = resolved === undefined ? undefined : versionIn(resolved);
		if (resolved === undefined || version === undefined) {
			return optional(name) ? [] : [`${label}: ${name} does not resolve, ${testedWith}`];
		}
		if (version !== expected) return [`${label}: ${name} resolves to ${version}, ${testedWith}`];
		const other = unpublished(install, resolved, name, version);
		return other === undefined ? [] : [`${label}: ${name} resolves to ${other}`];
	});

/**
 * Every way the install under `root` differs from the release it carries, and that release from the
 * one the deployment pins; empty when the install is the pinned release.
 */
export const checkRelease = async (
	root: string,
	release: Release,
	pin: Pin,
): Promise<readonly string[]> => {
	const pinned =
		release.version === pin.version && release.commit === pin.commit
			? []
			: [
					`the installed release is ${release.version} at ${release.commit}, but this deployment pins ${pin.version} at ${pin.commit}`,
				];
	const store = join(root, "node_modules", ".pnpm");
	const dirs = await storeFolders(store);
	const copies = new Map(RELEASED.map((name) => [name, copiesOf(store, dirs, name)] as const));
	const install: Install = {
		root: real(root),
		store: real(store),
		copies: new Map(
			[...copies].map(([name, of]) => [name, new Set(of.map((copy) => realpathSync(copy.folder)))]),
		),
	};
	const released = await Promise.all(
		RELEASED.map(async (name) => {
			const held = release.packages.find((entry) => entry.name === name);
			if (held === undefined) return [`${name} is not in the release`];
			const of = copies.get(name) ?? [];
			if (of.length === 0) return [`${name} is not installed`];
			const found = await Promise.all(of.map((copy) => differences(install, copy, held, release)));
			return found.flat();
		}),
	);
	// What the deployment itself imports: the links in the root's node_modules, and in each of its
	// workspace's packages', each to an installed copy of the release.
	const { importers, unrecorded } = importersOf(root);
	const workspace = unrecorded
		? [
				`the workspace's packages can't be found: ${WORKSPACE_STATE} is missing, unreadable or out of date (run pnpm install)`,
			]
		: [];
	// Every other package in the store imports a released package through its own folder's links, or
	// through the store's hoisted ones. A released copy's links to the others are its dependencies,
	// already held to the copies above, and its link to itself is itself.
	const held = new Set([...copies.values()].flat().map((copy) => copy.dir));
	const modules = [
		...dirs
			.filter((dir) => !held.has(dir) && dir !== "node_modules")
			.map((dir) => join(install.store, dir, "node_modules")),
		join(install.store, "node_modules"),
		...importers.map((importer) => join(importer, "node_modules")),
	];
	const links = modules.flatMap((folder) =>
		RELEASED.flatMap((name) => {
			const at = join(folder, name);
			if (!existsSync(at) || isCopy(install, name, at)) return [];
			const path = relative(install.root, at).split(sep).join("/");
			return [`${path} resolves to ${shown(install, at)}, not an installed copy of the release`];
		}),
	);
	// A superseded package is installed when it is in the store, or linked into an importer or a
	// package in the store, as a workspace's own package is.
	const superseded = SUPERSEDED.flatMap((name, at) =>
		copiesOf(store, dirs, name).length > 0 ||
		modules.some((folder) => existsSync(join(folder, name)))
			? [`${name} is installed: it is superseded by ${RELEASED[at]}`]
			: [],
	);
	return [...pinned, ...released.flat(), ...workspace, ...links, ...superseded];
};
