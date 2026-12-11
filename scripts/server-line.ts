import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OPEN_REVISION } from "../packages/contract/scripts/open-revision.ts";
import { OPEN_REVISION as MESSAGES_OPEN_REVISION } from "../packages/messages/scripts/open-revision.ts";
import { PackRefusal, packRelease } from "../packages/server/src/release/index.ts";
import type { PackOptions } from "../packages/server/src/release/index.ts";
import { unshippedIn } from "../tools/migrations/migrations.ts";

/** The server line, as `pnpm pack:release` packs it from the workspace at `root`, into `release/`. */
export const serverLine = (root: string): PackOptions => ({
	root,
	out: join(root, "release"),
	carrier: "@loopbacktools/server",
	// In the order they depend on each other: Messages is mounted by the server's edge, and writes the
	// server's log line.
	folders: {
		"@loopbacktools/contract": "packages/contract",
		"@loopbacktools/server": "packages/server",
		"@loopbacktools/messages": "packages/messages",
		"@loopbacktools/client": "packages/client",
	},
	// The code generated from a contract is not committed, nor is a package's version, generated into
	// src/log, so a change to what a package ships could leave either behind without anything failing.
	// A deployment imports each of the server's subpaths by name, and each of Messages', so every one
	// ships its types and its code, as publishConfig.exports names them: the server's /core, /edge,
	// /log, /names, /release, /restart, /rpc and /wire, and Messages' /client, /contract,
	// /contract/document, /contract/schema, /core, /edge, /rpc and /wire. Messages' contract document
	// imports the OpenAPI document of each of its revisions, which its build copies into dist/openapi.
	mustShip: {
		"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
		"@loopbacktools/server": [
			"dist/src/edge/generated/",
			"dist/src/log/generated/",
			"dist/src/core/index.d.ts",
			"dist/src/core/index.js",
			"dist/src/edge/index.d.ts",
			"dist/src/edge/index.js",
			"dist/src/log/index.d.ts",
			"dist/src/log/index.js",
			"dist/src/names.d.ts",
			"dist/src/names.js",
			"dist/src/release/index.d.ts",
			"dist/src/release/index.js",
			"dist/src/restart.d.ts",
			"dist/src/restart.js",
			"dist/src/rpc/index.d.ts",
			"dist/src/rpc/index.js",
			"dist/src/rpc/wire.d.ts",
			"dist/src/rpc/wire.js",
		],
		"@loopbacktools/messages": [
			"dist/openapi/",
			"dist/src/contract/generated/",
			"dist/src/edge/generated/",
			"dist/src/log/generated/",
			"dist/src/client/index.d.ts",
			"dist/src/client/index.js",
			"dist/src/contract/generated/document.gen.d.ts",
			"dist/src/contract/generated/document.gen.js",
			"dist/src/contract/index.d.ts",
			"dist/src/contract/index.js",
			"dist/src/contract/schema.d.ts",
			"dist/src/contract/schema.js",
			"dist/src/core/index.d.ts",
			"dist/src/core/index.js",
			"dist/src/edge/index.d.ts",
			"dist/src/edge/index.js",
			"dist/src/rpc/index.d.ts",
			"dist/src/rpc/index.js",
			"dist/src/rpc/wire.d.ts",
			"dist/src/rpc/wire.js",
		],
		"@loopbacktools/client": ["dist/src/"],
	},
	// The packages these replaced: protocol by the contract, core by the server, sdk by the client.
	superseded: ["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"],
	// The revision being built of each contract the line ships, Loopback's and Messages': packing
	// refuses while any is open.
	openRevisions: {
		"@loopbacktools/contract": OPEN_REVISION,
		"@loopbacktools/messages": MESSAGES_OPEN_REVISION,
	},
});

/**
 * Where the server keeps the legacy halves of its RPC answer (`log/legacy.ts`): how a callee answers
 * a caller that names no `rpc`, and how a caller reads an older callee's bare answer, for one release
 * line; every legacy piece elsewhere is typed by it or calls into it.
 */
export const LEGACY_FILE = "src/log/legacy.ts";

/** A version's release, its `major.minor.patch`, as numbers: a prerelease's is the release's own. */
const releaseOf = (version: string): ReadonlyArray<number> =>
	(version.split("-", 1)[0] ?? "").split(".").map(Number);

/**
 * Whether `version` is in a release line, `major.minor`, past `line`: a patch of `line` is not, and a
 * prerelease of a later line is.
 */
export const pastLine = (version: string, line: string): boolean => {
	const a = releaseOf(version);
	const b = releaseOf(line);

	for (let at = 0; at < 2; at++) {
		const [x = 0, y = 0] = [a[at], b[at]];

		if (x !== y) {
			return x > y;
		}
	}

	return false;
};

/**
 * Why `line` can't be packed while the server's legacy halves are still there (`LEGACY_FILE`): its
 * carrier's version is in a release line past the last that answers bare (`BARE_ANSWERS_LAST`, which
 * the file declares), so the file should be gone, and with it every legacy piece, as removing them
 * breaks a caller of the line before. `undefined` once the file is gone, or while the version is in
 * that line, a patch of it included, or an earlier one.
 */
export const legacyRefusal = (line: PackOptions): string | undefined => {
	const server = line.folders["@loopbacktools/server"];

	if (server === undefined) {
		return undefined;
	}

	const legacy = join(line.root, server, LEGACY_FILE);

	if (!existsSync(legacy)) {
		return undefined;
	}

	const last = /BARE_ANSWERS_LAST = "([^"]+)"/.exec(readFileSync(legacy, "utf8"))?.[1];
	const carrier = line.folders[line.carrier];

	// SAFETY: a package of the line's manifest names its version, as packing reads it too.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is JSON, and its version a string, as `pnpm pack` requires of it
	const { version } = JSON.parse(
		readFileSync(join(line.root, carrier ?? server, "package.json"), "utf8"),
	) as { readonly version: string };

	if (last === undefined) {
		return `${server}/${LEGACY_FILE} names no BARE_ANSWERS_LAST, so the release it ends with can't be told`;
	}

	return pastLine(version, last)
		? `${version} is past the ${last} line, the last whose callees answer a caller naming no rpc bare, and ${server}/${LEGACY_FILE} is still there: delete it, and every legacy piece with it, before releasing`
		: undefined;
};

/**
 * Packs `line`'s release, as `pnpm pack:release` does (`packRelease`), but first refuses, packing
 * nothing, while any migration of a store the line ships is not recorded as shipped, or is recorded
 * otherwise (`unshippedIn`, from tools/migrations): a store runs each migration once, so one a release
 * ships must be recorded, with `pnpm freeze:migrations` in its package, for a test to hold it as it
 * shipped. It refuses too while the server's legacy halves are still there past the last release that
 * answers bare (`legacyRefusal`). An unreleased pack (`pnpm pack:unreleased`) ships nothing a store
 * keeps, so its migrations stay free, and it packs with `packRelease` alone.
 */
export const packLine = async (line: PackOptions) => {
	const legacy = legacyRefusal(line);

	if (legacy !== undefined) {
		throw new PackRefusal(legacy);
	}

	const unshipped = await unshippedIn(
		Object.fromEntries(
			Object.entries(line.folders).map(([name, folder]) => [name, join(line.root, folder)]),
		),
	);

	if (unshipped.length > 0) {
		throw new PackRefusal(
			`the migrations a release ships are each recorded as shipped, and these aren't: ${unshipped.join("; ")}. Record them with pnpm freeze:migrations in the package, and commit the record, before releasing`,
		);
	}

	return packRelease(line);
};
