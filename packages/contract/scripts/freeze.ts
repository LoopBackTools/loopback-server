/**
 * Freezes each revision of the contract the spec emits that isn't frozen yet: copies
 * `openapi/openapi.<n>.json` to `revisions/<n>.json`, and writes the frames of a thread's room beside
 * it, to `revisions/<n>.room.json` (`roomFrames`). Run it once, after declaring a new revision
 * and running `pnpm generate`. It never overwrites a revision already frozen: a shipped revision is
 * history, and `test/revisions.test.ts` fails if the spec stops emitting it unchanged. It skips the
 * revision being built (`OPEN_REVISION`), which is frozen when it is released.
 */
import { copyFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRevision, writeRevision } from "../src/versions.ts";
import { OPEN_REVISION } from "./open-revision.ts";
import { roomFrames } from "./room-frames.ts";

const root = join(import.meta.dirname, "..");

const emitted = readdirSync(join(root, "openapi")).flatMap((name) => {
	const revision = readRevision(/^openapi\.(\d+)\.json$/.exec(name)?.[1]);

	return revision === undefined ? [] : [revision];
});

for (const revision of emitted) {
	const frozen = join(root, "revisions", `${writeRevision(revision)}.json`);

	if (existsSync(frozen) || revision === OPEN_REVISION) {
		continue;
	}

	copyFileSync(join(root, "openapi", `openapi.${writeRevision(revision)}.json`), frozen);

	writeFileSync(
		join(root, "revisions", `${writeRevision(revision)}.room.json`),
		`${JSON.stringify(roomFrames(), null, "\t")}\n`,
	);

	// oxlint-disable-next-line no-console -- the freeze's note is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(`Froze revision ${writeRevision(revision)}.`);
}
