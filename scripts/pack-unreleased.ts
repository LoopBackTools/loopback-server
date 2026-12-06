/**
 * Packs the server line while a revision of one of its contracts is open (`OPEN_REVISION`), for
 * vendoring it into loopback-ui and hosted during development, never for publishing: the same
 * tarballs, manifest and pin as `pnpm pack:release`, with every package at a prerelease naming the
 * open revision and the commit, as `0.8.0-dev.0.r4.g34fd463`, and private, so that publishing
 * refuses it.
 *
 *     pnpm pack:unreleased
 *
 * The tarballs are written to `release/`, from a clean checkout only, which is left clean whether
 * packing succeeds or fails. The last line printed is the pin a deployment holds its install to,
 * which `readPin` reads. It refuses when no revision is open: that line is released with
 * `pnpm pack:release`.
 */
import { resolve } from "node:path";
import { packRelease, runReleaseScript } from "../packages/server/src/release/index.ts";
import { serverLine } from "./server-line.ts";

await runReleaseScript("pack-unreleased", () =>
	packRelease({ ...serverLine(resolve(import.meta.dirname, "..")), unreleased: true }),
);
