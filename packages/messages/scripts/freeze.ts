/**
 * Freezes each revision of Messages' contract the spec emits that isn't frozen yet: copies
 * `openapi/openapi.<revision>.json` to `revisions/<revision>.json`, the whole document. Run it once a
 * revision is released, after `pnpm generate`. It never overwrites a revision already frozen: a
 * released revision is history, and test/domain/revisions.test.ts fails if the spec stops emitting
 * it unchanged. It skips the revision being built (`OPEN_REVISION`), which is frozen when it is
 * released. Loopback's contract freezes its own the same way (packages/contract/scripts/freeze.ts).
 */
import { copyFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openRevision } from "./open-revision.ts";

const root = join(import.meta.dirname, "..");

const emitted = readdirSync(join(root, "openapi")).flatMap(
	(name) => /^openapi\.(r\d+)\.json$/.exec(name)?.[1] ?? [],
);

for (const revision of emitted) {
	const frozen = join(root, "revisions", `${revision}.json`);

	if (existsSync(frozen) || revision === openRevision) {
		continue;
	}

	copyFileSync(join(root, "openapi", `openapi.${revision}.json`), frozen);
	// oxlint-disable-next-line no-console -- the freeze's note is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Froze revision ${revision}.`);
}
