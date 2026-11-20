import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPEN_REVISION } from "../packages/contract/scripts/open-revision.ts";
import { serverLine } from "./server-line.ts";

describe("the server line, as pnpm pack:release packs it", () => {
	const line = serverLine("/workspace");

	it("releases the contract, the server and the client, in the order they depend on each other", () => {
		expect(Object.entries(line.folders)).toEqual([
			["@loopbacktools/contract", "packages/contract"],
			["@loopbacktools/server", "packages/server"],
			["@loopbacktools/client", "packages/client"],
		]);
	});

	it("is carried by the server, into release/", () => {
		expect(line.carrier).toBe("@loopbacktools/server");
		expect(line.root).toBe("/workspace");
		expect(line.out).toBe("/workspace/release");
	});

	it("names the contract's revision being built, which packing refuses while it is open", () => {
		expect(line).toHaveProperty("openRevision", OPEN_REVISION);
	});

	it("packs packages that are not private, so a release's tarballs can be published", () => {
		// Only an unreleased pack marks them private, in the manifests it writes for packing.
		const root = join(import.meta.dirname, "..");
		for (const folder of Object.values(line.folders)) {
			const manifest = JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8")) as {
				readonly private?: unknown;
			};
			expect(manifest, folder).not.toHaveProperty("private");
		}
	});

	it("supersedes protocol, core and sdk", () => {
		expect(line.superseded).toEqual([
			"@loopbacktools/protocol",
			"@loopbacktools/core",
			"@loopbacktools/sdk",
		]);
	});

	it("ships the code generated from the contract, the release check and the log line's helper", () => {
		expect(line.mustShip).toEqual({
			"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
			"@loopbacktools/server": ["dist/src/edge/generated/", "dist/src/release/", "dist/src/log/"],
			"@loopbacktools/client": ["dist/src/"],
		});
	});
});
