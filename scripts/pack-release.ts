/**
 * Packs the server line's release: the contract, the server and the client, built from the commit
 * checked out, with the manifest of the release in the server's tarball. A deployment's install is
 * held to that manifest by `checkReleases` from `@loopbacktools/server/release`.
 *
 *     pnpm pack:release
 *
 * The tarballs are written to `release/`, from a clean checkout only. The last line printed is the
 * pin a deployment holds its install to: the version, the commit, and the sha256 of the manifest,
 * which `readPin` from `@loopbacktools/server/release` reads. A refusal is told on stderr, and the
 * script exits 1.
 */
import { resolve } from "node:path";
import { packRelease, runReleaseScript } from "../packages/server/src/release/index.ts";
import { serverLine } from "./server-line.ts";

await runReleaseScript("pack-release", () =>
	packRelease(serverLine(resolve(import.meta.dirname, ".."))),
);
