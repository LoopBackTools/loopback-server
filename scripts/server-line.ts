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
	// The code generated from the contract is not committed, so a change to what a package ships could
	// leave it behind without anything failing. The release check and the log line's helper are
	// subpaths a deployment imports by name, so they must ship too.
	mustShip: {
		"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
		"@loopbacktools/server": ["dist/src/edge/generated/", "dist/src/release/", "dist/src/log/"],
		"@loopbacktools/client": ["dist/src/"],
	},
	// The packages these replaced: protocol by the contract, core by the server, sdk by the client.
	superseded: ["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"],
	// The contract's revision being built: packing refuses while there is one.
	openRevision: OPEN_REVISION,
});
