import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RPC_FLOOR } from "../packages/server/src/log/service.ts";

/**
 * The oldest answer form the server line's callers read (`RPC_FLOOR`), held to whether the legacy
 * readers of the bare answer are still there (`log/legacy.ts`): 1 while they are, 2 once they are
 * gone. Apart from the legacy readers' own tests, and importing nothing of `legacy.ts`, so it is left
 * standing when the file is deleted, and holds the floor to 2 from then on.
 */

/** Where the server keeps its legacy readers, which the line after `BARE_ANSWERS_LAST` deletes. */
const LEGACY = join(import.meta.dirname, "..", "packages/server/src/log/legacy.ts");

describe("the oldest answer form the server line's callers read", () => {
	it("is the bare answer, 1, while the legacy readers are there, and the envelope, 2, once they are gone", () => {
		expect(
			{ legacyReaders: existsSync(LEGACY), floor: RPC_FLOOR },
			"RPC_FLOOR must be 1 while log/legacy.ts exists, and 2 once it doesn't",
		).toEqual(
			existsSync(LEGACY) ? { legacyReaders: true, floor: 1 } : { legacyReaders: false, floor: 2 },
		);
	});
});
