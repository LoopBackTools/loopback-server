/**
 * Packs the server line while its contract's revision is open (`OPEN_REVISION`), for vendoring it
 * into loopback-ui and hosted during development, never for publishing: the same tarballs, manifest
 * and pin as `pnpm pack:release`, with every package at a prerelease naming the open revision and the
 * commit, as `0.8.0-dev.0.r4.g34fd463`, and private, so that publishing refuses it.
 *
 *     pnpm pack:unreleased
 *
 * The tarballs are written to `release/`, from a clean checkout only, which is left clean whether
 * packing succeeds or fails. The last line printed is the pin a deployment holds its install to. It
 * refuses when no revision is open: that line is released with `pnpm pack:release`.
 */
import { resolve } from "node:path";
import { PackRefusal, packRelease } from "../packages/server/src/release/index.ts";
import { serverLine } from "./server-line.ts";

try {
	await packRelease({ ...serverLine(resolve(import.meta.dirname, "..")), unreleased: true });
} catch (error) {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	if (!(error instanceof PackRefusal)) {
		throw error;
	}

	// oxlint-disable-next-line no-console -- the script's refusal is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.error(`pack-unreleased: ${error.message}`);
	process.exitCode = 1;
}
