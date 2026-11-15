/**
 * Packs a release: the contract, the server and the client, built from the commit checked out, as
 * `pnpm publish` would send them, with the manifest of the release in the server's tarball. A
 * deployment's install is held to that manifest by `@loopbacktools/server/release`.
 *
 *     pnpm pack:release
 *
 * The tarballs are written to `release/`. The manifest hashes every file of each tarball, the
 * package.json pnpm rewrites at pack time included, so it is packed from a clean checkout only, after
 * a frozen install of the lockfile it holds. The last line printed is the pin a deployment holds its
 * install to: the version, the commit, and the sha256 of the manifest's bytes.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	digestOf,
	filesOf,
	RELEASE_FILE,
	RELEASED,
	type Release,
	type ReleasedPackage,
	resolvedFolder,
	resolvedVersion,
} from "../packages/server/src/release/check.ts";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "release");

type Name = ReleasedPackage["name"];

/** Each released package's folder in the workspace. */
const FOLDERS: Readonly<Record<Name, string>> = {
	"@loopbacktools/contract": "packages/contract",
	"@loopbacktools/server": "packages/server",
	"@loopbacktools/client": "packages/client",
};

/**
 * What each tarball must hold, as path prefixes. The code generated from the contract is not
 * committed, so a change to what a package ships could leave it behind without anything failing.
 */
const MUST_SHIP: Readonly<Record<Name, readonly string[]>> = {
	"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
	"@loopbacktools/server": ["dist/src/edge/generated/", "dist/src/release/"],
	"@loopbacktools/client": ["dist/src/"],
};

/** Why a release was not packed. */
class Refusal extends Error {}

interface Manifest {
	readonly version: string;
	readonly files: readonly string[];
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
}

const manifestOf = (name: Name) =>
	JSON.parse(readFileSync(join(root, FOLDERS[name], "package.json"), "utf8")) as Manifest;

/** Runs a command with its output shown. */
const run = (command: string, args: readonly string[], cwd = root) => {
	execFileSync(command, args, { cwd, stdio: "inherit" });
};

/** Runs a command and returns what it prints. */
const read = (command: string, args: readonly string[], cwd = root) =>
	execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

/** Packs the package in `folder` into `destination`, as `pnpm publish` packs it, and returns the tarball. */
const pack = (name: Name, destination: string) => {
	const printed = read(
		"pnpm",
		["pack", "--pack-destination", destination, "--json"],
		join(root, FOLDERS[name]),
	);
	const { filename } = JSON.parse(printed) as { filename: string };
	return resolve(destination, filename);
};

/** Every file in a tarball, by its path inside the package, to its sha256, unpacked in `scratch`. */
const contentsOf = async (tarball: string, scratch: string) => {
	const into = mkdtempSync(join(scratch, "unpacked-"));
	run("tar", ["-xzf", tarball, "-C", into]);
	return filesOf(join(into, "package"));
};

/**
 * Each package the released packages name in a field of their manifests, at the version this
 * workspace installs for them, which is the one their tests ran against.
 */
const testedVersions = (
	field: (name: Name) => Readonly<Record<string, string>> | undefined,
	what: string,
	folders: Map<string, Set<string>>,
	include: (name: string) => boolean = () => true,
) => {
	const versions: Record<string, string> = {};
	for (const name of RELEASED) {
		for (const named of Object.keys(field(name) ?? {}).filter(include)) {
			const from = join(root, FOLDERS[name]);
			const resolved = resolvedVersion(from, named);
			const folder = resolvedFolder(from, named);
			if (resolved === undefined || folder === undefined) {
				throw new Refusal(`${named}, ${what} of ${name}, is not installed in this workspace`);
			}
			if (versions[named] !== undefined && versions[named] !== resolved) {
				throw new Refusal(`${named} resolves to both ${versions[named]} and ${resolved} here`);
			}
			versions[named] = resolved;
			const tested = `${named}@${resolved}`;
			folders.set(tested, (folders.get(tested) ?? new Set()).add(realpathSync(folder)));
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
			throw new Refusal(`${tested} is installed with different files in this workspace`);
		}
		contents[tested] = digest;
	}
	return Object.fromEntries(Object.entries(contents).toSorted(byKey));
};

const packRelease = async (scratch: string) => {
	// Everything the tarballs hold comes from the commit: the packages, and the workspace's catalog,
	// TypeScript settings and licence they are built and packed with.
	const changes = read("git", ["status", "--porcelain"]);
	if (changes !== "") {
		throw new Refusal(
			`commit or stash these first; a release is packed from a commit:\n${changes}`,
		);
	}
	const commit = read("git", ["rev-parse", "HEAD"]).trim();

	const versions = new Set(RELEASED.map((name) => manifestOf(name).version));
	const [version] = versions;
	if (versions.size !== 1 || version === undefined) {
		throw new Refusal(`the packages are released at one version, not ${[...versions].join(", ")}`);
	}

	// What git ignores in the packages is generated or built: remove it, so that nothing an earlier
	// build left ships, and generate and build it again from the commit.
	const outputs = read("git", [
		"ls-files",
		"--others",
		"--ignored",
		"--exclude-standard",
		"--directory",
		"--",
		...RELEASED.flatMap((name) =>
			["src", ...manifestOf(name).files].map((entry) => `${FOLDERS[name]}/${entry}`),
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
	run("pnpm", ["install", "--frozen-lockfile"]);
	const installed = read("git", ["status", "--porcelain"]);
	if (installed !== "") {
		throw new Refusal(
			`installing changed the commit's files, so it is not the release:\n${installed}`,
		);
	}
	run("pnpm", ["generate"]);
	run("pnpm", ["-r", "build"]);

	// The server's manifest is in its own tarball, so the server is packed once to learn its files,
	// and again with the manifest of all three.
	const tarballs = RELEASED.map((name) =>
		pack(name, name === "@loopbacktools/server" ? scratch : out),
	);
	const packages: ReleasedPackage[] = await Promise.all(
		RELEASED.map(async (name, at) => {
			const files = await contentsOf(tarballs[at] as string, scratch);
			for (const prefix of MUST_SHIP[name]) {
				if (!Object.keys(files).some((path) => path.startsWith(prefix))) {
					throw new Refusal(`${name}'s tarball holds nothing under ${prefix}`);
				}
			}
			return { name, files };
		}),
	);

	const folders = new Map<string, Set<string>>();
	const peers = testedVersions((name) => manifestOf(name).peerDependencies, "a peer", folders);
	// The released packages depend on one another at the release's version, and are hashed.
	const dependencies = testedVersions(
		(name) => manifestOf(name).dependencies,
		"a dependency",
		folders,
		(dependency) => !RELEASED.some((released) => released === dependency),
	);
	const release: Release = {
		version,
		commit,
		packages,
		peers,
		dependencies,
		contents: await testedContents(folders),
	};
	const manifest = `${JSON.stringify(release, null, "\t")}\n`;
	writeFileSync(join(root, FOLDERS["@loopbacktools/server"], RELEASE_FILE), manifest);

	// The tarball sent is the one the manifest describes, and it carries the manifest.
	const server = pack("@loopbacktools/server", out);
	const { [RELEASE_FILE]: carried, ...rest } = await contentsOf(server, scratch);
	const described = packages.find((entry) => entry.name === "@loopbacktools/server")?.files;
	if (JSON.stringify(rest) !== JSON.stringify(described)) {
		throw new Refusal(
			"the server packed with its manifest holds files the manifest does not describe",
		);
	}
	if (carried !== sha256(manifest)) {
		throw new Refusal(`the server's tarball does not carry the ${RELEASE_FILE} written for it`);
	}

	console.log(`\nPacked ${version}, from ${commit}, into ${out}:`);
	for (const entry of packages) {
		console.log(`  ${entry.name}: ${Object.keys(entry.files).length} files`);
	}
	const listed = (tested: Readonly<Record<string, string>>) =>
		Object.entries(tested)
			.map(([name, at]) => `${name}@${at}`)
			.join(", ");
	console.log(`Peers tested with: ${listed(release.peers)}.`);
	console.log(`Dependencies tested with: ${listed(release.dependencies)}.`);
	console.log(`Their contents digested: ${Object.keys(release.contents).length} packages.`);
	// What a deployment holds its install to: the manifest's own bytes, as well as what it says.
	const pin = { version, commit, manifest: sha256(manifest) };
	console.log(
		`\nA deployment pins this release, in its call to checkRelease, as:\n  { ${Object.entries(pin)
			.map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
			.join(", ")} }`,
	);
};

const scratch = mkdtempSync(join(tmpdir(), "pack-release-"));
try {
	await packRelease(scratch);
} catch (error) {
	if (!(error instanceof Refusal)) throw error;
	console.error(`pack-release: ${error.message}`);
	process.exitCode = 1;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
