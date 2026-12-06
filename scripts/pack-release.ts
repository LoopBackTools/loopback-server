/**
 * Packs the server line's release: the contract, the server, Messages and the client, built from the
 * commit checked out, with the manifest of the release in the server's tarball. A deployment's
 * install is held to that manifest by `checkReleases` from `@loopbacktools/server/release`.
 *
 *     pnpm pack:release
 *
 * The tarballs are written to `release/`, from a clean checkout only. The last line printed is the
 * pin a deployment holds its install to: the version, the commit, and the sha256 of the manifest,
 * which `readPin` from `@loopbacktools/server/release` reads. A refusal is told on stderr, and the
 * script exits 1.
 *
 * Before anything is packed, it refuses while any migration of a store the line ships is not
 * recorded as shipped, or is recorded otherwise (`unshippedIn`, from tools/migrations): a store runs
 * each migration once, so one a release ships must be recorded, with `pnpm freeze:migrations` in its
 * package, for a test to hold it as it shipped. An unreleased pack (`pnpm pack:unreleased`) ships
 * nothing a store keeps, so its migrations stay free.
 */
import { join, resolve } from "node:path";
import {
	PackRefusal,
	packRelease,
	runReleaseScript,
} from "../packages/server/src/release/index.ts";
import { unshippedIn } from "../tools/migrations/migrations.ts";
import { serverLine } from "./server-line.ts";

const line = serverLine(resolve(import.meta.dirname, ".."));

await runReleaseScript("pack-release", async () => {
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
});
