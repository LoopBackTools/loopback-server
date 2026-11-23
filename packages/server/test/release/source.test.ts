import { readRevision, writeRevision } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import {
	formatPin,
	isUnreleased,
	PinRefusal,
	readPin,
	readSource,
	sourceLine,
	unreleasedRevision,
} from "../../src/release/index.ts";
import type { Pin, VendoredLine } from "../../src/release/index.ts";
import { unreleasedVersion } from "../../src/release/pack.ts";

/**
 * The pin a pack prints last, the vendor note a deployment records it in, and the stamp an unreleased
 * line's version carries are written by the release module, and the UI line and both deployments
 * read them with its readers, so a change to how one is written can't leave a reader behind.
 */

/** The server line both deployments vendor today, as their vendor/SOURCE records it. */
const SERVER: VendoredLine = {
	repo: "loopback-server",
	packed: "51774bc0c4ed01d3d20b05feb3be040ad08fd5f6",
	pin: {
		version: "0.8.0-dev.0.r4.g51774bc",
		commit: "51774bc0c4ed01d3d20b05feb3be040ad08fd5f6",
		manifest: "56a37b95c130ddabb148df85fc2c93235fbcae1b5e732382e2882a382f314f65",
	},
};

/** The UI line both deployments vendor today. */
const UI: VendoredLine = {
	repo: "loopback-ui",
	packed: "9141bb14b471fe17e5dd8b96fb0dd1bd1dd451c5",
	pin: {
		version: "0.8.0-dev.0.r4.g9141bb1",
		commit: "9141bb14b471fe17e5dd8b96fb0dd1bd1dd451c5",
		manifest: "76843dacdc4d727410e014942730c74811788e636feca6e7d5896a74fd65afe8",
	},
};

/** Both deployments' vendor/SOURCE today, byte for byte. */
const SOURCE = `loopback-server 51774bc0c4ed01d3d20b05feb3be040ad08fd5f6 { version: "0.8.0-dev.0.r4.g51774bc", commit: "51774bc0c4ed01d3d20b05feb3be040ad08fd5f6", manifest: "56a37b95c130ddabb148df85fc2c93235fbcae1b5e732382e2882a382f314f65" }
loopback-ui 9141bb14b471fe17e5dd8b96fb0dd1bd1dd451c5 { version: "0.8.0-dev.0.r4.g9141bb1", commit: "9141bb14b471fe17e5dd8b96fb0dd1bd1dd451c5", manifest: "76843dacdc4d727410e014942730c74811788e636feca6e7d5896a74fd65afe8" }
`;

/** Each line of `SOURCE`, the server line's and the UI line's. */
const [SERVER_LINE = "", UI_LINE = ""] = SOURCE.split("\n");

/** The pin of `SOURCE`'s server line, as its pack printed it. */
const PRINTED = SERVER_LINE.replace(/^\S+ \S+ /, "");

/** The pin of `SOURCE`'s UI line. */
const PRINTED_UI = UI_LINE.replace(/^\S+ \S+ /, "");

/** What `read` throws, or `undefined` when it returns. */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: what a function throws is unknown, as its catch clause holds it, and naming it anything else is an assertion no-unsafe-type-assertion refuses
const thrownBy = (read: () => unknown): unknown => {
	try {
		read();

		return undefined;
	} catch (error) {
		return error;
	}
};

describe("the pin a pack prints", () => {
	it("is written as a pack has always printed it, and as vendor/SOURCE records it", () => {
		expect(formatPin(SERVER.pin)).toBe(PRINTED);
	});

	it.each([
		["an unreleased line's", SERVER.pin],
		["a release's", { ...SERVER.pin, version: "0.8.0" }],
		["one with build metadata", { ...SERVER.pin, version: "0.8.0-dev.0.r4.g51774bc+x" }],
	])("reads back as it was written, for %s", (_, pin: Pin) => {
		expect(readPin(formatPin(pin))).toStrictEqual(pin);
	});

	it("reads from everything a pack printed, which ends with it, indented", () => {
		const printed = `> pnpm install --frozen-lockfile\nPacked 0.8.0-dev.0.r4.g51774bc, unreleased:\n  { version: "0.8.0-dev.0", commit: "x", manifest: "0" }\nA deployment that vendors it pins it, in its call to checkReleases, as:\n  ${formatPin(SERVER.pin)}\n`;

		expect(readPin(printed)).toStrictEqual(SERVER.pin);
	});

	it.each([
		["a field dropped", PRINTED.replace(/, manifest: "[0-9a-f]+"/, "")],
		["a space dropped", PRINTED.replace("{ ", "{")],
		["a short commit", PRINTED.replace(/commit: "([0-9a-f]{7})[0-9a-f]+"/, 'commit: "$1"')],
		["a manifest that isn't a sha256", PRINTED.replace(/manifest: "[0-9a-f]+"/, 'manifest: "f00"')],
		["a version that isn't semver", PRINTED.replace(/version: "[^"]+"/, 'version: "0.8"')],
		[
			"fields out of order",
			PRINTED.replace(/^\{ (version: "[^"]+"), (commit: "[^"]+"),/, "{ $2, $1,"),
		],
		["nothing printed after it but more output", `${PRINTED}\ndone`],
		["nothing at all", ""],
	])("refuses a pin with %s, naming the line", (_, line) => {
		const last = line.trimEnd().split("\n").at(-1)?.trim() ?? "";

		expect(thrownBy(() => readPin(line))).toStrictEqual(
			new PinRefusal(
				`the pin isn't { version: "<semver>", commit: "<sha>", manifest: "<sha256>" }, as a pack prints it: ${last}`,
			),
		);
	});
});

describe("vendor/SOURCE", () => {
	it("reads both deployments' note, a line per repository, in its order", () => {
		expect(readSource(SOURCE)).toStrictEqual([SERVER, UI]);
	});

	it("reads back the lines it writes, one to a line", () => {
		const written = `${[SERVER, UI].map((line) => sourceLine(line)).join("\n")}\n`;

		expect(written).toBe(SOURCE);
		expect(readSource(written)).toStrictEqual([SERVER, UI]);
	});

	it("passes over blank lines, which hold no pin", () => {
		expect(readSource(`\n${SERVER_LINE}\n  \n${UI_LINE}`)).toStrictEqual([SERVER, UI]);
		expect(readSource("")).toStrictEqual([]);
	});

	it.each([
		[
			"junk",
			`${SOURCE}not a pin\n`,
			'vendor/SOURCE has a line that isn\'t "<repository> <commit> <pin>": not a pin',
		],
		[
			"a line with no commit packed",
			`loopback-server ${PRINTED}\n`,
			`vendor/SOURCE has a line that isn't "<repository> <commit> <pin>": loopback-server ${PRINTED}`,
		],
		[
			"a line whose pin isn't one",
			`loopback-server ${SERVER.packed} ${PRINTED.replace("{ ", "{")}\n`,
			`vendor/SOURCE has a line that isn't "<repository> <commit> <pin>": loopback-server ${SERVER.packed} ${PRINTED.replace("{ ", "{")}`,
		],
		[
			"a line naming two commits",
			`loopback-ui ${"a".repeat(40)} ${PRINTED_UI}\n`,
			`vendor/SOURCE's line for loopback-ui names two commits: loopback-ui ${"a".repeat(40)} ${PRINTED_UI}`,
		],
		[
			"a repository named twice",
			`${SOURCE}${UI_LINE}\n`,
			"vendor/SOURCE has more than one line for loopback-ui",
		],
	])("refuses %s", (_, text, reason) => {
		expect(thrownBy(() => readSource(text))).toStrictEqual(new PinRefusal(reason));
	});

	it.each([
		[
			"a commit packed that isn't the pin's",
			{ ...UI, packed: SERVER.packed },
			`vendor/SOURCE's line for loopback-ui names two commits: loopback-ui ${SERVER.packed} ${PRINTED_UI}`,
		],
		[
			"a repository with a space in its name",
			{ ...UI, repo: "loopback ui" },
			`vendor/SOURCE has a line that isn't "<repository> <commit> <pin>": loopback ui ${UI.packed} ${PRINTED_UI}`,
		],
	])("refuses to write a line it couldn't read back: %s", (_, line, reason) => {
		expect(thrownBy(() => sourceLine(line))).toStrictEqual(new PinRefusal(reason));
	});
});

describe("the stamp of an unreleased line", () => {
	const commit = "51774bc0c4ed01d3d20b05feb3be040ad08fd5f6";

	it("is read with build metadata after it", () => {
		expect(isUnreleased("0.8.0-dev.0.r4.g51774bc+x")).toBe(true);
		expect(unreleasedRevision("0.8.0-dev.0.r4.g51774bc+x")).toBe(4);
	});

	it.each([["0.8.0-dev.0"], ["0.8.0"], ["1.2.0-rc.1+build.7"], ["0.10.0-dev.0"]])(
		"is read back from the version a pack stamps %s with",
		(version) => {
			for (const revision of [0, 4, 12]) {
				const stamped = unreleasedVersion(version, revision, commit);

				expect(isUnreleased(stamped)).toBe(true);
				expect(unreleasedRevision(stamped)).toBe(revision);
			}
		},
	);

	it("reads a revision by the contract's one rule: its exact decimal, as `writeRevision` writes it", () => {
		expect(unreleasedRevision(`0.8.0-dev.0.r${writeRevision(4)}.g51774bc`)).toBe(4);

		for (const written of ["04", "00", "4e0", "0x4"]) {
			const version = `0.8.0-dev.0.r${written}.g51774bc`;

			expect({
				version,
				revision: unreleasedRevision(version),
				unreleased: isUnreleased(version),
			}).toEqual({
				version,
				revision: undefined,
				unreleased: false,
			});
		}
	});

	it("reads a revision as the contract does, case by case, and writes it as the contract does", () => {
		// The release check can't import the contract's rule, so it holds its own: this is what keeps
		// the two one rule.
		for (const written of [
			"0",
			"4",
			"12",
			"04",
			"00",
			"4e0",
			"0x4",
			"1e3",
			"9007199254740992",
			"9007199254740993",
			"Infinity",
			"NaN",
			"r",
			"-0",
			"-4",
		]) {
			expect(unreleasedRevision(`0.8.0-dev.0.r${written}.g51774bc`), written).toBe(
				readRevision(written),
			);
		}

		// A revision is a whole number from 0 up: no sign names one.
		expect(unreleasedRevision("0.8.0-dev.0.r-4.g51774bc")).toBeUndefined();
		expect(unreleasedRevision("0.8.0-dev.0.r-0.g51774bc")).toBeUndefined();
		expect(unreleasedRevision("0.8.0-dev.0.r4.g51774bc")).toBe(4);

		// And across a generated set of candidates: signs, leading zeros, exponents, hex, huge values
		// and words, each read the same by the copy as by the contract's rule.
		const signs = ["", "-", "+", "0", "00", "-0"];

		const bodies = [
			"",
			"0",
			"4",
			"12",
			"1e3",
			"4e0",
			"0x4",
			"0b1",
			"4-",
			"4_0",
			"4.0",
			"Infinity",
			"NaN",
			"abc",
			"9007199254740991",
			"9007199254740992",
			"9007199254740993",
			"1".repeat(400),
		];

		const candidates = signs.flatMap((sign) => bodies.map((body) => `${sign}${body}`));

		const disagreeing = candidates.filter(
			(written) => unreleasedRevision(`0.8.0-dev.0.r${written}.g51774bc`) !== readRevision(written),
		);

		expect(candidates.length).toBeGreaterThan(100);
		expect(disagreeing).toEqual([]);

		for (const revision of [0, 4, 12, 123]) {
			expect(
				unreleasedVersion("0.8.0-dev.0", revision, "51774bc0c4ed01d3d20b05feb3be040ad08fd5f6"),
			).toBe(`0.8.0-dev.0.r${writeRevision(revision)}.g51774bc`);
		}
	});

	it.each([
		["a release", "0.8.0"],
		["a prerelease", "0.8.0-dev.0"],
		["a prerelease with build metadata", "0.8.0-dev.0+r4.g51774bc"],
		["a short sha without its g", "0.8.0-dev.0.r4.51774bc"],
		["a revision without its r", "0.8.0-dev.0.4.g51774bc"],
		["a revision written r4.0", "0.8.0-dev.0.r4.0.g51774bc"],
		["a stamp that isn't the prerelease's last", "0.8.0-dev.0.r4.g51774bc.1"],
		["a version that isn't semver", "0.8-dev.0.r4.g51774bc"],
	])("is not on %s", (_, version) => {
		expect(isUnreleased(version)).toBe(false);
		expect(unreleasedRevision(version)).toBeUndefined();
	});
});
