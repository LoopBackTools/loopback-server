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
	problemWith,
	RELEASE_FILE,
	resolvedFolder,
	resolvedVersion,
} from "./check.ts";
import type { Pin, Release, ReleasedPackage } from "./check.ts";
import type { JsonObject } from "./json.ts";
import { formatPin, PinRefusal, SEMVER } from "./pin.ts";

/** Why a release was not packed. */
export class PackRefusal extends Error {}

/**
 * Runs a release script's `work`, as `pnpm pack:release` and `pnpm pack:unreleased` run theirs, here
 * and in each line built on this one: a refusal, a `PackRefusal` or a `PinRefusal`, is told on stderr
 * as `<script>: <why>`, without a stack, and the script exits 1. Anything else is thrown, as a fault
 * is.
 */
export const runReleaseScript = async <A>(
	script: string,
	work: () => Promise<A>,
): Promise<void> => {
	try {
		await work();
	} catch (error) {
		// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for these classes' own instances; a tag or name test would also take another class's error, or a copy
		if (!(error instanceof PackRefusal) && !(error instanceof PinRefusal)) {
			throw error;
		}

		// oxlint-disable-next-line no-console -- the script's refusal is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
		console.error(`${script}: ${error.message}`);
		process.exitCode = 1;
	}
};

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
	readonly mustShip: Readonly<Record<string, ReadonlyArray<string>>>;
	/** The packages the line's packages replaced. */
	readonly superseded: ReadonlyArray<string>;
	/**
	 * The revision still being built of each contract the line ships, by the contract's package,
	 * `undefined` where none is (each contract's `OPEN_REVISION`): its shapes can still change, and a
	 * published revision can't be taken back, so no line is released while any is. The first one open,
	 * in this order, names an unreleased line (`unreleasedVersion`).
	 */
	readonly openRevisions?: Readonly<Record<string, number | undefined>> | undefined;
	/**
	 * Packs the line while a revision of one of its contracts is open, for vendoring it, never for
	 * publishing: every package at `unreleasedVersion`, which names the revision and the commit, and
	 * private, so that publishing refuses it. Refused when no revision is open, as that line is
	 * released instead.
	 */
	readonly unreleased?: boolean | undefined;
}

interface Manifest {
	readonly name: string;
	readonly version: string;
	readonly files: ReadonlyArray<string>;
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
}

/** Runs a command in `cwd` with its output shown. */
const run = (cwd: string, command: string, args: ReadonlyArray<string>) => {
	execFileSync(command, args, { cwd, stdio: "inherit" });
};

/** Runs a command in `cwd` and returns what it prints. */
const read = (cwd: string, command: string, args: ReadonlyArray<string>) =>
	execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

const byKey = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) =>
	a < b ? -1 : 1;

/**
 * The version an unreleased line is packed at: the line's own, with `r<revision>.g<short sha>`
 * appended to its prerelease, or as its prerelease when it has none, so that it names the open
 * revision and the commit and can never pass for a release. `0.8.0-dev.0` becomes
 * `0.8.0-dev.0.r4.g34fd463`, and `0.8.0` becomes `0.8.0-r4.g34fd463`. The `g` keeps the short sha
 * one alphanumeric identifier: one that is all digits with a leading zero is not valid semver.
 * `isUnreleased` and `unreleasedRevision` read the stamp back.
 */
export const unreleasedVersion = (version: string, revision: number, commit: string): string => {
	const parts = SEMVER.exec(version)?.groups;

	if (parts?.["release"] === undefined) {
		throw new PackRefusal(`the line's version, ${version}, is not a semver version`);
	}

	const stamp = `r${revision}.g${commit.slice(0, 7)}`;
	const { release, prerelease, build } = parts;

	return `${release}-${prerelease === undefined ? stamp : `${prerelease}.${stamp}`}${build === undefined ? "" : `+${build}`}`;
};

/**
 * Each peer the packages declare, other than one another, to the range they declare for it, from the
 * manifests their tarballs hold. A line takes a peer that another line releases at any version in
 * that range, so a peer two of them declare with different ranges is refused, naming both.
 */
export const peerRangesOf = (
	manifests: ReadonlyArray<{
		readonly name: string;
		readonly peerDependencies?: Readonly<Record<string, string>>;
	}>,
): Record<string, string> => {
	const own = new Set(manifests.map(({ name }) => name));
	const ranges = new Map<string, { readonly range: string; readonly by: string }>();

	for (const { name, peerDependencies } of manifests) {
		for (const [peer, range] of Object.entries(peerDependencies ?? {})) {
			if (own.has(peer)) {
				continue;
			}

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
	readonly names: ReadonlyArray<string>;
	readonly scratch: string;
}

const folderOf = ({ root, options }: Workspace, name: string) =>
	// SAFETY: every name packed is one of the options' folders' own keys, as packRelease takes the
	// line's names from them.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a name with no folder throws join's TypeError today; a check here would throw its own
	join(root, options.folders[name] as string);

const manifestOf = (workspace: Workspace, name: string) =>
	// SAFETY: a package of the workspace has a package.json, a JSON object that names it, its
	// version and its files, as pnpm packs it by.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: checking its shape would add a refusal, in words of its own, of a package pnpm packs today
	JSON.parse(readFileSync(join(folderOf(workspace, name), "package.json"), "utf8")) as Manifest;

/** Packs the package `name` into `destination`, as `pnpm publish` packs it, and returns the tarball. */
const pack = (workspace: Workspace, name: string, destination: string) => {
	const printed = read(folderOf(workspace, name), "pnpm", [
		"pack",
		"--pack-destination",
		destination,
		"--json",
	]);

	// SAFETY: `pnpm pack --json` prints a JSON object whose filename is the tarball it wrote.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pnpm's output is read as it came: checking its shape would add a refusal, in words of its own, where output without a filename throws resolve's TypeError today
	const { filename } = JSON.parse(printed) as { filename: string };

	return resolve(destination, filename);
};

/** What a tarball holds, unpacked in the scratch folder: each file's sha256, and its manifest. */
const unpacked = async ({ root, scratch }: Workspace, tarball: string) => {
	const into = mkdtempSync(join(scratch, "unpacked-"));
	run(root, "tar", ["-xzf", tarball, "-C", into]);
	const folder = join(into, "package");
	// SAFETY: a tarball pnpm packed holds the package's package.json, a JSON object that names it,
	// its version and its files.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the packed manifest is read as it came: checking its shape would add a refusal, in words of its own, of a tarball pnpm packs today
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

/**
 * Runs `work` with each of the line's packages at `version` in its package.json, where generating,
 * building and pnpm's packing read it, and private, so that `npm publish` and `pnpm publish` refuse
 * the tarballs: an unreleased line is for vendoring, and a published version can't be taken back.
 * Writes each file's own bytes back however `work` ends, so the commit's files are as they were
 * whether packing succeeds or fails.
 */
export const stampedWhile = async <T>(
	workspace: Workspace,
	version: string,
	work: () => Promise<T>,
): Promise<T> => {
	const manifests = workspace.names.map((name) => {
		const file = join(folderOf(workspace, name), "package.json");

		return { file, bytes: readFileSync(file) };
	});

	try {
		for (const { file, bytes } of manifests) {
			// SAFETY: a package.json is a JSON object, spread here whole with its version and privacy
			// stamped over it.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is stamped as it came: checking it's an object would add a refusal, in words of its own, of a manifest that spreads today
			const manifest = JSON.parse(bytes.toString("utf8")) as JsonObject;
			const stamped = { ...manifest, version, private: true };
			writeFileSync(file, `${JSON.stringify(stamped, null, "\t")}\n`);
		}

		return await work();
	} finally {
		for (const { file, bytes } of manifests) {
			writeFileSync(file, bytes);
		}
	}
};

const packIn = async (workspace: Workspace): Promise<{ pin: Pin }> => {
	const { root, names } = workspace;
	const { out } = workspace.options;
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

	const { unreleased } = workspace.options;
	const openRevision = stampOf(workspace.options);

	if (unreleased !== true || openRevision === undefined) {
		return await packedAt(workspace, version, commit);
	}

	// An unreleased line is packed at a version that names the open revision and the commit. It is
	// written into the packages' manifests only now, after the checks of the commit and its install,
	// before the server generates its version from its own, and put back however packing ends.
	const stamped = unreleasedVersion(version, openRevision, commit);

	return await stampedWhile(workspace, stamped, () => packedAt(workspace, stamped, commit));
};

/** Which revisions are open, as a sentence says it: "revision 4 of @x/contract is", or "… are". */
const opened = (open: ReadonlyArray<readonly [string, number]>): string =>
	`${open.map(([contract, revision]) => `revision ${revision} of ${contract}`).join(" and ")} ${open.length === 1 ? "is" : "are"}`;

/** Each contract of the line with a revision still being built, and that revision, in their order. */
const openIn = (options: PackOptions): ReadonlyArray<readonly [string, number]> =>
	Object.entries(options.openRevisions ?? {}).flatMap(([contract, revision]) =>
		revision === undefined ? [] : [[contract, revision] as const],
	);

/** The revision an unreleased line is stamped with: the first still being built, if one is. */
const stampOf = (options: PackOptions): number | undefined => openIn(options)[0]?.[1];

const listed = (tested: Readonly<Record<string, string>>, between = "@") =>
	Object.entries(tested)
		.map(([name, at]) => `${name}${between}${at}`)
		.join(", ");

/** Generates, builds and packs the line, checked out and installed, at `version`, from `commit`. */
const packedAt = async (
	workspace: Workspace,
	version: string,
	commit: string,
): Promise<{ pin: Pin }> => {
	const { root, names } = workspace;
	const { out, carrier, mustShip, superseded, unreleased } = workspace.options;
	// Each package that generates code does, and each is built.
	run(root, "pnpm", ["-r", "run", "--if-present", "generate"]);
	run(root, "pnpm", ["-r", "build"]);

	// The carrier's manifest is in its own tarball, so the carrier is packed once to learn its files,
	// and again with the manifest of the line.
	const tarballs = names.map((name) => ({
		name,
		tarball: pack(workspace, name, name === carrier ? workspace.scratch : out),
	}));

	const packed = await Promise.all(
		tarballs.map(async ({ name, tarball }) => {
			const { files, manifest } = await unpacked(workspace, tarball);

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

	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(
		`\nPacked ${version}${unreleased === true ? ", unreleased" : ""}, from ${commit}, into ${out}:`,
	);

	for (const entry of packages) {
		// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
		console.log(`  ${entry.name}: ${Object.keys(entry.files).length} files`);
	}

	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Carried by ${carrier}, in its ${RELEASE_FILE}.`);
	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Superseding: ${superseded.length === 0 ? "nothing" : superseded.join(", ")}.`);
	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Peers tested with: ${listed(release.peers)}.`);
	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Peer ranges declared: ${listed(release.peerRanges, " ")}.`);
	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Dependencies tested with: ${listed(release.dependencies)}.`);
	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Their contents digested: ${Object.keys(release.contents).length} packages.`);
	// What a deployment holds its install to: the manifest's own bytes, as well as what it says.
	const pin: Pin = { version, commit, manifest: sha256(manifest) };

	const pinned =
		unreleased === true
			? `${opened(openIn(workspace.options))} open, so this line is for vendoring, never for publishing: its packages are private.\nA deployment that vendors it pins it, in its call to checkReleases, as:`
			: "A deployment pins this release, in its call to checkReleases, as:";

	// oxlint-disable-next-line no-console -- the packer's summary is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`\n${pinned}\n  ${formatPin(pin)}`);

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
 * to: the version, the commit, and the sha256 of the manifest's bytes, as `formatPin` writes it and
 * `readPin` reads it back. A line that cannot be released, its contract's revision still open among
 * them, a tarballs' folder that would empty the workspace or a package, or a workspace it cannot be
 * packed from, is refused with a `PackRefusal`.
 *
 * With `unreleased`, it packs a line whose contract's revision is open, for vendoring it: the same
 * tarballs, built and checked the same way, with every package at `unreleasedVersion` and private,
 * written into their manifests after the checkout and install are checked and put back afterwards.
 * It refuses a line with no revision open, which is released instead.
 */
export const packRelease = async (options: PackOptions): Promise<{ pin: Pin }> => {
	const open = openIn(options);

	if (options.unreleased === true) {
		if (open.length === 0) {
			throw new PackRefusal(
				"no revision of the line's contracts is open: pack a release with pnpm pack:release",
			);
		}
	} else if (open.length > 0) {
		throw new PackRefusal(
			`${opened(open)} open: freeze ${open.length === 1 ? "it" : "each"} (pnpm freeze, after setting OPEN_REVISION to undefined) before releasing, as a published revision can't be taken back`,
		);
	}

	const names = Object.keys(options.folders);

	const problem = problemWith({
		carrier: options.carrier,
		packages: names,
		superseded: options.superseded,
	});

	if (problem !== undefined) {
		throw new PackRefusal(problem);
	}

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

	if (misplaced !== undefined) {
		throw new PackRefusal(misplaced);
	}

	const scratch = mkdtempSync(join(tmpdir(), "pack-release-"));

	try {
		return await packIn({ options: { ...options, out }, root, names, scratch });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
};
