import { join } from "node:path";
import { OPEN_REVISION } from "../packages/contract/scripts/open-revision.ts";
import { OPEN_REVISION as MESSAGES_OPEN_REVISION } from "../packages/messages/scripts/open-revision.ts";
import type { PackOptions } from "../packages/server/src/release/index.ts";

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
	// /log, /names, /release, /restart and /rpc, and Messages' /client, /contract, /contract/document,
	// /contract/schema, /core and /edge. Messages' contract document imports the OpenAPI document of
	// each of its revisions, which its build copies into dist/openapi.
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
			"dist/src/rpc.d.ts",
			"dist/src/rpc.js",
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
