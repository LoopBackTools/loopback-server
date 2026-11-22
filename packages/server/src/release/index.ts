/**
 * Release lines, and the check that an install is them. A line is packages released together, at
 * one version, from one commit: this repository's server line is `@loopbacktools/contract`,
 * `@loopbacktools/server` and `@loopbacktools/client`, and other lines build on it. `packRelease`
 * packs a line with its manifest in one package's tarball, the carrier's, and a deployment's own test
 * holds its install to every line it runs, and each to the release it pins, with
 * `checkReleases(root, [{ release: readRelease(), pin }, { release: releaseOf(root, carrier), pin }])`.
 * A pack prints its pin last, as `formatPin` writes it and `readPin` reads it back; a deployment that
 * vendors a line records it in `vendor/SOURCE`, a `sourceLine` per repository, which `readSource`
 * reads; and an unreleased line's version carries a stamp, which `isUnreleased` tells. A release
 * script runs through `runReleaseScript`, which tells a refusal without a stack. Only Node reads it;
 * nothing here runs in a Worker.
 */
export {
	checkReleases,
	type Line,
	type Pin,
	readRelease,
	type Release,
	type ReleasedPackage,
	releaseOf,
} from "./check.ts";

export { type PackOptions, PackRefusal, packRelease, runReleaseScript } from "./pack.ts";

export {
	formatPin,
	isUnreleased,
	PinRefusal,
	readPin,
	readSource,
	sourceLine,
	unreleasedRevision,
	type VendoredLine,
} from "./pin.ts";
