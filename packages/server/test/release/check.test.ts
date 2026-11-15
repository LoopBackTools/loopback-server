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
			dependencies: { [CONTRACT]: VERSION, hono: "4.13.14" },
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
	dependencies: { hono: "4.13.14" },
};

/** The release a deployment pins: the one installed. */
const PIN = { version: VERSION, commit: RELEASE.commit };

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

/** Links `name` at `version` beside the copy in `dir`, as pnpm links what it resolved for it. */
const link = async (dir: string, name: string, version: string) => {
	const target = `${name.replace("/", "+")}@${version}`;
	await place(target, name, { "package.json": JSON.stringify({ name, version }) });
	const at = folderOf(dir, name);
	await mkdir(dirname(at), { recursive: true });
	await symlink(folderOf(target, name), at, "dir");
};

/** Installs `name` from the release's contents in `dir`, beside `effect` and its dependencies. */
const installCopy = async (name: string, dir: string, effect: string) => {
	await place(dir, name, CONTENTS[name] ?? {});
	await link(dir, "effect", effect);
	if (name === CONTRACT) return;
	// The contract the server and the client depend on is the release's copy of it.
	const contract = folderOf(SIBLING_DIR, CONTRACT);
	await mkdir(dirname(folderOf(dir, CONTRACT)), { recursive: true });
	await symlink(contract, folderOf(dir, CONTRACT), "dir");
	if (name !== SERVER) return;
	await link(dir, "hono", "4.13.14");
	// The server carries the manifest of its release beside its package.json.
	await place(dir, name, { "release.json": JSON.stringify(RELEASE) });
};

/** Installs the release as pnpm does: each package once, its peer `effect` at the version tested. */
const installRelease = async () => {
	for (const name of [CONTRACT, SERVER, CLIENT]) {
		await installCopy(name, dirOf(name, VERSION, "4.1.4"), "4.1.4");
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
