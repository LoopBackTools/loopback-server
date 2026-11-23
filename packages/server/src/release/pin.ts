import type { Pin } from "./check.ts";

/**
 * The text a line's pin is told in: the pin a pack prints last, the vendor note a deployment records
 * each line it vendors in, `vendor/SOURCE`, and the stamp an unreleased line's version carries. The
 * release module writes each of them, so the UI line and the deployments read them with these
 * readers, never with a pattern of their own that a change here would leave behind.
 */

/** Why a pin, or a vendor note of pins, was not read: it isn't as `formatPin` or `sourceLine` wrote. */
export class PinRefusal extends Error {}

/** A semver version: its release, its prerelease after `-`, if any, and its build metadata after `+`. */
export const SEMVER =
	/^(?<release>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-(?<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(?<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** A pin, as `formatPin` writes it: a version, a commit's full sha and a sha256, in that order. */
const PIN =
	/^\{ version: "(?<version>[^"]+)", commit: "(?<commit>[0-9a-f]{40})", manifest: "(?<manifest>[0-9a-f]{64})" \}$/;

/** A line of vendor/SOURCE, as `sourceLine` writes it: a repository, the commit packed, a pin. */
const LINE = /^(?<repo>\S+) (?<packed>[0-9a-f]{40}) (?<pin>.*)$/;

/**
 * The stamp `unreleasedVersion` appends to a prerelease, or makes the prerelease: the open revision
 * and the commit's short sha, as its last two identifiers. Whatever identifier stands where the
 * revision does matches, and `readRevision` says whether it is one.
 */
const STAMP = /(?:^|\.)r(?<revision>[0-9A-Za-z-]+)\.g[0-9a-f]{7}$/;

/**
 * The revision `written` is, by the contract's one rule (`readRevision`, in
 * `@loopbacktools/contract`): only its exact decimal, a whole number from 0 up, so `04`, `4e0`, `0x4` and `-4` are none. Held here
 * beside it, not imported, since the release check imports nothing it hasn't verified, and the
 * contract's package is one it reads the install of. `test/release/source.test.ts` holds it to
 * the contract's, case by case.
 */
const revisionOf = (written: string | undefined): number | undefined => {
	if (written === undefined) {
		return undefined;
	}

	const revision = Number(written);

	return Number.isSafeInteger(revision) && revision >= 0 && String(revision) === written
		? revision
		: undefined;
};

/** The pin `text` is, as `formatPin` writes it, or `undefined`. */
const pinIn = (text: string): Pin | undefined => {
	const fields = PIN.exec(text)?.groups;
	const version = fields?.["version"];
	const commit = fields?.["commit"];
	const manifest = fields?.["manifest"];

	return version === undefined ||
		commit === undefined ||
		manifest === undefined ||
		!SEMVER.test(version)
		? undefined
		: { version, commit, manifest };
};

/**
 * A pin, as a pack prints it last, and as vendor/SOURCE records it:
 * `{ version: "…", commit: "…", manifest: "…" }`.
 */
export const formatPin = ({ version, commit, manifest }: Pin): string =>
	`{ version: ${JSON.stringify(version)}, commit: ${JSON.stringify(commit)}, manifest: ${JSON.stringify(manifest)} }`;

/**
 * The pin `formatPin` wrote, read from the last line of `printed`: a pin alone, or everything a pack
 * printed, as it prints its pin last, indented. Anything else is refused with a `PinRefusal`, a
 * version that isn't semver, a commit that isn't a full sha and a manifest that isn't a sha256 among
 * them.
 */
export const readPin = (printed: string): Pin => {
	const line = printed.trimEnd().split("\n").at(-1)?.trim() ?? "";
	const pin = pinIn(line);

	if (pin === undefined) {
		throw new PinRefusal(
			`the pin isn't { version: "<semver>", commit: "<sha>", manifest: "<sha256>" }, as a pack prints it: ${line}`,
		);
	}

	return pin;
};

/** A line vendored, as vendor/SOURCE records it. */
export interface VendoredLine {
	/** The repository the line was packed in, as `loopback-server` or `loopback-ui`. */
	readonly repo: string;
	/** The commit checked out where it was packed: the one its pin names. */
	readonly packed: string;
	/** The pin its pack printed. */
	readonly pin: Pin;
}

/**
 * Each line vendor/SOURCE records, in its order: `<repository> <commit packed> <pin>`, one to a line,
 * as `sourceLine` writes it. Blank lines hold nothing and are passed over. A line that is anything
 * else is refused with a `PinRefusal`, and so is a line whose commit packed isn't its pin's, and a
 * repository with more than one line.
 */
export const readSource = (text: string): ReadonlyArray<VendoredLine> => {
	const lines: Array<VendoredLine> = [];

	for (const line of text.split("\n").filter((each) => each.trim() !== "")) {
		const fields = LINE.exec(line)?.groups;
		const repo = fields?.["repo"];
		const packed = fields?.["packed"];
		const pin = pinIn(fields?.["pin"] ?? "");

		if (repo === undefined || packed === undefined || pin === undefined) {
			throw new PinRefusal(
				`vendor/SOURCE has a line that isn't "<repository> <commit> <pin>": ${line}`,
			);
		}

		if (packed !== pin.commit) {
			throw new PinRefusal(`vendor/SOURCE's line for ${repo} names two commits: ${line}`);
		}

		if (lines.some((each) => each.repo === repo)) {
			throw new PinRefusal(`vendor/SOURCE has more than one line for ${repo}`);
		}

		lines.push({ repo, packed, pin });
	}

	return lines;
};

/**
 * vendor/SOURCE's line for a line vendored: `<repository> <commit packed> <pin>`, without its newline.
 * A line `readSource` would refuse is refused with its `PinRefusal` instead of written, as one whose
 * commit packed isn't its pin's, or whose repository has a space in its name.
 */
export const sourceLine = ({ repo, packed, pin }: VendoredLine): string => {
	const line = `${repo} ${packed} ${formatPin(pin)}`;
	readSource(line);

	return line;
};

/**
 * The open revision of the contract an unreleased line's version names, as `unreleasedVersion`
 * stamps it at the end of the prerelease, before any build metadata: 4, for
 * `0.8.0-dev.0.r4.g51774bc`, `0.8.0-r4.g51774bc` and `0.8.0-dev.0.r4.g51774bc+x`. The revision is
 * read by the contract's one rule (`revisionOf`): `undefined` for one written any other way, as
 * `r04`, and for a release's version, a prerelease that carries no stamp, and a version that isn't
 * semver.
 */
export const unreleasedRevision = (version: string): number | undefined => {
	// A version with no prerelease carries no stamp.
	const prerelease = SEMVER.exec(version)?.groups?.["prerelease"] ?? "";

	return revisionOf(STAMP.exec(prerelease)?.groups?.["revision"]);
};

/**
 * Whether `version` is an unreleased line's, packed with `pnpm pack:unreleased` for vendoring while
 * its contract's revision is open, never published: whether it carries `unreleasedVersion`'s stamp.
 */
export const isUnreleased = (version: string): boolean => unreleasedRevision(version) !== undefined;
