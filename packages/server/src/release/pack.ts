import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
	digestOf,
	filesOf,
	type Pin,
	problemWith,
	RELEASE_FILE,
	type Release,
	type ReleasedPackage,
	resolvedFolder,
	resolvedVersion,
} from "./check.ts";

/** Why a release was not packed. */
export class PackRefusal extends Error {}

/** A line to pack, and the workspace it is packed from. */
export interface PackOptions {
	/** The workspace the packages are built in: a git checkout, installed from its lockfile. */
	readonly root: string;
	/** Where the tarballs are written. Whatever is there is removed first. */
	readonly out: string;
	/** The package whose tarball carries the manifest. */
	readonly carrier: string;
	/** Each package of the line, in the order they depend on each other, to its folder in `root`. */
	readonly folders: Readonly<Record<string, string>>;
	/**
	 * What a package's tarball must hold, as path prefixes. Code generated or built from a commit is
	 * not committed, so a change to what a package ships could leave it behind without anything failing.
	 */
	readonly mustShip: Readonly<Record<string, readonly string[]>>;
	/** The packages the line's packages replaced. */
	readonly superseded: readonly string[];
	/**
	 * The revision of the contract still being built, if one is (`OPEN_REVISION`): its shapes can
	 * still change, and a published revision can't be taken back, so no line is packed while one is.
	 */
	readonly openRevision?: number | undefined;
}

interface Manifest {
	readonly name: string;
	readonly version: string;
	readonly files: readonly string[];
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
}

/** Runs a command in `cwd` with its output shown. */
const run = (cwd: string, command: string, args: readonly string[]) => {
	execFileSync(command, args, { cwd, stdio: "inherit" });
};

/** Runs a command in `cwd` and returns what it prints. */
const read = (cwd: string, command: string, args: readonly string[]) =>
	execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

const byKey = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) =>
	a < b ? -1 : 1;

/**
 * Each peer the packages declare, other than one another, to the range they declare for it, from the
 * manifests their tarballs hold. A line takes a peer that another line releases at any version in
 * that range, so a peer two of them declare with different ranges is refused, naming both.
 */
export const peerRangesOf = (
	manifests: readonly {
		readonly name: string;
		readonly peerDependencies?: Readonly<Record<string, string>>;
	}[],
): Record<string, string> => {
	const own = new Set(manifests.map(({ name }) => name));
	const ranges = new Map<string, { readonly range: string; readonly by: string }>();
	for (const { name, peerDependencies } of manifests) {
		for (const [peer, range] of Object.entries(peerDependencies ?? {})) {
			if (own.has(peer)) continue;
			const declared = ranges.get(peer);
			if (declared !== undefined && declared.range !== range) {
				throw new PackRefusal(
					`${peer} is declared ${declared.range} by ${declared.by} and ${range} by ${name}: declare one range`,
				);
			}
			ranges.set(peer, declared ?? { range, by: name });
		}
	}
	return Object.fromEntries(
		[...ranges].map(([peer, { range }]) => [peer, range] as const).toSorted(byKey),
	);
};

/** The line being packed, the workspace it is packed from, and a scratch folder. */
interface Workspace {
	readonly options: PackOptions;
	readonly root: string;
	/** The line's packages, in the order they depend on each other. */
	readonly names: readonly string[];
	readonly scratch: string;
}

const folderOf = ({ root, options }: Workspace, name: string) =>
	join(root, options.folders[name] as string);

const manifestOf = (workspace: Workspace, name: string) =>
	JSON.parse(readFileSync(join(folderOf(workspace, name), "package.json"), "utf8")) as Manifest;

/** Packs the package `name` into `destination`, as `pnpm publish` packs it, and returns the tarball. */
const pack = (workspace: Workspace, name: string, destination: string) => {
	const printed = read(folderOf(workspace, name), "pnpm", [
		"pack",
		"--pack-destination",
		destination,
		"--json",
	]);
	const { filename } = JSON.parse(printed) as { filename: string };
	return resolve(destination, filename);
};

/** What a tarball holds, unpacked in the scratch folder: each file's sha256, and its manifest. */
const unpacked = async ({ root, scratch }: Workspace, tarball: string) => {
	const into = mkdtempSync(join(scratch, "unpacked-"));
	run(root, "tar", ["-xzf", tarball, "-C", into]);
	const folder = join(into, "package");
	const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Manifest;
	return { files: await filesOf(folder), manifest };
};

/**
 * Each package the line's packages name in a field of their manifests, other than one another, at
 * the version this workspace installs for it, which is the one their tests ran against.
 */
const testedVersions = (
	workspace: Workspace,
	field: (manifest: Manifest) => Readonly<Record<string, string>> | undefined,
	what: string,
	folders: Map<string, Set<string>>,
) => {
	const versions: Record<string, string> = {};
	for (const name of workspace.names) {
		const named = Object.keys(field(manifestOf(workspace, name)) ?? {});
		for (const tested of named.filter((of) => !workspace.names.includes(of))) {
			const from = folderOf(workspace, name);
			const resolved = resolvedVersion(from, tested);
			const folder = resolvedFolder(from, tested);
			if (resolved === undefined || folder === undefined) {
				throw new PackRefusal(`${tested}, ${what} of ${name}, is not installed in this workspace`);
			}
			if (versions[tested] !== undefined && versions[tested] !== resolved) {
				throw new PackRefusal(
					`${tested} resolves to both ${versions[tested]} and ${resolved} here`,
				);
			}
			versions[tested] = resolved;
			const at = `${tested}@${resolved}`;
			folders.set(at, (folders.get(at) ?? new Set()).add(realpathSync(folder)));
		}
	}
	return Object.fromEntries(Object.entries(versions).toSorted(byKey));
};

/**
 * The digest of the files of each tested package, from the folders this workspace installs it in.
 * pnpm installs a package once for each set of peers it resolves, so it can be in several; they must
 * hold the same files.
 */
const testedContents = async (folders: ReadonlyMap<string, ReadonlySet<string>>) => {
	const digested = await Promise.all(
		[...folders].map(
			async ([tested, of]) =>
				[tested, new Set(await Promise.all([...of].map((folder) => digestOf(folder))))] as const,
		),
	);
	const contents: Record<string, string> = {};
	for (const [tested, digests] of digested) {
		const [digest] = digests;
		if (digests.size !== 1 || digest === undefined) {
			throw new PackRefusal(`${tested} is installed with different files in this workspace`);
		}
		contents[tested] = digest;
	}
	return Object.fromEntries(Object.entries(contents).toSorted(byKey));
};

const packIn = async (workspace: Workspace): Promise<{ pin: Pin }> => {
	const { root, names } = workspace;
	const { out, carrier, mustShip, superseded } = workspace.options;
	// Everything the tarballs hold comes from the commit: the packages, and the workspace's catalog,
	// TypeScript settings and licence they are built and packed with.
	const changes = read(root, "git", ["status", "--porcelain"]);
	if (changes !== "") {
		throw new PackRefusal(
			`commit or stash these first; a release is packed from a commit:\n${changes}`,
		);
	}
	const commit = read(root, "git", ["rev-parse", "HEAD"]).trim();

	const versions = new Set(names.map((name) => manifestOf(workspace, name).version));
	const [version] = versions;
	if (versions.size !== 1 || version === undefined) {
		throw new PackRefusal(
			`the packages are released at one version, not ${[...versions].join(", ")}`,
		);
	}

	// What git ignores in the packages is generated or built: remove it, so that nothing an earlier
	// build left ships, and generate and build it again from the commit.
	const outputs = read(root, "git", [
		"ls-files",
		"--others",
		"--ignored",
		"--exclude-standard",
		"--directory",
		"--",
		...names.flatMap((name) =>
			["src", ...manifestOf(workspace, name).files].map(
				(entry) => `${workspace.options.folders[name]}/${entry}`,
			),
		),
	]);
	for (const path of outputs.split("\n").filter((line) => line !== "")) {
		rmSync(join(root, path), { recursive: true, force: true });
	}
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out);
	// The install is the lockfile's, exactly: the release is built against it, and the versions and
	// contents it was tested with are read from it. One left from another checkout would bake in what
	// that checkout held.
	run(root, "pnpm", ["install", "--frozen-lockfile"]);
	const installed = read(root, "git", ["status", "--porcelain"]);
	if (installed !== "") {
		throw new PackRefusal(
			`installing changed the commit's files, so it is not the release:\n${installed}`,
		);
	}
	// Each package that generates code does, and each is built.
	run(root, "pnpm", ["-r", "run", "--if-present", "generate"]);
	run(root, "pnpm", ["-r", "build"]);

	// The carrier's manifest is in its own tarball, so the carrier is packed once to learn its files,
	// and again with the manifest of the line.
	const tarballs = names.map((name) =>
		pack(workspace, name, name === carrier ? workspace.scratch : out),
	);
	const packed = await Promise.all(
		names.map(async (name, at) => {
			const { files, manifest } = await unpacked(workspace, tarballs[at] as string);
			for (const prefix of mustShip[name] ?? []) {
				if (!Object.keys(files).some((path) => path.startsWith(prefix))) {
					throw new PackRefusal(`${name}'s tarball holds nothing under ${prefix}`);
				}
			}
			return { released: { name, files } satisfies ReleasedPackage, manifest };
		}),
	);
	const packages = packed.map(({ released }) => released);

	// The line's packages depend on one another at the release's version, and are hashed: they are
	// neither its peers nor its dependencies.
	const folders = new Map<string, Set<string>>();
	const peers = testedVersions(
		workspace,
		(manifest) => manifest.peerDependencies,
		"a peer",
		folders,
	);
	const dependencies = testedVersions(
		workspace,
		(manifest) => manifest.dependencies,
		"a dependency",
		folders,
	);
	const release: Release = {
		version,
		commit,
		carrier,
		packages,
		superseded,
		peers,
		// As the tarballs declare them, with pnpm's `workspace:` and `catalog:` ranges written out.
		peerRanges: peerRangesOf(packed.map(({ manifest }) => manifest)),
		dependencies,
		contents: await testedContents(folders),
	};
	const manifest = `${JSON.stringify(release, null, "\t")}\n`;
	writeFileSync(join(folderOf(workspace, carrier), RELEASE_FILE), manifest);

	// The tarball sent is the one the manifest describes, and it carries the manifest.
	const { files: sent } = await unpacked(workspace, pack(workspace, carrier, out));
	const { [RELEASE_FILE]: carried, ...rest } = sent;
	const described = packages.find((entry) => entry.name === carrier)?.files;
	if (JSON.stringify(rest) !== JSON.stringify(described)) {
		throw new PackRefusal(
			`${carrier} packed with its manifest holds files the manifest does not describe`,
		);
	}
	if (carried !== sha256(manifest)) {
		throw new PackRefusal(`${carrier}'s tarball does not carry the ${RELEASE_FILE} written for it`);
	}

	console.log(`\nPacked ${version}, from ${commit}, into ${out}:`);
	for (const entry of packages) {
		console.log(`  ${entry.name}: ${Object.keys(entry.files).length} files`);
	}
	const listed = (tested: Readonly<Record<string, string>>, between = "@") =>
		Object.entries(tested)
			.map(([name, at]) => `${name}${between}${at}`)
			.join(", ");
	console.log(`Carried by ${carrier}, in its ${RELEASE_FILE}.`);
	console.log(`Superseding: ${superseded.length === 0 ? "nothing" : superseded.join(", ")}.`);
	console.log(`Peers tested with: ${listed(release.peers)}.`);
	console.log(`Peer ranges declared: ${listed(release.peerRanges, " ")}.`);
	console.log(`Dependencies tested with: ${listed(release.dependencies)}.`);
	console.log(`Their contents digested: ${Object.keys(release.contents).length} packages.`);
	// What a deployment holds its install to: the manifest's own bytes, as well as what it says.
	const pin: Pin = { version, commit, manifest: sha256(manifest) };
	console.log(
		`\nA deployment pins this release, in its call to checkReleases, as:\n  { ${Object.entries(pin)
			.map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
			.join(", ")} }`,
	);
	return { pin };
};

/**
 * Where `path` really is: the real path of the nearest folder above it that exists, with the rest of
 * it after. A link anywhere above it leads where the link does.
 */
const really = (path: string): string =>
	existsSync(path) || dirname(path) === path
		? realpathSync(path)
		: join(really(dirname(path)), basename(path));

/** Whether `path` is `folder`, or inside it. */
const within = (path: string, folder: string) =>
	path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/**
 * Why packing into `out` would remove what it must not, or `undefined`: packing empties `out` first,
 * so it may neither hold the workspace nor be in one of the packages' folders.
 */
const outProblem = (root: string, out: string, folders: Readonly<Record<string, string>>) => {
	const at = really(out);
	if (within(really(root), at)) {
		return `the tarballs' folder, ${out}, holds the workspace, which packing would empty`;
	}
	const inside = Object.entries(folders).find(([, folder]) =>
		within(at, really(join(root, folder))),
	);
	return inside === undefined
		? undefined
		: `the tarballs' folder, ${out}, is in ${inside[0]}'s folder, which packing would empty`;
};

/**
 * Packs a release of a line: its packages, built from the commit checked out at `root`, as
 * `pnpm publish` would send them, with the manifest of the release in the carrier's tarball, which
 * `checkReleases` holds a deployment's install to.
 *
 * The tarballs are written to `out`. The manifest hashes every file of each tarball, the package.json
 * pnpm rewrites at pack time included, so it is packed from a clean checkout only, after a frozen
 * install of the lockfile it holds. The last line printed is the pin a deployment holds its install
 * to: the version, the commit, and the sha256 of the manifest's bytes. A line that cannot be released,
 * its contract's revision still open among them, a tarballs' folder that would empty the workspace
 * or a package, or a workspace it cannot be packed from, is refused with a `PackRefusal`.
 */
export const packRelease = async (options: PackOptions): Promise<{ pin: Pin }> => {
	if (options.openRevision !== undefined) {
		throw new PackRefusal(
			`revision ${options.openRevision} of the contract is open: freeze it (pnpm freeze, after setting OPEN_REVISION to undefined) before releasing, as a published revision can't be taken back`,
		);
	}
	const names = Object.keys(options.folders);
	const problem = problemWith({
		carrier: options.carrier,
		packages: names,
		superseded: options.superseded,
	});
	if (problem !== undefined) throw new PackRefusal(problem);
	for (const [name, prefixes] of Object.entries(options.mustShip)) {
		if (!names.includes(name)) {
			throw new PackRefusal(
				`${name} must ship ${prefixes.join(", ")}, but it is not one of the packages`,
			);
		}
	}
	const root = resolve(options.root);
	const out = resolve(root, options.out);
	const misplaced = outProblem(root, out, options.folders);
	if (misplaced !== undefined) throw new PackRefusal(misplaced);
	const scratch = mkdtempSync(join(tmpdir(), "pack-release-"));
	try {
		return await packIn({ options: { ...options, out }, root, names, scratch });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
};
