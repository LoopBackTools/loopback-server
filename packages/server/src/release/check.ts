import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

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
 * The version of `name` that code in `folder` imports, or `undefined` when it resolves to nothing.
 * `import` takes the first `node_modules/<name>` folder up from the importing file, and nothing else:
 * not `NODE_PATH`, which pnpm points at its hoisted packages while it runs a script, nor the global
 * folders `require` also searches. So this walks up the folders itself.
 */
export const resolvedVersion = (folder: string, name: string): string | undefined => {
	for (let at = folder; ; at = dirname(at)) {
		const found = join(at, "node_modules", name);
		if (existsSync(found)) {
			const manifest = join(found, "package.json");
			if (!existsSync(manifest)) return undefined;
			const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };
			return typeof version === "string" ? version : undefined;
		}
		if (dirname(at) === at) return undefined;
	}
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
	found.push(...resolutions(copy, label, peers, release.peers, optional));
	// The released packages depend on one another at the release's version, and their files are
	// checked as their own copies.
	const dependencies = Object.keys(manifest.dependencies ?? {}).filter(
		(name) => !RELEASED.some((sibling) => sibling === name),
	);
	found.push(...resolutions(copy, label, dependencies, release.dependencies, () => false));
	return found;
};

/** How each of `names` resolves from a copy, where it is not the version the release was tested with. */
const resolutions = (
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
		const version = resolvedVersion(copy.folder, name);
		if (version === undefined) {
			return optional(name) ? [] : [`${label}: ${name} does not resolve, ${testedWith}`];
		}
		return version === expected ? [] : [`${label}: ${name} resolves to ${version}, ${testedWith}`];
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
	const released = await Promise.all(
		RELEASED.map(async (name) => {
			const held = release.packages.find((entry) => entry.name === name);
			if (held === undefined) return [`${name} is not in the release`];
			const copies = copiesOf(store, dirs, name);
			if (copies.length === 0) return [`${name} is not installed`];
			const found = await Promise.all(copies.map((copy) => differences(copy, held, release)));
			return found.flat();
		}),
	);
	const superseded = SUPERSEDED.flatMap((name, at) =>
		copiesOf(store, dirs, name).length > 0
			? [`${name} is installed: it is superseded by ${RELEASED[at]}`]
			: [],
	);
	return [...pinned, ...released.flat(), ...superseded];
};
