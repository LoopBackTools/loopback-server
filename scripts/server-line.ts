import { join } from "node:path";
import { OPEN_REVISION } from "../packages/contract/scripts/open-revision.ts";
import type { PackOptions } from "../packages/server/src/release/index.ts";

/** The server line, as `pnpm pack:release` packs it from the workspace at `root`, into `release/`. */
export const serverLine = (root: string): PackOptions => ({
	root,
	out: join(root, "release"),
	carrier: "@loopbacktools/server",
	// In the order they depend on each other.
	folders: {
		"@loopbacktools/contract": "packages/contract",
		"@loopbacktools/server": "packages/server",
		"@loopbacktools/client": "packages/client",
	},
	// The code generated from the contract is not committed, nor is the server's version, generated
	// into src/log, so a change to what a package ships could leave either behind without anything
	// failing. A deployment imports each of the server's subpaths by name, so every one ships its types
	// and its code: /core, /edge, /log, /names, /release and /rpc, as publishConfig.exports names
	// them.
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
			"dist/src/rpc.d.ts",
			"dist/src/rpc.js",
		],
		"@loopbacktools/client": ["dist/src/"],
	},
	// The packages these replaced: protocol by the contract, core by the server, sdk by the client.
	superseded: ["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"],
	// The contract's revision being built: packing refuses while there is one.
	openRevision: OPEN_REVISION,
});
