import { describe, expect, it } from "vitest";
import { answeredRevision, readRevision, writeRevision } from "../src/versions.ts";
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

/** What a server makes of the revision a request names, and what it tells the client that named it. */
describe("the revision a request is answered in", () => {
	const served = { oldest: 6, latest: 8 };

	it("is the one it names, wherever the server serves it, and never the latest beside it", () => {
		for (const named of ["6", "7", "8"]) {
			expect(answeredRevision(named, served), named).toEqual({ served: true, says: Number(named) });
		}
	});

	it("is the latest where it names none", () => {
		expect(answeredRevision(undefined, served)).toEqual({ served: true, says: 8 });
		expect(answeredRevision(null, served)).toEqual({ served: true, says: 8 });
	});

	it("is the latest, and a refusal, where the server doesn't serve the one it names", () => {
		for (const named of ["5", "9", "0", "06", "6.0", "0x6", "+6", " 6", "", "six"]) {
			expect(answeredRevision(named, served), JSON.stringify(named)).toEqual({
				served: false,
				says: 8,
			});
		}
	});
});
