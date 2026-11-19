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

	it("supersedes protocol, core and sdk", () => {
		expect(line.superseded).toEqual([
			"@loopbacktools/protocol",
			"@loopbacktools/core",
			"@loopbacktools/sdk",
		]);
	});

	it("ships the code generated from the contract, and the release check", () => {
		expect(line.mustShip).toEqual({
			"@loopbacktools/contract": ["dist/src/generated/", "openapi/"],
			"@loopbacktools/server": ["dist/src/edge/generated/", "dist/src/release/"],
			"@loopbacktools/client": ["dist/src/"],
		});
	});
});
