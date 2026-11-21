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
import { resolve } from "node:path";
import { PackRefusal, packRelease } from "../packages/server/src/release/index.ts";
import { serverLine } from "./server-line.ts";

try {
	await packRelease(serverLine(resolve(import.meta.dirname, "..")));
} catch (error) {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	if (!(error instanceof PackRefusal)) {
		throw error;
	}

	// oxlint-disable-next-line no-console -- the script's refusal is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.error(`pack-release: ${error.message}`);
	process.exitCode = 1;
}
