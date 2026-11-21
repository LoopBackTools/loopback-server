/**
 * Release lines, and the check that an install is them. A line is packages released together, at
 * one version, from one commit: this repository's server line is `@loopbacktools/contract`,
 * `@loopbacktools/server` and `@loopbacktools/client`, and other lines build on it. `packRelease`
 * packs a line with its manifest in one package's tarball, the carrier's, and a deployment's own test
 * holds its install to every line it runs, and each to the release it pins, with
 * `checkReleases(root, [{ release: readRelease(), pin }, { release: releaseOf(root, carrier), pin }])`.
 * Only Node reads it; nothing here runs in a Worker.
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

export { type PackOptions, PackRefusal, packRelease } from "./pack.ts";
