import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseIn } from "../../src/release/check.ts";
import { checkRelease, type Release, SUPERSEDED } from "../../src/release/index.ts";

const VERSION = "0.8.0-dev.0";
const CONTRACT = "@loopbacktools/contract";
const SERVER = "@loopbacktools/server";
const CLIENT = "@loopbacktools/client";

const manifest = (name: string, fields: Record<string, unknown> = {}) =>
	`${JSON.stringify({ name, version: VERSION, type: "module", peerDependencies: { effect: "^4.1.4" }, ...fields }, null, 2)}\n`;

/** What each released package holds: its files, by their path inside it. */
const CONTENTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	[CONTRACT]: {
		"package.json": manifest(CONTRACT, {
			peerDependencies: { "@typespec/compiler": "^1.17.0", effect: "^4.1.4" },
			peerDependenciesMeta: { "@typespec/compiler": { optional: true } },
		}),
		"dist/src/index.js": "export const REVISION = 3;\n",
	},
	[SERVER]: {
		"package.json": manifest(SERVER, {
			dependencies: {
				[CONTRACT]: VERSION,
				"@hono/zod-validator": "0.9.1",
				hono: "4.13.14",
				"secure-json-parse": "4.1.1+build.7",
			},
		}),
		"dist/package.json": manifest(SERVER),
		"dist/src/rpc.js": "export const RPC = 3;\n",
		"dist/src/edge/http.js": "export const http = () => {};\n",
		"dist/src/edge/generated/app.gen.js": "export const routes = [];\n",
	},
	[CLIENT]: {
		"package.json": manifest(CLIENT, { dependencies: { [CONTRACT]: VERSION } }),
		"dist/src/index.js": "export const client = () => {};\n",
	},
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A package as the registry has it in the fixture: its manifest, and a module. */
const registryFiles = (name: string, version: string): Readonly<Record<string, string>> => ({
	"package.json": JSON.stringify({ name, version }),
	"index.js": `export default ${JSON.stringify(`${name}@${version}`)};\n`,
});

/**
 * The digest of a package's files, as the release records it: the sha256 of one
 * `<sha256 of the file>  <path>` line per file, in path order.
 */
const digestOf = (files: Readonly<Record<string, string>>) =>
	sha256(
		Object.keys(files)
			.toSorted()
			.map((path) => `${sha256(files[path] ?? "")}  ${path}\n`)
			.join(""),
	);

/** Each dependency and peer of the fixture's release, at the version it was tested with. */
const TESTED: readonly (readonly [string, string])[] = [
	["@typespec/compiler", "1.17.0"],
	["effect", "4.1.4"],
	["@hono/zod-validator", "0.9.1"],
	["hono", "4.13.14"],
	["secure-json-parse", "4.1.1+build.7"],
];

const RELEASE: Release = {
	version: VERSION,
	commit: "9df11f4c0ffee0000000000000000000000000000",
	packages: [CONTRACT, SERVER, CLIENT].map((name) => ({
		name: name as Release["packages"][number]["name"],
		files: Object.fromEntries(
			Object.entries(CONTENTS[name] ?? {}).map(([path, text]) => [path, sha256(text)]),
		),
	})),
	peers: { "@typespec/compiler": "1.17.0", effect: "4.1.4" },
	dependencies: {
		"@hono/zod-validator": "0.9.1",
		hono: "4.13.14",
		"secure-json-parse": "4.1.1+build.7",
	},
	contents: Object.fromEntries(
		TESTED.map(([name, version]) => [`${name}@${version}`, digestOf(registryFiles(name, version))]),
	),
};

/** The manifest as the server's copy carries it, byte for byte. */
const MANIFEST = JSON.stringify(RELEASE);

/** The release a deployment pins: the one installed, down to its manifest's bytes. */
const PIN = { version: VERSION, commit: RELEASE.commit, manifest: sha256(MANIFEST) };

/** The folder pnpm's virtual store gives a copy of `name` at `version`, resolved with `effect`. */
const dirOf = (name: string, version: string, effect: string) =>
	`${name.replace("/", "+")}@${version}_effect@${effect}`;

const SIBLING_DIR = dirOf(CONTRACT, VERSION, "4.1.4");

let root: string;
const store = () => join(root, "node_modules", ".pnpm");
const folderOf = (dir: string, name: string) => join(store(), dir, "node_modules", name);

/** Writes `files` into the virtual store as the copy of `name` in `dir`. */
const place = async (dir: string, name: string, files: Readonly<Record<string, string>>) => {
	for (const [path, text] of Object.entries(files)) {
		const file = join(folderOf(dir, name), path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, text);
	}
};

/** Points the link at `at` to `to`, replacing a link already there. */
const relink = async (at: string, to: string) => {
	await rm(at, { force: true });
	await mkdir(dirname(at), { recursive: true });
	await symlink(to, at, "dir");
};

/**
 * Links `name` at `version` beside the copy in `dir`, as pnpm links what it resolved for it, from
 * the virtual store's folder `target`.
 */
const link = async (
	dir: string,
	name: string,
	version: string,
	target = `${name.replace("/", "+")}@${version}`,
	files = registryFiles(name, version),
) => {
	await place(target, name, files);
	await relink(folderOf(dir, name), folderOf(target, name));
};

/** hono 4.13.14 with one line changed, as a fork or a patch has it. */
const FORKED_HONO = {
	...registryFiles("hono", "4.13.14"),
	"index.js": 'export default "hono@4.13.14, changed";\n',
};
const HONO_DIFFERS = "hono@4.13.14 differs from the release's tested contents";

/** Writes a package outside the virtual store, at `path` under the install's root, as a fork is. */
const fork = async (path: string, name: string, version: string) => {
	const folder = join(root, path);
	await mkdir(folder, { recursive: true });
	await writeFile(join(folder, "package.json"), JSON.stringify({ name, version }));
	return folder;
};

/** Installs `name` from the release's contents in `dir`, beside `effect` and its dependencies. */
const installCopy = async (name: string, dir: string, effect: string) => {
	await place(dir, name, CONTENTS[name] ?? {});
	await link(dir, "effect", effect);
	if (name === CONTRACT) return;
	// The contract the server and the client depend on is the release's copy of it.
	await relink(folderOf(dir, CONTRACT), folderOf(SIBLING_DIR, CONTRACT));
	if (name !== SERVER) return;
	await link(dir, "hono", "4.13.14");
	// pnpm names a package's folder for its peers' resolutions too: here, hono's.
	await link(dir, "@hono/zod-validator", "0.9.1", "@hono+zod-validator@0.9.1_hono@4.13.14");
	// A version with build metadata is stored without it.
	await link(dir, "secure-json-parse", "4.1.1+build.7", "secure-json-parse@4.1.1");
	// The server carries the manifest of its release beside its package.json.
	await place(dir, name, { "release.json": MANIFEST });
};

/**
 * Installs the release as pnpm does: each package once, its peer `effect` at the version tested,
 * and linked from the root's `node_modules`, as a deployment that depends on all three has them.
 */
const installRelease = async () => {
	for (const name of [CONTRACT, SERVER, CLIENT]) {
		const dir = dirOf(name, VERSION, "4.1.4");
		await installCopy(name, dir, "4.1.4");
		await relink(join(root, "node_modules", name), folderOf(dir, name));
	}
};

const SERVER_DIR = dirOf(SERVER, VERSION, "4.1.4");
const SERVER_COPY = `${SERVER}@${VERSION} (${SERVER_DIR})`;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "release-check-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("the check that an install is the release", () => {
	it("a clean install has nothing to report", async () => {
		await installRelease();
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([]);
	});

	it("an edited file is named", async () => {
		await installRelease();
		await writeFile(
			join(folderOf(SERVER_DIR, SERVER), "dist/src/edge/http.js"),
			"export const http = () => 1;\n",
		);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: dist/src/edge/http.js differs from the release`,
		]);
	});

	it("an extra file is named", async () => {
		await installRelease();
		await place(SERVER_DIR, SERVER, { "dist/src/extra.js": "export {};\n" });
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: dist/src/extra.js is not in the release`,
		]);
	});

	it("a missing file is named", async () => {
		await installRelease();
		await rm(join(folderOf(SERVER_DIR, SERVER), "dist/src/rpc.js"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: dist/src/rpc.js is missing`,
		]);
	});

	it("another version is named", async () => {
		await installRelease();
		const dir = dirOf(CLIENT, "0.7.1", "4.1.4");
		await installCopy(CLIENT, dir, "4.1.4");
		await place(dir, CLIENT, {
			"package.json": `${JSON.stringify({ name: CLIENT, version: "0.7.1" })}\n`,
		});
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${CLIENT}@0.7.1 (${dir}): the release is ${VERSION}`,
		]);
	});

	it("a peer at another version is named, and the copy by its folder", async () => {
		await installRelease();
		// A second copy of the same version, which pnpm installs for another resolution of its peer.
		const dir = dirOf(SERVER, VERSION, "4.1.3");
		await installCopy(SERVER, dir, "4.1.3");
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER}@${VERSION} (${dir}): effect resolves to 4.1.3, the release was tested with 4.1.4`,
		]);
	});

	it("a peer that does not resolve is named", async () => {
		await installRelease();
		const dir = dirOf(CLIENT, VERSION, "4.1.4");
		await rm(folderOf(dir, "effect"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${CLIENT}@${VERSION} (${dir}): effect does not resolve, the release was tested with 4.1.4`,
		]);
	});

	it("an optional peer is held to the release once it is installed", async () => {
		await installRelease();
		const dir = dirOf(CONTRACT, VERSION, "4.1.4");
		await link(dir, "@typespec/compiler", "1.16.0");
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${CONTRACT}@${VERSION} (${dir}): @typespec/compiler resolves to 1.16.0, the release was tested with 1.17.0`,
		]);
	});

	it("a package not installed is named", async () => {
		await installRelease();
		await rm(join(store(), dirOf(CLIENT, VERSION, "4.1.4")), { recursive: true });
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${CLIENT} is not installed`]);
	});

	it("an install with nothing in it names every package", async () => {
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${CONTRACT} is not installed`,
			`${SERVER} is not installed`,
			`${CLIENT} is not installed`,
		]);
	});

	it("a copy without a package.json is named", async () => {
		await installRelease();
		await rm(join(folderOf(SERVER_DIR, SERVER), "package.json"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER} (${SERVER_DIR}): has no package.json`,
		]);
	});

	it("sets aside only the server's own release.json", async () => {
		await installRelease();
		const dir = dirOf(CLIENT, VERSION, "4.1.4");
		await place(dir, CLIENT, { "release.json": JSON.stringify(RELEASE) });
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${CLIENT}@${VERSION} (${dir}): release.json is not in the release`,
		]);
	});

	it("sets aside the commands pnpm links into a copy, and nothing else in its node_modules", async () => {
		await installRelease();
		const dir = dirOf(CONTRACT, VERSION, "4.1.4");
		// pnpm writes a shim for each command of the package's dependencies into its own folder.
		await place(dir, CONTRACT, {
			"node_modules/.bin/tsp": '#!/bin/sh\nexec node "$basedir/../@typespec/compiler/cmd/tsp.js"\n',
			"node_modules/left-pad/index.js": "export default () => {};\n",
		});
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${CONTRACT}@${VERSION} (${dir}): node_modules/left-pad/index.js is not in the release`,
		]);
	});

	it("a release other than the pinned version is named", async () => {
		await installRelease();
		expect(await checkRelease(root, RELEASE, { ...PIN, version: "0.8.0-dev.1" })).toEqual([
			`the installed release is ${VERSION} at ${RELEASE.commit}, but this deployment pins 0.8.0-dev.1 at ${RELEASE.commit}`,
		]);
	});

	it("a release from another commit is named first, beside the rest", async () => {
		await installRelease();
		await writeFile(
			join(folderOf(SERVER_DIR, SERVER), "dist/src/edge/http.js"),
			"export const http = () => 1;\n",
		);
		// A fork packed the same way carries a manifest of its own, which its files match.
		const pinned = "09313d7ac7dbc8c6f60248f86f9ab7b4f162cb3b";
		expect(await checkRelease(root, RELEASE, { ...PIN, commit: pinned })).toEqual([
			`the installed release is ${VERSION} at ${RELEASE.commit}, but this deployment pins ${VERSION} at ${pinned}`,
			`${SERVER_COPY}: dist/src/edge/http.js differs from the release`,
		]);
	});

	it("a patch that rewrites the manifest to match its own files is named", async () => {
		await installRelease();
		const folder = folderOf(SERVER_DIR, SERVER);
		const changed = "export const http = () => 1;\n";
		await writeFile(join(folder, "dist/src/edge/http.js"), changed);
		// The patch writes a manifest its own files match into the same copy, which is the one a
		// deployment's test reads.
		const forged = JSON.stringify({
			...RELEASE,
			packages: RELEASE.packages.map((entry) =>
				entry.name === SERVER
					? { ...entry, files: { ...entry.files, "dist/src/edge/http.js": sha256(changed) } }
					: entry,
			),
		});
		await writeFile(join(folder, "release.json"), forged);
		expect(await checkRelease(root, releaseIn(folder), PIN)).toEqual([
			`${SERVER_COPY}: release.json has sha256 ${sha256(forged)}, but this deployment pins ${PIN.manifest}`,
		]);
	});

	it("a server copy without its manifest is named", async () => {
		await installRelease();
		await rm(join(folderOf(SERVER_DIR, SERVER), "release.json"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: release.json is missing, and this deployment pins ${PIN.manifest}`,
		]);
	});

	it("a dependency at another version is named", async () => {
		await installRelease();
		await rm(folderOf(SERVER_DIR, "hono"));
		await link(SERVER_DIR, "hono", "4.13.13");
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: hono resolves to 4.13.13, the release was tested with 4.13.14`,
		]);
	});

	it("a dependency that does not resolve is named", async () => {
		await installRelease();
		await rm(folderOf(SERVER_DIR, "hono"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: hono does not resolve, the release was tested with 4.13.14`,
		]);
	});

	it("a copy's dependency on a released package outside the store is named", async () => {
		await installRelease();
		await relink(folderOf(SERVER_DIR, CONTRACT), await fork("fork/contract", CONTRACT, VERSION));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: ${CONTRACT} resolves to fork/contract, not an installed copy of the release`,
		]);
	});

	it("a copy's dependency on a released package that does not resolve is named", async () => {
		await installRelease();
		// Without its own link, the server would import the root's.
		await rm(folderOf(SERVER_DIR, CONTRACT));
		await rm(join(root, "node_modules", CONTRACT));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${SERVER_COPY}: ${CONTRACT} does not resolve, the release was tested with ${VERSION}`,
		]);
	});

	it("the root's link to a released package outside the store is named", async () => {
		await installRelease();
		const forked = await fork("fork/contract", CONTRACT, VERSION);
		await relink(join(root, "node_modules", CONTRACT), forked);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`node_modules/${CONTRACT} resolves to fork/contract, not an installed copy of the release`,
		]);
	});

	it("a workspace package's link to a released package outside the store is named", async () => {
		await installRelease();
		const app = join(root, "packages", "app");
		await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		// pnpm records the workspace's packages, by their folders, in the root's node_modules.
		await writeFile(
			join(root, "node_modules", ".pnpm-workspace-state-v1.json"),
			JSON.stringify({ projects: { [root]: { name: "deployment" }, [app]: { name: "app" } } }),
		);
		await relink(join(app, "node_modules", SERVER), folderOf(SERVER_DIR, SERVER));
		await relink(join(app, "node_modules", CLIENT), await fork("fork/client", CLIENT, VERSION));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`packages/app/node_modules/${CLIENT} resolves to fork/client, not an installed copy of the release`,
		]);
	});

	/** A record of the workspace's packages, from the install's root, or none. */
	type Recorded = (at: string) => string | undefined;
	it.each<[string, Recorded]>([
		["missing", () => undefined],
		["unreadable", () => "{"],
		["in another shape", () => JSON.stringify({ projects: { "packages/app": { name: "app" } } })],
		["of folders that are not there", () => JSON.stringify({ projects: { "/nonexistent/x": {} } })],
		[
			"from before the workspace moved",
			(at) =>
				JSON.stringify({ projects: { [`${at}-before`]: {}, [`${at}-before/packages/app`]: {} } }),
		],
		[
			"without the workspace's root",
			(at) => JSON.stringify({ projects: { [join(at, "packages", "app")]: {} } }),
		],
	])("a workspace whose record of its packages is %s is named", async (_, record) => {
		await installRelease();
		await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		await mkdir(join(root, "packages", "app"), { recursive: true });
		const recorded = record(root);
		if (recorded !== undefined) {
			await writeFile(join(root, "node_modules", ".pnpm-workspace-state-v1.json"), recorded);
		}
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			"the workspace's packages can't be found: node_modules/.pnpm-workspace-state-v1.json is missing, unreadable or out of date (run pnpm install)",
		]);
	});

	it("a root that is no workspace needs no record of its packages", async () => {
		await installRelease();
		await rm(join(root, "node_modules", ".pnpm-workspace-state-v1.json"), { force: true });
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([]);
	});

	it("a superseded package linked from the workspace is named", async () => {
		await installRelease();
		const app = join(root, "packages", "app");
		await writeFile(
			join(root, "node_modules", ".pnpm-workspace-state-v1.json"),
			JSON.stringify({ projects: { [root]: { name: "deployment" }, [app]: { name: "app" } } }),
		);
		// A workspace's own package is linked from the packages that depend on it, not stored.
		const core = await fork("packages/core", "@loopbacktools/core", "0.7.1");
		await relink(join(app, "node_modules", "@loopbacktools/core"), core);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			"@loopbacktools/core is installed: it is superseded by @loopbacktools/server",
		]);
	});

	it("a patched dependency is named", async () => {
		await installRelease();
		// pnpm installs a patched package in a folder of its own, at the same version.
		await link(SERVER_DIR, "hono", "4.13.14", "hono@4.13.14_patch_hash=4c0ffee", FORKED_HONO);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it("a dependency installed beside a patched peer is not named itself", async () => {
		await installRelease();
		await link(SERVER_DIR, "hono", "4.13.14", "hono@4.13.14_patch_hash=4c0ffee", FORKED_HONO);
		// pnpm installs the dependency again, in a folder named for the patched peer it resolved.
		await link(
			SERVER_DIR,
			"@hono/zod-validator",
			"0.9.1",
			"@hono+zod-validator@0.9.1_hono@4.13.14_patch_hash=4c0ffee",
		);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it.each([
		// Another registry, named or routing the scope, serving a fork under the real name and version.
		["another registry", "hono@4.13.14"],
		["a folder", "hono@file+fork-hono"],
		["a tarball", "hono@file+hono-4.13.14.tgz"],
		["a git repository", "hono@git+https+++github.com+honojs+hono.git#4c0ffee"],
		["a URL", "hono@https+++codeload.github.com+honojs+hono+tar.gz+4c0ffee"],
		// pnpm shortens a long folder name to fit its limit, which is 60 on Windows.
		["a patch, in a shortened folder name", "hono@4.13.14_p_57fe17a5b63931f9ee4af1961af0a9ba"],
	])("a dependency from %s with other contents is named", async (_, dir) => {
		await installRelease();
		await link(SERVER_DIR, "hono", "4.13.14", dir, FORKED_HONO);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it("the command shims pnpm writes into a dependency's folder are not its contents", async () => {
		await installRelease();
		await place("hono@4.13.14", "hono", { "node_modules/.bin/tsc": "#!/bin/sh\nexec node tsc\n" });
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([]);
	});

	it("a module a dependency bundles is part of its contents", async () => {
		await installRelease();
		await place("hono@4.13.14", "hono", { "node_modules/left-pad/index.js": "export {};\n" });
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it("a dependency from another source with the tested contents passes", async () => {
		await installRelease();
		await link(SERVER_DIR, "hono", "4.13.14", "hono@file+hono-4.13.14.tgz");
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([]);
	});

	it("a dependency whose version has build metadata, stored without it, passes", async () => {
		await installRelease();
		// The server's secure-json-parse is 4.1.1+build.7, in pnpm's folder secure-json-parse@4.1.1.
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([]);
	});

	it("a dependency aliased to another package at its version is named", async () => {
		await installRelease();
		const alias = "other-router@4.13.14";
		await place(alias, "other-router", registryFiles("other-router", "4.13.14"));
		await relink(folderOf(SERVER_DIR, "hono"), folderOf(alias, "other-router"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it.each([
		["a package in the store", "node_modules/.pnpm/lib@file+lib/node_modules"],
		["the store's hoisted packages", "node_modules/.pnpm/node_modules"],
	])("a link to a released package from %s outside the store is named", async (_, modules) => {
		await installRelease();
		// A package of the deployment's own, which pnpm stores, and which depends on the client.
		await place("lib@file+lib", "lib", { "package.json": JSON.stringify({ name: "lib" }) });
		await relink(join(root, modules, CONTRACT), folderOf(SIBLING_DIR, CONTRACT));
		await relink(join(root, modules, CLIENT), await fork("fork/client", CLIENT, VERSION));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${modules}/${CLIENT} resolves to fork/client, not an installed copy of the release`,
		]);
	});

	it("a superseded package linked from a package in the store is named", async () => {
		await installRelease();
		await place("lib@file+lib", "lib", { "package.json": JSON.stringify({ name: "lib" }) });
		const core = await fork("packages/core", "@loopbacktools/core", "0.7.1");
		await relink(folderOf("lib@file+lib", "@loopbacktools/core"), core);
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			"@loopbacktools/core is installed: it is superseded by @loopbacktools/server",
		]);
	});

	it("a dependency outside the store with other contents is named", async () => {
		await installRelease();
		await relink(folderOf(SERVER_DIR, "hono"), await fork("fork/hono", "hono", "4.13.14"));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it.each([
		[
			"a fork of a released package",
			async (at: string) => {
				await mkdir(at, { recursive: true });
				await writeFile(
					join(at, "package.json"),
					JSON.stringify({ name: CLIENT, version: VERSION }),
				);
			},
			[
				`node_modules/.pnpm/lib@file+lib.tgz/node_modules/lib/node_modules/${CLIENT} is bundled, not an installed copy of the release`,
			],
		],
		[
			"a link to a fork of a released package",
			async (at: string) => relink(at, await fork("fork/client", CLIENT, VERSION)),
			[
				`node_modules/.pnpm/lib@file+lib.tgz/node_modules/lib/node_modules/${CLIENT} resolves to fork/client, not an installed copy of the release`,
			],
		],
		[
			"a link to the installed copy",
			async (at: string) => relink(at, folderOf(dirOf(CLIENT, VERSION, "4.1.4"), CLIENT)),
			[],
		],
	])("a package in the store bundling %s", async (_, bundle, expected) => {
		await installRelease();
		// A package of the deployment's own, from a tarball that bundles its dependencies.
		await place("lib@file+lib.tgz", "lib", { "package.json": JSON.stringify({ name: "lib" }) });
		await bundle(join(folderOf("lib@file+lib.tgz", "lib"), "node_modules", CLIENT));
		expect(await checkRelease(root, RELEASE, PIN)).toEqual(expected);
	});

	it("a package in the store bundling one that bundles a fork of a released package", async () => {
		await installRelease();
		await place("lib@file+lib.tgz", "lib", {
			"package.json": JSON.stringify({ name: "lib" }),
			"node_modules/ui/package.json": JSON.stringify({ name: "ui" }),
			[`node_modules/ui/node_modules/${CLIENT}/package.json`]: JSON.stringify({ name: CLIENT }),
		});
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`node_modules/.pnpm/lib@file+lib.tgz/node_modules/lib/node_modules/ui/node_modules/${CLIENT} is bundled, not an installed copy of the release`,
		]);
	});

	it("a package in the store bundling a superseded package has it installed", async () => {
		await installRelease();
		await place("lib@file+lib.tgz", "lib", {
			"package.json": JSON.stringify({ name: "lib" }),
			"node_modules/@loopbacktools/sdk/package.json": JSON.stringify({
				name: "@loopbacktools/sdk",
			}),
		});
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			"@loopbacktools/sdk is installed: it is superseded by @loopbacktools/client",
		]);
	});

	it("a release without one of the packages names it", async () => {
		await installRelease();
		const partial = { ...RELEASE, packages: RELEASE.packages.filter((p) => p.name !== CLIENT) };
		expect(await checkRelease(root, partial, PIN)).toEqual([`${CLIENT} is not in the release`]);
	});

	it.each([
		["@loopbacktools/protocol", CONTRACT],
		["@loopbacktools/core", SERVER],
		["@loopbacktools/sdk", CLIENT],
	])("a superseded package is named: %s", async (superseded, successor) => {
		await installRelease();
		await place(`${superseded.replace("/", "+")}@0.7.1`, superseded, {
			"package.json": JSON.stringify({ name: superseded, version: "0.7.1" }),
		});
		expect(await checkRelease(root, RELEASE, PIN)).toEqual([
			`${superseded} is installed: it is superseded by ${successor}`,
		]);
	});

	it("names the superseded packages", () => {
		expect(SUPERSEDED).toEqual([
			"@loopbacktools/protocol",
			"@loopbacktools/core",
			"@loopbacktools/sdk",
		]);
	});
});

describe("the release's manifest", () => {
	it("is read from release.json in the package's folder", async () => {
		await writeFile(join(root, "release.json"), JSON.stringify(RELEASE));
		expect(releaseIn(root)).toEqual(RELEASE);
	});

	it.each([
		["no version", { ...RELEASE, version: 8 }],
		["a package it does not release", { ...RELEASE, packages: [{ name: "left-pad", files: {} }] }],
		["a file without a digest", { ...RELEASE, packages: [{ name: SERVER, files: { a: 1 } }] }],
		["a peer without a version", { ...RELEASE, peers: { effect: null } }],
		["no tested contents", { ...RELEASE, contents: undefined }],
		["tested contents without a digest", { ...RELEASE, contents: { "hono@4.13.14": 1 } }],
		["no dependencies", { ...RELEASE, dependencies: undefined }],
		["a dependency without a version", { ...RELEASE, dependencies: { hono: 4 } }],
	])("refuses a manifest with %s", async (_, refused) => {
		const file = join(root, "release.json");
		await writeFile(file, JSON.stringify(refused));
		expect(() => releaseIn(root)).toThrow(`${file} is not a release manifest`);
	});

	it("says which file is missing", () => {
		expect(() => releaseIn(root)).toThrow(`${join(root, "release.json")} is missing`);
	});
});
