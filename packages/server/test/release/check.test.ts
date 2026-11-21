import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestOf as digestOfFolder, releaseIn } from "../../src/release/check.ts";
import { checkReleases, releaseOf } from "../../src/release/index.ts";
import type { Line, Release } from "../../src/release/index.ts";
import type { JsonObject } from "../json.ts";

const VERSION = "0.8.0-dev.0";
const CONTRACT = "@loopbacktools/contract";
const SERVER = "@loopbacktools/server";
const CLIENT = "@loopbacktools/client";

// The UI line: the inbox, and the app that carries its release, both on the server line's client.
const INBOX = "@loopbacktools/inbox";
const APP = "@loopbacktools/app";

/**
 * The semver the release check loads to match a range, as this workspace installs it for the server.
 * The server line records it as a dependency of the server, and the check loads it only once it is
 * that, so the fixture's release records it too.
 */
const SEMVER_FOLDER = realpathSync(
	dirname(createRequire(import.meta.url).resolve("semver/package.json")),
);

const { version: SEMVER_VERSION }: { version: string } = JSON.parse(
	readFileSync(join(SEMVER_FOLDER, "package.json"), "utf8"),
);

const manifest = (name: string, fields: JsonObject = {}) =>
	`${JSON.stringify({ name, version: VERSION, type: "module", peerDependencies: { effect: "^4.1.4" }, ...fields }, null, 2)}\n`;

/** A package's files, by their path inside it. */
interface Files {
	readonly [path: string]: string;
}

/** Packages' files, by package. */
interface Packages {
	readonly [name: string]: Files;
}

/** What each released package holds: its files, by their path inside it. */
const CONTENTS: Packages = {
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
				semver: SEMVER_VERSION,
			},
		}),
		"dist/src/rpc.js": "export const RPC = 3;\n",
		"dist/src/edge/http.js": "export const http = () => {};\n",
		"dist/src/edge/generated/app.gen.js": "export const routes = [];\n",
	},
	[CLIENT]: {
		"package.json": manifest(CLIENT, { dependencies: { [CONTRACT]: VERSION } }),
		"dist/src/index.js": "export const client = () => {};\n",
	},
	[INBOX]: {
		// A dependency on a package another line releases, as well as a peer on one.
		"package.json": manifest(INBOX, {
			dependencies: { [CONTRACT]: VERSION },
			peerDependencies: { [CLIENT]: `^${VERSION}`, effect: "^4.1.4" },
		}),
		"dist/src/index.js": "export const Inbox = () => null;\n",
	},
	[APP]: {
		// pnpm packs the app's `workspace:^` peer on the inbox as a range on the line's version.
		"package.json": manifest(APP, {
			peerDependencies: { [CLIENT]: `^${VERSION}`, [INBOX]: `^${VERSION}`, effect: "^4.1.4" },
		}),
		"dist/src/index.js": "export const App = () => null;\n",
	},
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A package as the registry has it in the fixture: its manifest, and a module. */
const registryFiles = (name: string, version: string): Files => ({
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
const TESTED: ReadonlyArray<readonly [string, string]> = [
	["@typespec/compiler", "1.17.0"],
	["effect", "4.1.4"],
	["@hono/zod-validator", "0.9.1"],
	["hono", "4.13.14"],
	["secure-json-parse", "4.1.1+build.7"],
];

/** A released package as its release records it: each of its files, to its sha256. */
const released = (name: string) => ({
	name,
	files: Object.fromEntries(
		Object.entries(CONTENTS[name] ?? {}).map(([path, text]) => [path, sha256(text)]),
	),
});

const RELEASE: Release = {
	version: VERSION,
	commit: "9df11f4c0ffee0000000000000000000000000000",
	carrier: SERVER,
	packages: [CONTRACT, SERVER, CLIENT].map(released),
	superseded: ["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"],
	peers: { "@typespec/compiler": "1.17.0", effect: "4.1.4" },
	peerRanges: { "@typespec/compiler": "^1.17.0", effect: "^4.1.4" },
	dependencies: {
		"@hono/zod-validator": "0.9.1",
		hono: "4.13.14",
		"secure-json-parse": "4.1.1+build.7",
		semver: SEMVER_VERSION,
	},
	contents: {
		...Object.fromEntries(
			TESTED.map(([name, version]) => [
				`${name}@${version}`,
				digestOf(registryFiles(name, version)),
			]),
		),
		[`semver@${SEMVER_VERSION}`]: await digestOfFolder(SEMVER_FOLDER),
	},
};

/** The manifest as the server's copy carries it, byte for byte. */
const MANIFEST = JSON.stringify(RELEASE);

/** The release a deployment pins: the one installed, down to its manifest's bytes. */
const PIN = { version: VERSION, commit: RELEASE.commit, manifest: sha256(MANIFEST) };

const SERVER_LINE: Line = { release: RELEASE, pin: PIN };

/**
 * The UI line's release: tested with the server line's client, whose range its packages declare, and
 * superseding an inbox of its own.
 */
const UI_RELEASE: Release = {
	version: VERSION,
	commit: "2b7c0e1d0ffee0000000000000000000000000000",
	carrier: APP,
	packages: [INBOX, APP].map(released),
	superseded: ["@loopbacktools/old-inbox"],
	peers: { [CLIENT]: VERSION, effect: "4.1.4" },
	peerRanges: { [CLIENT]: `^${VERSION}`, effect: "^4.1.4" },
	dependencies: { [CONTRACT]: VERSION },
	contents: {
		[`${CLIENT}@${VERSION}`]: digestOf(CONTENTS[CLIENT] ?? {}),
		[`${CONTRACT}@${VERSION}`]: digestOf(CONTENTS[CONTRACT] ?? {}),
		"effect@4.1.4": digestOf(registryFiles("effect", "4.1.4")),
	},
};

/** A release, and the pin of the manifest the carrier's copy holds for it. */
const lineOf = (release: Release): Line => ({
	release,
	pin: {
		version: release.version,
		commit: release.commit,
		manifest: sha256(JSON.stringify(release)),
	},
});

const UI_LINE = lineOf(UI_RELEASE);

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
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await mkdir(dirname(file), { recursive: true });
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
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

/**
 * Installs `name` from the release's contents in `dir`, beside `effect` and its dependencies, the
 * server with `release`'s manifest.
 */
const installCopy = async (name: string, dir: string, effect: string, release = RELEASE) => {
	await place(dir, name, CONTENTS[name] ?? {});
	await link(dir, "effect", effect);

	if (name === CONTRACT) {
		return;
	}

	// The contract the server and the client depend on is the release's copy of it.
	await relink(folderOf(dir, CONTRACT), folderOf(SIBLING_DIR, CONTRACT));

	if (name !== SERVER) {
		return;
	}

	await link(dir, "hono", "4.13.14");
	// pnpm names a package's folder for its peers' resolutions too: here, hono's.
	await link(dir, "@hono/zod-validator", "0.9.1", "@hono+zod-validator@0.9.1_hono@4.13.14");
	// A version with build metadata is stored without it.
	await link(dir, "secure-json-parse", "4.1.1+build.7", "secure-json-parse@4.1.1");
	// The semver the check loads is this workspace's, which the release records.
	await relink(folderOf(dir, "semver"), SEMVER_FOLDER);
	// The server carries the manifest of its release beside its package.json.
	await place(dir, name, { "release.json": JSON.stringify(release) });
};

/**
 * Installs the release as pnpm does: each package once, its peer `effect` at the version tested,
 * and linked from the root's `node_modules`, as a deployment that depends on all three has them.
 */
const installRelease = async (release = RELEASE) => {
	for (const name of [CONTRACT, SERVER, CLIENT]) {
		const dir = dirOf(name, VERSION, "4.1.4");
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await installCopy(name, dir, "4.1.4", release);
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await relink(join(root, "node_modules", name), folderOf(dir, name));
	}
};

const SERVER_DIR = dirOf(SERVER, VERSION, "4.1.4");
const SERVER_COPY = `${SERVER}@${VERSION} (${SERVER_DIR})`;
const CLIENT_DIR = dirOf(CLIENT, VERSION, "4.1.4");
const CLIENT_COPY = `${CLIENT}@${VERSION} (${CLIENT_DIR})`;

/** The folder pnpm's virtual store gives a copy of a UI package, named for its peers' resolutions. */
const uiDirOf = (name: string) =>
	`${name.replace("/", "+")}@${VERSION}_${CLIENT.replace("/", "+")}@${VERSION}_effect@4.1.4`;

const INBOX_DIR = uiDirOf(INBOX);
const INBOX_COPY = `${INBOX}@${VERSION} (${INBOX_DIR})`;
const APP_DIR = uiDirOf(APP);
const APP_COPY = `${APP}@${VERSION} (${APP_DIR})`;

/**
 * Installs the UI line as pnpm does beside the server line's: its peer client is that line's copy,
 * the app's peer inbox is the line's own, and the app carries `release`'s manifest.
 */
const installUi = async (release: Release = UI_RELEASE) => {
	for (const [name, dir] of [
		[INBOX, INBOX_DIR],
		[APP, APP_DIR],
	] as const) {
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await place(dir, name, CONTENTS[name] ?? {});
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await link(dir, "effect", "4.1.4");
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await relink(folderOf(dir, CLIENT), folderOf(CLIENT_DIR, CLIENT));
		// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
		await relink(join(root, "node_modules", name), folderOf(dir, name));
	}

	await relink(folderOf(APP_DIR, INBOX), folderOf(INBOX_DIR, INBOX));
	await relink(folderOf(INBOX_DIR, CONTRACT), folderOf(SIBLING_DIR, CONTRACT));
	await place(APP_DIR, APP, { "release.json": JSON.stringify(release) });
};

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "release-check-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("the check that an install is the release", () => {
	it("a clean install has nothing to report", async () => {
		await installRelease();
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([]);
	});

	it("an edited file is named", async () => {
		await installRelease();
		await writeFile(
			join(folderOf(SERVER_DIR, SERVER), "dist/src/edge/http.js"),
			"export const http = () => 1;\n",
		);
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: dist/src/edge/http.js differs from the release`,
		]);
	});

	it("an extra file is named", async () => {
		await installRelease();
		await place(SERVER_DIR, SERVER, { "dist/src/extra.js": "export {};\n" });
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: dist/src/extra.js is not in the release`,
		]);
	});

	it("a missing file is named", async () => {
		await installRelease();
		await rm(join(folderOf(SERVER_DIR, SERVER), "dist/src/rpc.js"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${CLIENT}@0.7.1 (${dir}): the release is ${VERSION}`,
		]);
	});

	it("a peer at another version is named, and the copy by its folder", async () => {
		await installRelease();
		// A second copy of the same version, which pnpm installs for another resolution of its peer.
		const dir = dirOf(SERVER, VERSION, "4.1.3");
		await installCopy(SERVER, dir, "4.1.3");
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER}@${VERSION} (${dir}): effect resolves to 4.1.3, the release was tested with 4.1.4`,
		]);
	});

	it("a peer that does not resolve is named", async () => {
		await installRelease();
		const dir = dirOf(CLIENT, VERSION, "4.1.4");
		await rm(folderOf(dir, "effect"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${CLIENT}@${VERSION} (${dir}): effect does not resolve, the release was tested with 4.1.4`,
		]);
	});

	it("an optional peer is held to the release once it is installed", async () => {
		await installRelease();
		const dir = dirOf(CONTRACT, VERSION, "4.1.4");
		await link(dir, "@typespec/compiler", "1.16.0");
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${CONTRACT}@${VERSION} (${dir}): @typespec/compiler resolves to 1.16.0, the release was tested with 1.17.0`,
		]);
	});

	it("a package not installed is named", async () => {
		await installRelease();
		await rm(join(store(), dirOf(CLIENT, VERSION, "4.1.4")), { recursive: true });
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${CLIENT} is not installed`]);
	});

	it("an install with nothing in it names every package", async () => {
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${CONTRACT} is not installed`,
			`${SERVER} is not installed`,
			`${CLIENT} is not installed`,
		]);
	});

	it("a copy without a package.json is named", async () => {
		await installRelease();
		await rm(join(folderOf(SERVER_DIR, SERVER), "package.json"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER} (${SERVER_DIR}): has no package.json`,
		]);
	});

	it("sets aside only the carrier's own release.json", async () => {
		await installRelease();
		const dir = dirOf(CLIENT, VERSION, "4.1.4");
		await place(dir, CLIENT, { "release.json": JSON.stringify(RELEASE) });
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${CONTRACT}@${VERSION} (${dir}): node_modules/left-pad/index.js is not in the release`,
		]);
	});

	it("a release other than the pinned version is named", async () => {
		await installRelease();
		expect(
			await checkReleases(root, [{ release: RELEASE, pin: { ...PIN, version: "0.8.0-dev.1" } }]),
		).toEqual([
			`the installed ${SERVER} release is ${VERSION} at ${RELEASE.commit}, but this deployment pins 0.8.0-dev.1 at ${RELEASE.commit}`,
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
		expect(
			await checkReleases(root, [{ release: RELEASE, pin: { ...PIN, commit: pinned } }]),
		).toEqual([
			`the installed ${SERVER} release is ${VERSION} at ${RELEASE.commit}, but this deployment pins ${VERSION} at ${pinned}`,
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
		expect(await checkReleases(root, [{ release: releaseIn(folder), pin: PIN }])).toEqual([
			`${SERVER_COPY}: release.json has sha256 ${sha256(forged)}, but this deployment pins ${PIN.manifest}`,
		]);
	});

	it("a server copy without its manifest is named", async () => {
		await installRelease();
		await rm(join(folderOf(SERVER_DIR, SERVER), "release.json"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: release.json is missing, and this deployment pins ${PIN.manifest}`,
		]);
	});

	it("a dependency at another version is named", async () => {
		await installRelease();
		await rm(folderOf(SERVER_DIR, "hono"));
		await link(SERVER_DIR, "hono", "4.13.13");
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: hono resolves to 4.13.13, the release was tested with 4.13.14`,
		]);
	});

	it("a dependency that does not resolve is named", async () => {
		await installRelease();
		await rm(folderOf(SERVER_DIR, "hono"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: hono does not resolve, the release was tested with 4.13.14`,
		]);
	});

	it("a copy's dependency on a released package outside the store is named", async () => {
		await installRelease();
		await relink(folderOf(SERVER_DIR, CONTRACT), await fork("fork/contract", CONTRACT, VERSION));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: ${CONTRACT} resolves to fork/contract, not an installed copy of the release`,
		]);
	});

	it("a copy's dependency on a released package that does not resolve is named", async () => {
		await installRelease();
		// Without its own link, the server would import the root's.
		await rm(folderOf(SERVER_DIR, CONTRACT));
		await rm(join(root, "node_modules", CONTRACT));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${SERVER_COPY}: ${CONTRACT} does not resolve, the release was tested with ${VERSION}`,
		]);
	});

	it("the root's link to a released package outside the store is named", async () => {
		await installRelease();
		const forked = await fork("fork/contract", CONTRACT, VERSION);
		await relink(join(root, "node_modules", CONTRACT), forked);
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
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
			"listing a folder inside node_modules as a package",
			(at) => JSON.stringify({ projects: { [at]: {}, [join(at, "node_modules", ".pnpm")]: {} } }),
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

		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			"the workspace's packages can't be found: node_modules/.pnpm-workspace-state-v1.json is missing, unreadable or out of date (run pnpm install)",
		]);
	});

	it("a workspace whose root sits under a folder named node_modules is not refused for it", async () => {
		const nested = join(root, "node_modules", "holder", "work");
		await mkdir(join(nested, "packages", "app"), { recursive: true });
		await mkdir(join(nested, "node_modules"), { recursive: true });
		await writeFile(join(nested, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		await writeFile(
			join(nested, "node_modules", ".pnpm-workspace-state-v1.json"),
			JSON.stringify({ projects: { [nested]: {}, [join(nested, "packages", "app")]: {} } }),
		);
		const violations = await checkReleases(nested, [SERVER_LINE]);
		expect(violations).not.toContain(
			"the workspace's packages can't be found: node_modules/.pnpm-workspace-state-v1.json is missing, unreadable or out of date (run pnpm install)",
		);
	});

	it("a root that is no workspace needs no record of its packages", async () => {
		await installRelease();
		await rm(join(root, "node_modules", ".pnpm-workspace-state-v1.json"), { force: true });
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([]);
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`@loopbacktools/core is installed: it is superseded by the ${SERVER} release`,
		]);
	});

	it("a patched dependency is named", async () => {
		await installRelease();
		// pnpm installs a patched package in a folder of its own, at the same version.
		await link(SERVER_DIR, "hono", "4.13.14", "hono@4.13.14_patch_hash=4c0ffee", FORKED_HONO);
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it("the command shims pnpm writes into a dependency's folder are not its contents", async () => {
		await installRelease();
		await place("hono@4.13.14", "hono", { "node_modules/.bin/tsc": "#!/bin/sh\nexec node tsc\n" });
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([]);
	});

	it("a module a dependency bundles is part of its contents", async () => {
		await installRelease();
		await place("hono@4.13.14", "hono", { "node_modules/left-pad/index.js": "export {};\n" });
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
	});

	it("a dependency from another source with the tested contents passes", async () => {
		await installRelease();
		await link(SERVER_DIR, "hono", "4.13.14", "hono@file+hono-4.13.14.tgz");
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([]);
	});

	it("a dependency whose version has build metadata, stored without it, passes", async () => {
		await installRelease();
		// The server's secure-json-parse is 4.1.1+build.7, in pnpm's folder secure-json-parse@4.1.1.
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([]);
	});

	it("a dependency aliased to another package at its version is named", async () => {
		await installRelease();
		const alias = "other-router@4.13.14";
		await place(alias, "other-router", registryFiles("other-router", "4.13.14"));
		await relink(folderOf(SERVER_DIR, "hono"), folderOf(alias, "other-router"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${modules}/${CLIENT} resolves to fork/client, not an installed copy of the release`,
		]);
	});

	it("a superseded package linked from a package in the store is named", async () => {
		await installRelease();
		await place("lib@file+lib", "lib", { "package.json": JSON.stringify({ name: "lib" }) });
		const core = await fork("packages/core", "@loopbacktools/core", "0.7.1");
		await relink(folderOf("lib@file+lib", "@loopbacktools/core"), core);
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`@loopbacktools/core is installed: it is superseded by the ${SERVER} release`,
		]);
	});

	it("a dependency outside the store with other contents is named", async () => {
		await installRelease();
		await relink(folderOf(SERVER_DIR, "hono"), await fork("fork/hono", "hono", "4.13.14"));
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([`${SERVER_COPY}: ${HONO_DIFFERS}`]);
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual(expected);
	});

	it("a package in the store bundling one that bundles a fork of a released package", async () => {
		await installRelease();
		await place("lib@file+lib.tgz", "lib", {
			"package.json": JSON.stringify({ name: "lib" }),
			"node_modules/ui/package.json": JSON.stringify({ name: "ui" }),
			[`node_modules/ui/node_modules/${CLIENT}/package.json`]: JSON.stringify({ name: CLIENT }),
		});
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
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
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`@loopbacktools/sdk is installed: it is superseded by the ${SERVER} release`,
		]);
	});

	it("a release given without its carrier names it", async () => {
		await installRelease();
		const partial = { ...RELEASE, packages: RELEASE.packages.filter((p) => p.name !== SERVER) };
		expect(await checkReleases(root, [{ release: partial, pin: PIN }])).toEqual([
			`${SERVER} is not in the release`,
			`${SERVER} is installed, but none of the lines checked releases it`,
		]);
	});

	it("a release other than the one its carrier holds is named", async () => {
		await installRelease();
		// Without the client, the client's copies would go unchecked.
		const partial = { ...RELEASE, packages: RELEASE.packages.filter((p) => p.name !== CLIENT) };
		expect(await checkReleases(root, [{ release: partial, pin: PIN }])).toEqual([
			`${SERVER_COPY}: release.json holds another release than the one checked`,
			`${CLIENT} is installed, but none of the lines checked releases it`,
		]);
	});

	it("a package of ours that none of the lines releases, in the store, is named", async () => {
		await installRelease();
		await place("@loopbacktools+other@0.8.0-dev.0", "@loopbacktools/other", {
			"package.json": JSON.stringify({ name: "@loopbacktools/other", version: VERSION }),
		});
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			"@loopbacktools/other is installed, but none of the lines checked releases it",
		]);
	});

	it("a package of ours that none of the lines releases, linked from the root, is named", async () => {
		await installRelease();
		await relink(
			join(root, "node_modules", "@loopbacktools/other"),
			await fork("fork/other", "@loopbacktools/other", VERSION),
		);
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			"@loopbacktools/other is installed, but none of the lines checked releases it",
		]);
	});

	it("a package of ours that none of the lines releases, bundled in the store, is named", async () => {
		await installRelease();
		await place("lib@file+lib.tgz", "lib", {
			"package.json": JSON.stringify({ name: "lib" }),
			"node_modules/@loopbacktools/other/package.json": JSON.stringify({
				name: "@loopbacktools/other",
			}),
		});
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			"@loopbacktools/other is installed, but none of the lines checked releases it",
		]);
	});

	it("a workspace's own package of ours is not named", async () => {
		await installRelease();
		const app = join(root, "packages", "app");
		const own = join(root, "packages", "x");
		await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		await writeFile(
			join(root, "node_modules", ".pnpm-workspace-state-v1.json"),
			JSON.stringify({ projects: { [root]: {}, [app]: {}, [own]: {} } }),
		);
		await fork("packages/x", "@loopbacktools/x", VERSION);
		await mkdir(app, { recursive: true });
		// pnpm links a workspace's package from the packages that depend on it, and hoists it in the store.
		await relink(join(app, "node_modules", "@loopbacktools/x"), own);
		await relink(join(store(), "node_modules", "@loopbacktools/x"), own);
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([]);
	});

	it.each(["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"])(
		"a superseded package is named: %s",
		async (superseded) => {
			await installRelease();
			await place(`${superseded.replace("/", "+")}@0.7.1`, superseded, {
				"package.json": JSON.stringify({ name: superseded, version: "0.7.1" }),
			});
			expect(await checkReleases(root, [SERVER_LINE])).toEqual([
				`${superseded} is installed: it is superseded by the ${SERVER} release`,
			]);
		},
	);
});

const both = () => checkReleases(root, [SERVER_LINE, UI_LINE]);

describe("release lines checked together", () => {
	beforeEach(async () => {
		await installRelease();
		await installUi();
	});

	it("a server line and a UI line, installed together, have nothing to report", async () => {
		expect(await both()).toEqual([]);
	});

	it("the server line checked alone names the UI line's packages, installed beside it", async () => {
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${APP} is installed, but none of the lines checked releases it`,
			`${INBOX} is installed, but none of the lines checked releases it`,
		]);
	});

	it("the server line checked alone names the UI line's packages, patched or not", async () => {
		await writeFile(join(folderOf(INBOX_DIR, INBOX), "dist/src/index.js"), "export {};\n");
		expect(await checkReleases(root, [SERVER_LINE])).toEqual([
			`${APP} is installed, but none of the lines checked releases it`,
			`${INBOX} is installed, but none of the lines checked releases it`,
		]);
	});

	it("a client at the version the UI line was tested with, from another build, is named", async () => {
		// Two dev builds of the client share a version: the UI line was tested with the other one.
		const other = {
			...UI_RELEASE,
			contents: { ...UI_RELEASE.contents, [`${CLIENT}@${VERSION}`]: sha256("another build") },
		};

		await installUi(other);
		expect(await checkReleases(root, [SERVER_LINE, lineOf(other)])).toEqual([
			`${INBOX_COPY}: ${CLIENT}@${VERSION} is not the build ${APP}'s release was tested with`,
			`${APP_COPY}: ${CLIENT}@${VERSION} is not the build ${APP}'s release was tested with`,
		]);
	});

	it("a client at another version in the UI line's range passes on the range alone", async () => {
		// The UI line was tested with a later client, whose build the deployment does not run.
		const { [`${CLIENT}@${VERSION}`]: _client, ...contents } = UI_RELEASE.contents;

		const later = {
			...UI_RELEASE,
			peers: { ...UI_RELEASE.peers, [CLIENT]: "0.8.0-dev.1" },
			contents: { ...contents, [`${CLIENT}@0.8.0-dev.1`]: sha256("a later build") },
		};

		await installUi(later);
		expect(await checkReleases(root, [SERVER_LINE, lineOf(later)])).toEqual([]);
	});

	it("a UI line whose client is outside its range names the client, the range and the version", async () => {
		const ahead = {
			...UI_RELEASE,
			peerRanges: { ...UI_RELEASE.peerRanges, [CLIENT]: "^0.9.0-dev.0" },
		};

		await installUi(ahead);
		expect(await checkReleases(root, [SERVER_LINE, lineOf(ahead)])).toEqual([
			`${INBOX_COPY}: ${CLIENT} resolves to ${VERSION}, outside the release's range ^0.9.0-dev.0`,
			`${APP_COPY}: ${CLIENT} resolves to ${VERSION}, outside the release's range ^0.9.0-dev.0`,
		]);
	});

	it("a range takes a prerelease version it spans", async () => {
		const open = { ...UI_RELEASE, peerRanges: { ...UI_RELEASE.peerRanges, [CLIENT]: ">=0.7.0" } };
		await installUi(open);
		expect(await checkReleases(root, [SERVER_LINE, lineOf(open)])).toEqual([]);
	});

	it("the client's files are the server line's to check, and its build the UI line's", async () => {
		await writeFile(join(folderOf(CLIENT_DIR, CLIENT), "dist/src/index.js"), "export {};\n");
		expect(await both()).toEqual([
			`${CLIENT_COPY}: dist/src/index.js differs from the release`,
			`${INBOX_COPY}: ${CLIENT}@${VERSION} is not the build ${APP}'s release was tested with`,
			`${APP_COPY}: ${CLIENT}@${VERSION} is not the build ${APP}'s release was tested with`,
		]);
	});

	it("a UI line checked alone holds its client to the contents it was tested with", async () => {
		await writeFile(join(folderOf(CLIENT_DIR, CLIENT), "dist/src/index.js"), "export {};\n");
		expect(await checkReleases(root, [UI_LINE])).toEqual([
			`${INBOX_COPY}: ${CLIENT}@${VERSION} differs from the release's tested contents`,
			`${APP_COPY}: ${CLIENT}@${VERSION} differs from the release's tested contents`,
			`${CLIENT} is installed, but none of the lines checked releases it`,
			`${CONTRACT} is installed, but none of the lines checked releases it`,
			`${SERVER} is installed, but none of the lines checked releases it`,
		]);
	});

	it("a UI line checked alone holds its client to the version it was tested with", async () => {
		// A client its range takes, which is not the one it was tested with.
		const dir = dirOf(CLIENT, "0.8.0-dev.1", "4.1.4");
		await installCopy(CLIENT, dir, "4.1.4");
		await place(dir, CLIENT, {
			"package.json": `${JSON.stringify({ name: CLIENT, version: "0.8.0-dev.1" })}\n`,
		});

		for (const ui of [INBOX_DIR, APP_DIR]) {
			// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
			await relink(folderOf(ui, CLIENT), folderOf(dir, CLIENT));
		}

		expect(await checkReleases(root, [UI_LINE])).toEqual([
			`${INBOX_COPY}: ${CLIENT} resolves to 0.8.0-dev.1, the release was tested with ${VERSION}`,
			`${APP_COPY}: ${CLIENT} resolves to 0.8.0-dev.1, the release was tested with ${VERSION}`,
			`${CLIENT} is installed, but none of the lines checked releases it`,
			`${CONTRACT} is installed, but none of the lines checked releases it`,
			`${SERVER} is installed, but none of the lines checked releases it`,
		]);
	});

	it("a patched file in the inbox is named", async () => {
		await writeFile(join(folderOf(INBOX_DIR, INBOX), "dist/src/index.js"), "export {};\n");
		expect(await both()).toEqual([`${INBOX_COPY}: dist/src/index.js differs from the release`]);
	});

	it("a package the UI line supersedes is named", async () => {
		await place("@loopbacktools+old-inbox@0.7.0", "@loopbacktools/old-inbox", {
			"package.json": JSON.stringify({ name: "@loopbacktools/old-inbox", version: "0.7.0" }),
		});
		expect(await both()).toEqual([
			`@loopbacktools/old-inbox is installed: it is superseded by the ${APP} release`,
		]);
	});

	it("a UI copy's client outside the store is named", async () => {
		await relink(folderOf(INBOX_DIR, CLIENT), await fork("fork/client", CLIENT, VERSION));
		expect(await both()).toEqual([
			`${INBOX_COPY}: ${CLIENT} resolves to fork/client, not an installed copy of the release`,
		]);
	});

	it("the app's peer inbox outside the store is named", async () => {
		await relink(folderOf(APP_DIR, INBOX), await fork("fork/inbox", INBOX, VERSION));
		expect(await both()).toEqual([
			`${APP_COPY}: ${INBOX} resolves to fork/inbox, not an installed copy of the release`,
		]);
	});

	it("the root's link to a UI package outside the store is named", async () => {
		await relink(join(root, "node_modules", INBOX), await fork("fork/inbox", INBOX, VERSION));
		expect(await both()).toEqual([
			`node_modules/${INBOX} resolves to fork/inbox, not an installed copy of the release`,
		]);
	});

	it("a UI package bundled in a package in the store is named", async () => {
		await place("lib@file+lib.tgz", "lib", {
			"package.json": JSON.stringify({ name: "lib" }),
			[`node_modules/${INBOX}/package.json`]: JSON.stringify({ name: INBOX, version: VERSION }),
		});
		expect(await both()).toEqual([
			`node_modules/.pnpm/lib@file+lib.tgz/node_modules/lib/node_modules/${INBOX} is bundled, not an installed copy of the release`,
		]);
	});

	it("each line is held to its own pin", async () => {
		const pinned = "c033556e0ffee0000000000000000000000000000";
		const pin = { ...UI_LINE.pin, commit: pinned };
		expect(await checkReleases(root, [SERVER_LINE, { release: UI_RELEASE, pin }])).toEqual([
			`the installed ${APP} release is ${VERSION} at ${UI_RELEASE.commit}, but this deployment pins ${VERSION} at ${pinned}`,
		]);
	});

	it("a peer from another line without a range the release declares is named", async () => {
		const { [CLIENT]: _client, ...ranges } = UI_RELEASE.peerRanges;
		const unranged = { ...UI_RELEASE, peerRanges: ranges };
		await installUi(unranged);
		expect(await checkReleases(root, [SERVER_LINE, lineOf(unranged)])).toEqual([
			`${INBOX_COPY}: ${CLIENT} resolves to ${VERSION}, the release declares no range for it`,
			`${APP_COPY}: ${CLIENT} resolves to ${VERSION}, the release declares no range for it`,
		]);
	});

	it("a peer from another line that does not resolve is named", async () => {
		// Without its own link, or the root's, the inbox would import nothing.
		await rm(folderOf(INBOX_DIR, CLIENT));
		await rm(join(root, "node_modules", CLIENT));
		expect(await both()).toEqual([
			`${INBOX_COPY}: ${CLIENT} does not resolve, the release's range is ^${VERSION}`,
		]);
	});

	it("a dependency another line releases, outside its copies, is named", async () => {
		// A copy of the contract's own files, at its version, outside the store.
		const forked = join(root, "fork", "contract");

		for (const [path, text] of Object.entries(CONTENTS[CONTRACT] ?? {})) {
			// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
			await mkdir(dirname(join(forked, path)), { recursive: true });
			// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
			await writeFile(join(forked, path), text);
		}

		await relink(folderOf(INBOX_DIR, CONTRACT), forked);
		expect(await both()).toEqual([
			`${INBOX_COPY}: ${CONTRACT} resolves to fork/contract, not an installed copy of the release`,
		]);
	});

	it("the UI carrier without its manifest is named", async () => {
		await rm(join(folderOf(APP_DIR, APP), "release.json"));
		expect(await both()).toEqual([
			`${APP_COPY}: release.json is missing, and this deployment pins ${UI_LINE.pin.manifest}`,
		]);
	});

	it("a UI carrier whose manifest is not the one pinned is named", async () => {
		// The manifest of a release packed from another commit.
		const forged = JSON.stringify({ ...UI_RELEASE, commit: "0".repeat(40) });
		await writeFile(join(folderOf(APP_DIR, APP), "release.json"), forged);
		expect(await both()).toEqual([
			`${APP_COPY}: release.json has sha256 ${sha256(forged)}, but this deployment pins ${UI_LINE.pin.manifest}`,
		]);
	});

	it("a range is matched only by the semver the server line was tested with", async () => {
		// The server line was tested with other contents of semver than the check would load.
		const other = {
			...RELEASE,
			contents: { ...RELEASE.contents, [`semver@${SEMVER_VERSION}`]: sha256("another semver") },
		};

		await installRelease(other);
		const unverified = `not matched to the release's range ^${VERSION}: semver is not verified, semver@${SEMVER_VERSION} differs from the ${SERVER} release's tested contents`;
		expect(await checkReleases(root, [lineOf(other), UI_LINE])).toEqual([
			`${SERVER_COPY}: semver@${SEMVER_VERSION} differs from the release's tested contents`,
			`${INBOX_COPY}: ${CLIENT} resolves to ${VERSION}, ${unverified}`,
			`${APP_COPY}: ${CLIENT} resolves to ${VERSION}, ${unverified}`,
		]);
	});

	it("a range is not matched without the server line, whose semver the check loads", async () => {
		// A line of the client alone, which the UI line takes its peer from.
		const clientLine: Release = {
			version: VERSION,
			commit: "5e1f7a3b0ffee0000000000000000000000000000",
			carrier: CLIENT,
			packages: [released(CLIENT)],
			superseded: [],
			peers: { effect: "4.1.4" },
			peerRanges: { effect: "^4.1.4" },
			dependencies: { [CONTRACT]: VERSION },
			contents: {
				[`${CONTRACT}@${VERSION}`]: digestOf(CONTENTS[CONTRACT] ?? {}),
				"effect@4.1.4": digestOf(registryFiles("effect", "4.1.4")),
			},
		};

		await place(CLIENT_DIR, CLIENT, { "release.json": JSON.stringify(clientLine) });
		const unverified = `not matched to the release's range ^${VERSION}: semver is not verified, as the ${SERVER} line is not among the lines checked`;
		expect(await checkReleases(root, [lineOf(clientLine), UI_LINE])).toEqual([
			`${INBOX_COPY}: ${CLIENT} resolves to ${VERSION}, ${unverified}`,
			`${APP_COPY}: ${CLIENT} resolves to ${VERSION}, ${unverified}`,
			`${CONTRACT} is installed, but none of the lines checked releases it`,
			`${SERVER} is installed, but none of the lines checked releases it`,
		]);
	});

	it("a package in two of the lines is named", async () => {
		expect(await checkReleases(root, [SERVER_LINE, SERVER_LINE])).toEqual([
			`${CONTRACT} is in more than one of the lines checked`,
			`${SERVER} is in more than one of the lines checked`,
			`${CLIENT} is in more than one of the lines checked`,
		]);
	});

	it("no line to check is named", async () => {
		expect(await checkReleases(root, [])).toEqual(["no release line was given to check"]);
	});
});

describe("the release a carrier holds", () => {
	it("is read from the carrier the install's root imports", async () => {
		await installRelease();
		await installUi();
		expect(releaseOf(root, APP)).toEqual(UI_RELEASE);
		expect(releaseOf(root, SERVER)).toEqual(RELEASE);
	});

	it("is read from a workspace package that depends on the carrier, not the root", async () => {
		await installRelease();
		await installUi();
		// As hosted has it: the app is a dependency of `apps/app`, not of the workspace's root.
		const app = join(root, "apps", "app");
		await relink(join(app, "node_modules", APP), folderOf(APP_DIR, APP));
		await rm(join(root, "node_modules", APP));
		expect(releaseOf(app, APP)).toEqual(UI_RELEASE);
		expect(() => releaseOf(root, APP)).toThrow(`${APP} does not resolve from ${root}`);
	});

	it("says when the carrier does not resolve", () => {
		expect(() => releaseOf(root, APP)).toThrow(`${APP} does not resolve from ${root}`);
	});

	it("refuses a manifest that names another carrier", async () => {
		await installRelease();
		await installUi();
		await place(INBOX_DIR, INBOX, { "release.json": JSON.stringify(UI_RELEASE) });
		expect(() => releaseOf(root, INBOX)).toThrow(
			`${join(root, "node_modules", INBOX, "release.json")} names ${APP} as its carrier, not ${INBOX}`,
		);
	});
});

describe("the release's manifest", () => {
	it("is read from release.json in the package's folder", async () => {
		await writeFile(join(root, "release.json"), JSON.stringify(RELEASE));
		expect(releaseIn(root)).toEqual(RELEASE);
	});

	it.each([
		["no version", { ...RELEASE, version: 8 }],
		["no carrier", { ...RELEASE, carrier: undefined }],
		["a file without a digest", { ...RELEASE, packages: [{ name: SERVER, files: { a: 1 } }] }],
		["no superseded packages", { ...RELEASE, superseded: undefined }],
		["a superseded package that is not a name", { ...RELEASE, superseded: [4] }],
		["a peer without a version", { ...RELEASE, peers: { effect: null } }],
		["no peer ranges", { ...RELEASE, peerRanges: undefined }],
		["a peer range that is not a string", { ...RELEASE, peerRanges: { effect: 4 } }],
		["no tested contents", { ...RELEASE, contents: undefined }],
		["tested contents without a digest", { ...RELEASE, contents: { "hono@4.13.14": 1 } }],
		["no dependencies", { ...RELEASE, dependencies: undefined }],
		["a dependency without a version", { ...RELEASE, dependencies: { hono: 4 } }],
	])("refuses a manifest with %s", async (_, refused) => {
		const file = join(root, "release.json");
		await writeFile(file, JSON.stringify(refused));
		expect(() => releaseIn(root)).toThrow(`${file} is not a release manifest`);
	});

	it.each([
		[
			"a carrier that is not one of its packages",
			{ ...RELEASE, carrier: APP },
			`the carrier, ${APP}, is not one of its packages`,
		],
		[
			"a package outside @loopbacktools",
			{ ...RELEASE, packages: [...RELEASE.packages, { name: "left-pad", files: {} }] },
			"left-pad is not a @loopbacktools package",
		],
		[
			"a superseded package outside @loopbacktools",
			{ ...RELEASE, superseded: ["left-pad"] },
			"left-pad is not a @loopbacktools package",
		],
		[
			"a package it also supersedes",
			{ ...RELEASE, superseded: [...RELEASE.superseded, CLIENT] },
			`${CLIENT} is both released and superseded`,
		],
		[
			"a package released twice",
			{ ...RELEASE, packages: [...RELEASE.packages, released(CLIENT)] },
			`${CLIENT} is released twice`,
		],
	])("refuses a manifest with %s, and says why", async (_, refused, reason) => {
		const file = join(root, "release.json");
		await writeFile(file, JSON.stringify(refused));
		expect(() => releaseIn(root)).toThrow(`${file} is not a release manifest: ${reason}`);
	});

	it("says which file is missing", () => {
		expect(() => releaseIn(root)).toThrow(`${join(root, "release.json")} is missing`);
	});
});
