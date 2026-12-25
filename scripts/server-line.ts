import { join } from "node:path";
import { OPEN_REVISION as CONNECT_OPEN_REVISION } from "../packages/connect/scripts/open-revision.ts";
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
	// server's log line, as Connect does.
	folders: {
		"@loopbacktools/contract": "packages/contract",
		"@loopbacktools/server": "packages/server",
		"@loopbacktools/messages": "packages/messages",
		"@loopbacktools/connect": "packages/connect",
		"@loopbacktools/client": "packages/client",
	},
	// The code generated from a contract is not committed, nor is a package's version, generated into
	// src/log, so a change to what a package ships could leave either behind without anything failing.
	// A deployment imports each of the server's subpaths by name, and each of Messages', so every one
	// ships its types and its code, as publishConfig.exports names them: the server's /body, /composite,
	// /core, /edge, /log, /names, /release, /restart, /rpc, /runtime, /sockets and /wire, and Messages' /client, /contract,
	// /contract/document, /contract/schema, /core, /edge, /rpc and /wire, and Connect's /contract,
	// /contract/document, /contract/schema, /edge and /store. Messages' contract document, and Connect's,
	// imports the OpenAPI document of each of its revisions, which its build copies into dist/openapi.
	// Connect ships the values every side must agree on too, in vectors/.
	mustShip: {
		"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
		"@loopbacktools/server": [
			"dist/src/edge/generated/",
			"dist/src/log/generated/",
			"dist/src/body.d.ts",
			"dist/src/body.js",
			"dist/src/composite.d.ts",
			"dist/src/composite.js",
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
			"dist/src/runtime.d.ts",
			"dist/src/runtime.js",
			"dist/src/sockets.d.ts",
			"dist/src/sockets.js",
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
		"@loopbacktools/connect": [
			"dist/openapi/",
			"dist/src/contract/generated/",
			"dist/src/edge/generated/",
			"dist/src/log/generated/",
			"vectors/",
			"dist/src/contract/generated/document.gen.d.ts",
			"dist/src/contract/generated/document.gen.js",
			"dist/src/contract/index.d.ts",
			"dist/src/contract/index.js",
			"dist/src/contract/schema.d.ts",
			"dist/src/contract/schema.js",
			"dist/src/edge/index.d.ts",
			"dist/src/edge/index.js",
			"dist/src/store/index.d.ts",
			"dist/src/store/index.js",
		],
		"@loopbacktools/client": ["dist/src/"],
	},
	// The packages these replaced: protocol by the contract, core by the server, sdk by the client.
	superseded: ["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"],
	// The revision being built of each contract the line ships, Loopback's, Messages' and Connect's: packing
	// refuses while any is open.
	openRevisions: {
		"@loopbacktools/contract": OPEN_REVISION,
		"@loopbacktools/messages": MESSAGES_OPEN_REVISION,
		"@loopbacktools/connect": CONNECT_OPEN_REVISION,
	},
});

/**
 * Packs `line`'s release, as `pnpm pack:release` does (`packRelease`), but first refuses, packing
 * nothing, while any migration of a store the line ships is not recorded as shipped, or is recorded
 * otherwise (`unshippedIn`, from tools/migrations): a store runs each migration once, so one a release
 * ships must be recorded, with `pnpm freeze:migrations` in its package, for a test to hold it as it
 * shipped. An unreleased pack (`pnpm pack:unreleased`) ships nothing a store
 * keeps, so its migrations stay free, and it packs with `packRelease` alone.
 */
export const packLine = async (line: PackOptions) => {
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
