import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPEN_REVISION } from "../packages/contract/scripts/open-revision.ts";
import { REVISION as MESSAGES_REVISION } from "../packages/messages/src/contract/schema.ts";
import { OPEN_REVISION as MESSAGES_OPEN_REVISION } from "../packages/messages/scripts/open-revision.ts";
import { serverLine } from "./server-line.ts";

describe("the server line, as pnpm pack:release packs it", () => {
	const line = serverLine("/workspace");

	it("releases the contract, the server, Messages and the client, in the order they depend on each other", () => {
		expect(Object.entries(line.folders)).toEqual([
			["@loopbacktools/contract", "packages/contract"],
			["@loopbacktools/server", "packages/server"],
			["@loopbacktools/messages", "packages/messages"],
			["@loopbacktools/client", "packages/client"],
		]);
	});

	it("is carried by the server, into release/", () => {
		expect(line.carrier).toBe("@loopbacktools/server");
		expect(line.root).toBe("/workspace");
		expect(line.out).toBe("/workspace/release");
	});

	it("names the revision being built of each contract it ships, Loopback's and Messages', which packing refuses while any is open", () => {
		expect(line.openRevisions).toEqual({
			"@loopbacktools/contract": OPEN_REVISION,
			"@loopbacktools/messages": MESSAGES_OPEN_REVISION,
		});
	});

	it("ships Messages' contract with its revision frozen: Messages is released at its first revision, so none of it is open", () => {
		expect(MESSAGES_OPEN_REVISION).toBeUndefined();
		expect(
			existsSync(
				join(
					import.meta.dirname,
					"..",
					"packages/messages/revisions",
					`r${MESSAGES_REVISION}.json`,
				),
			),
		).toBe(true);
	});

	it("packs packages that are not private and publish in public, so a release's tarballs can be published", () => {
		// Only an unreleased pack marks them private, in the manifests it writes for packing.
		const root = join(import.meta.dirname, "..");

		for (const folder of Object.values(line.folders)) {
			const manifest: { readonly private?: unknown } = JSON.parse(
				readFileSync(join(root, folder, "package.json"), "utf8"),
			);

			expect(manifest, folder).not.toHaveProperty("private");
			// A scoped package is published restricted unless its manifest says otherwise.
			expect(manifest, folder).toHaveProperty(["publishConfig", "access"], "public");
		}
	});

	it("supersedes protocol, core and sdk", () => {
		expect(line.superseded).toEqual([
			"@loopbacktools/protocol",
			"@loopbacktools/core",
			"@loopbacktools/sdk",
		]);
	});

	it("ships the code generated from each contract and each package's version, and each entry point the server and Messages export", () => {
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
				"dist/src/restart.d.ts",
				"dist/src/restart.js",
				"dist/src/rpc.d.ts",
				"dist/src/rpc.js",
			],
			"@loopbacktools/messages": [
				"dist/openapi/",
				"dist/src/contract/generated/",
				"dist/src/edge/generated/",
				"dist/src/log/generated/",
				"dist/src/client/index.d.ts",
				"dist/src/client/index.js",
				"dist/src/contract/generated/document.gen.d.ts",
				"dist/src/contract/generated/document.gen.js",
				"dist/src/contract/index.d.ts",
				"dist/src/contract/index.js",
				"dist/src/contract/schema.d.ts",
				"dist/src/contract/schema.js",
				"dist/src/core/index.d.ts",
				"dist/src/core/index.js",
				"dist/src/edge/index.d.ts",
				"dist/src/edge/index.js",
			],
			"@loopbacktools/client": ["dist/src/"],
		});
	});

	it.each([
		["@loopbacktools/server", "packages/server"],
		["@loopbacktools/messages", "packages/messages"],
	])("ships every file %s's published exports name, and no other entry point", (name, folder) => {
		const root = join(import.meta.dirname, "..");

		const manifest: {
			readonly publishConfig: { readonly exports: Record<string, Record<string, string>> };
		} = JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8"));

		const named = Object.values(manifest.publishConfig.exports).flatMap((conditions) =>
			Object.values(conditions).map((target) => target.replace(/^\.\//, "")),
		);

		const entries = (line.mustShip[name] ?? []).filter((path) => !path.endsWith("/"));

		expect(named.length).toBeGreaterThan(0);
		expect(entries.toSorted()).toEqual(named.toSorted());
	});
});
