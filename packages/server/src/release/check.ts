import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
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
	isStrings(value["dependencies"]) &&
	isStrings(value["contents"]);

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

/** `work` done for each of `items`, at most `limit` at a time, the results in the items' order. */
const pooled = async <T, R>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<R>,
): Promise<R[]> => {
	const results: R[] = [];
	let next = 0;
	const worker = async (): Promise<void> => {
		const at = next;
		next += 1;
		if (at >= items.length) return;
		results[at] = await work(items[at] as T);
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
	/** The digest of each folder hashed so far, by its real path, so each is hashed once. */
	readonly digests: Map<string, Promise<string>>;
}

/** The digest of the package in `folder`, hashed once for each real folder. */
const digestIn = (install: Install, folder: string) => {
	const at = realpathSync(folder);
	const known = install.digests.get(at);
	if (known !== undefined) return known;
	const digest = digestOf(at);
	install.digests.set(at, digest);
	return digest;
};

/** Where `path` really is, from the install's root, with `/` between segments. */
const shown = (install: Install, path: string) =>
	relative(install.root, realpathSync(path)).split(sep).join("/");

/** Whether `path` is one of the installed copies of the released package `name`, which are checked. */
const isCopy = (install: Install, name: string, path: string) =>
	install.copies.get(name)?.has(realpathSync(path)) === true;

interface Manifest {
	readonly version?: unknown;
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
	readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

/**
 * How the manifest a copy of the server carries differs from the one the deployment pins, by the
 * sha256 of its bytes. Every other rule reads the release from a manifest; this one holds the
 * manifest itself to the pin.
 */
const manifestDifference = async (folder: string, label: string, pin: Pin) => {
	const file = join(folder, RELEASE_FILE);
	if (!existsSync(file)) {
		return [`${label}: ${RELEASE_FILE} is missing, and this deployment pins ${pin.manifest}`];
	}
	const digest = createHash("sha256")
		.update(await readFile(file))
		.digest("hex");
	return digest === pin.manifest
		? []
		: [`${label}: ${RELEASE_FILE} has sha256 ${digest}, but this deployment pins ${pin.manifest}`];
};

/** How one installed copy differs from the package the release holds, and its manifest from the pin. */
const differences = async (
	install: Install,
	copy: Copy,
	released: ReleasedPackage,
	release: Release,
	pin: Pin,
): Promise<string[]> => {
	const manifestFile = join(copy.folder, "package.json");
	if (!existsSync(manifestFile)) return [`${copy.name} (${copy.dir}): has no package.json`];
	const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Manifest;
	const label = `${copy.name}@${String(manifest.version)} (${copy.dir})`;
	// Another version is another package: its files and peers say nothing more about the release.
	if (manifest.version !== release.version) return [`${label}: the release is ${release.version}`];

	const found: string[] = [];
	const installed = await filesOf(copy.folder);
	if (copy.name === "@loopbacktools/server") {
		found.push(...(await manifestDifference(copy.folder, label, pin)));
		delete installed[RELEASE_FILE];
	}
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
	found.push(...(await resolutions(install, copy, label, peers, release, "peers", optional)));
	const isSibling = (name: string) => RELEASED.some((sibling) => sibling === name);
	const dependencies = Object.keys(manifest.dependencies ?? {});
	const others = dependencies.filter((name) => !isSibling(name));
	found.push(
		...(await resolutions(install, copy, label, others, release, "dependencies", () => false)),
	);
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
 * How each of `names` resolves from a copy, where it is not the version the release was tested with
 * (from `release[kind]`), holding the files it was tested with. Its contents are what count, not
 * where pnpm put it: a fork from another registry, a folder, a tarball, git or a URL, a package
 * aliased under the name, or a patch, each at the tested version, holds other files.
 */
const resolutions = async (
	install: Install,
	copy: Copy,
	label: string,
	names: readonly string[],
	release: Release,
	kind: "peers" | "dependencies",
	optional: (name: string) => boolean,
) => {
	const found = await Promise.all(
		names.toSorted().map(async (name) => {
			const expected = release[kind][name];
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
			const tested = release.contents[`${name}@${version}`];
			return (await digestIn(install, resolved)) === tested
				? []
				: [`${label}: ${name}@${version} differs from the release's tested contents`];
		}),
	);
	return found.flat();
};

/** The folders of the packages in a store folder's `node_modules`: its own, not the links beside it. */
const packagesIn = async (modules: string): Promise<string[]> => {
	if (!existsSync(modules)) return [];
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

/**
 * Every copy of a released or superseded package bundled inside one of `packages`, at any depth of
 * its own `node_modules`, as `[name, path]`. pnpm links a package's dependencies beside it, not inside
 * it, so what is inside came in the package itself.
 */
const bundledIn = async (packages: readonly string[]) => {
	const names: readonly string[] = [...RELEASED, ...SUPERSEDED];
	const found = await Promise.all(
		packages.map(async (folder) => {
			const modules = join(folder, "node_modules");
			if (!existsSync(modules)) return [];
			const entries = await readdir(modules, { recursive: true, withFileTypes: true });
			return entries.flatMap((entry) => {
				if (!entry.isDirectory() && !entry.isSymbolicLink()) return [];
				const at = join(entry.parentPath, entry.name);
				const path = relative(modules, at).split(sep).join("/");
				const name = names.find((of) => path === of || path.endsWith(`/node_modules/${of}`));
				return name === undefined ? [] : [[name, at] as const];
			});
		}),
	);
	return found.flat();
};

/**
 * Every way the install under `root` differs from the release it carries, and that release from the
 * one the deployment pins; empty when the install is the pinned release.
 *
 * It runs inside the package it checks, so it is a tripwire against drift made through the package
 * manager, not a guard against an install that edits the check itself.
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
		digests: new Map(),
	};
	const released = await Promise.all(
		RELEASED.map(async (name) => {
			const held = release.packages.find((entry) => entry.name === name);
			if (held === undefined) return [`${name} is not in the release`];
			const of = copies.get(name) ?? [];
			if (of.length === 0) return [`${name} is not installed`];
			const found = await Promise.all(
				of.map((copy) => differences(install, copy, held, release, pin)),
			);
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
	const stored = dirs
		.filter((dir) => !held.has(dir) && dir !== "node_modules")
		.map((dir) => join(install.store, dir, "node_modules"));
	const modules = [
		...stored,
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
	// A package in the store can bundle a copy of one of them inside its own folder, where its code
	// imports that copy first.
	const bundles = await bundledIn((await Promise.all(stored.map(packagesIn))).flat());
	const bundled = bundles.flatMap(([name, at]) => {
		if (!RELEASED.some((of) => of === name) || isCopy(install, name, at)) return [];
		const path = relative(install.root, at).split(sep).join("/");
		return [
			lstatSync(at).isSymbolicLink()
				? `${path} resolves to ${shown(install, at)}, not an installed copy of the release`
				: `${path} is bundled, not an installed copy of the release`,
		];
	});
	// A superseded package is installed when it is in the store, linked into an importer or a
	// package in the store, as a workspace's own package is, or bundled in one.
	const superseded = SUPERSEDED.flatMap((name, at) =>
		copiesOf(store, dirs, name).length > 0 ||
		modules.some((folder) => existsSync(join(folder, name))) ||
		bundles.some(([bundledName]) => bundledName === name)
			? [`${name} is installed: it is superseded by ${RELEASED[at]}`]
			: [],
	);
	return [...pinned, ...released.flat(), ...workspace, ...links, ...bundled, ...superseded];
};
