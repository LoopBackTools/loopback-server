/**
 * Packs a release: the contract, the server and the client, built from the commit checked out, as
 * `pnpm publish` would send them, with the manifest of the release in the server's tarball. A
 * deployment's install is held to that manifest by `@loopbacktools/server/release`.
 *
 *     pnpm pack:release
 *
 * The tarballs are written to `release/`. The manifest hashes every file of each tarball, the
 * package.json pnpm rewrites at pack time included, so it is packed from a clean checkout only.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	filesOf,
	RELEASE_FILE,
	RELEASED,
	type Release,
	type ReleasedPackage,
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

	// Each peer at the version this workspace installs, which is the one its tests ran against.
	const peers: Record<string, string> = {};
	for (const name of RELEASED) {
		for (const peer of Object.keys(manifestOf(name).peerDependencies ?? {})) {
			const resolved = resolvedVersion(join(root, FOLDERS[name]), peer);
			if (resolved === undefined) {
				throw new Refusal(`${peer}, a peer of ${name}, is not installed in this workspace`);
			}
			if (peers[peer] !== undefined && peers[peer] !== resolved) {
				throw new Refusal(`${peer} resolves to both ${peers[peer]} and ${resolved} here`);
			}
			peers[peer] = resolved;
		}
	}

	const release: Release = {
		version,
		commit,
		packages,
		peers: Object.fromEntries(Object.entries(peers).toSorted(byKey)),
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
	const tested = Object.entries(release.peers).map(([peer, at]) => `${peer}@${at}`);
	console.log(`Tested with ${tested.join(", ")}.`);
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
