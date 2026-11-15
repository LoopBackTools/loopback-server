/**
 * Packs the server line's release: the contract, the server and the client, built from the commit
 * checked out, with the manifest of the release in the server's tarball. A deployment's install is
 * held to that manifest by `checkReleases` from `@loopbacktools/server/release`.
 *
 *     pnpm pack:release
 *
 * The tarballs are written to `release/`, from a clean checkout only. The last line printed is the
 * pin a deployment holds its install to: the version, the commit, and the sha256 of the manifest.
 */
import { join, resolve } from "node:path";
import { PackRefusal, packRelease } from "../packages/server/src/release/index.ts";

const root = resolve(import.meta.dirname, "..");

try {
	await packRelease({
		root,
		out: join(root, "release"),
		carrier: "@loopbacktools/server",
		// In the order they depend on each other.
		folders: {
			"@loopbacktools/contract": "packages/contract",
			"@loopbacktools/server": "packages/server",
			"@loopbacktools/client": "packages/client",
		},
		// The code generated from the contract is not committed, so a change to what a package ships
		// could leave it behind without anything failing.
		mustShip: {
			"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
			"@loopbacktools/server": ["dist/src/edge/generated/", "dist/src/release/"],
			"@loopbacktools/client": ["dist/src/"],
		},
		// The packages these replaced: protocol by the contract, core by the server, sdk by the client.
		superseded: ["@loopbacktools/protocol", "@loopbacktools/core", "@loopbacktools/sdk"],
	});
} catch (error) {
	if (!(error instanceof PackRefusal)) throw error;
	console.error(`pack-release: ${error.message}`);
	process.exitCode = 1;
}
