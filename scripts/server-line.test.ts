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
			const manifest: { readonly private?: unknown } = JSON.parse(
				readFileSync(join(root, folder, "package.json"), "utf8"),
			);

			expect(manifest, folder).not.toHaveProperty("private");
		}
	});

	it("holds @loopbacktools/messages out of the release, private until the release that mounts it", () => {
		const root = join(import.meta.dirname, "..");

		const manifest: { readonly private?: unknown } = JSON.parse(
			readFileSync(join(root, "packages/messages/package.json"), "utf8"),
		);

		expect(Object.keys(line.folders)).not.toContain("@loopbacktools/messages");
		expect(manifest).toHaveProperty("private", true);
	});

	it("supersedes protocol, core and sdk", () => {
		expect(line.superseded).toEqual([
			"@loopbacktools/protocol",
			"@loopbacktools/core",
			"@loopbacktools/sdk",
		]);
	});

	it("ships the code generated from the contract and the server's version, and each entry point the server exports", () => {
		expect(line.mustShip).toEqual({
			"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
			"@loopbacktools/server": [
				"dist/src/edge/generated/",
				"dist/src/log/generated/",
				"dist/src/core/index.d.ts",
				"dist/src/core/index.js",
				"dist/src/edge/index.d.ts",
				"dist/src/edge/index.js",
				"dist/src/log/index.d.ts",
				"dist/src/log/index.js",
				"dist/src/names.d.ts",
				"dist/src/names.js",
				"dist/src/release/index.d.ts",
				"dist/src/release/index.js",
				"dist/src/rpc.d.ts",
				"dist/src/rpc.js",
			],
			"@loopbacktools/client": ["dist/src/"],
		});
	});

	it("ships every file the server's published exports name, and no other entry point", () => {
		const root = join(import.meta.dirname, "..");

		const manifest: {
			readonly publishConfig: { readonly exports: Record<string, Record<string, string>> };
		} = JSON.parse(readFileSync(join(root, "packages/server/package.json"), "utf8"));

		const named = Object.values(manifest.publishConfig.exports).flatMap((conditions) =>
			Object.values(conditions).map((target) => target.replace(/^\.\//, "")),
		);

		const entries = (line.mustShip["@loopbacktools/server"] ?? []).filter(
			(path) => !path.endsWith("/"),
		);

		expect(entries.toSorted()).toEqual(named.toSorted());
	});
});
