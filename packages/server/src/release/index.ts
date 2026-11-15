/**
 * The release of the shared packages, and the check that an install is it. Every deployment runs
 * the same build of `@loopbacktools/contract`, `@loopbacktools/server` and `@loopbacktools/client`, at
 * one version: the server carries the manifest of its release, and a deployment's own test holds its
 * install to it, and it to the release the deployment pins, with
 * `checkRelease(root, readRelease(), { version, commit, manifest })`. Only Node reads it; nothing here
 * runs in a Worker.
 */
export {
	checkRelease,
	type Pin,
	readRelease,
	type Release,
	type ReleasedPackage,
	SUPERSEDED,
} from "./check.ts";
