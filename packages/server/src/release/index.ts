/**
 * The release of the shared packages, and the check that an install is it. Every deployment runs
 * the same build of `@loopbacktools/contract`, `@loopbacktools/server` and `@loopbacktools/client`, at
 * one version: the server carries the manifest of its release, and a deployment's own test holds its
 * install to it with `checkRelease(root, readRelease())`. Only Node reads it; nothing here runs in
 * a Worker.
 */
export {
	checkRelease,
	readRelease,
	type Release,
	type ReleasedPackage,
	SUPERSEDED,
} from "./check.ts";
