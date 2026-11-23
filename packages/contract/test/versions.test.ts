import { describe, expect, it } from "vitest";
import { readRevision, writeRevision } from "../src/versions.ts";
import { REVISION } from "../src/schema.ts";

/**
 * The one rule every part of a deployment holds a revision of the contract to in
 * `Loopback-Revision`: the edge reading a client's, a store reading the core's, and a client
 * reading the server's. A revision is written as its decimal, and a header is read as one only when
 * it is exactly that, so no form of it that no code writes is taken for a revision, this one or a
 * newer.
 */

describe("a revision in its header", () => {
	it("is written as its decimal, and read back as itself", () => {
		for (const revision of [0, 1, REVISION, REVISION + 1, 10, 123]) {
			expect(writeRevision(revision)).toBe(`${revision}`);
			expect(readRevision(writeRevision(revision))).toBe(revision);
		}
	});

	it("is no revision written any way but that, nor missing", () => {
		const newer = REVISION + 1;

		for (const written of [
			`0${REVISION}`,
			`${REVISION}.0`,
			`0x${REVISION.toString(16)}`,
			`${REVISION}e0`,
			`+${REVISION}`,
			`0${newer}`,
			`${newer}.0`,
			`0x${newer.toString(16)}`,
			`${newer}e0`,
			`+${newer}`,
			` ${REVISION}`,
			`${REVISION} `,
			`${REVISION}\n`,
			"-0",
			// A revision is a whole number from 0 up: no sign names one.
			"-4",
			`-${REVISION}`,
			`-${newer}`,
			"",
			"four",
			"Infinity",
			"NaN",
			// Past the integers a number holds exactly, so it reads back as another.
			"9007199254740993",
		]) {
			expect(readRevision(written), JSON.stringify(written)).toBeUndefined();
		}

		expect(readRevision(null)).toBeUndefined();
		expect(readRevision(undefined)).toBeUndefined();
	});
});
