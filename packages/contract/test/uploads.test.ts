import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

const pathsOf = (path: string) => {
	const document: { paths: object } = JSON.parse(readFileSync(join(root, path), "utf8"));

	return Object.keys(document.paths);
};

describe("the upload route", () => {
	it("puts the workspace in front of the space", () => {
		expect(pathsOf("openapi/openapi.4.json")).toContain("/uploads/{workspace}/{spaceId}/{token}");
		expect(pathsOf("openapi/openapi.4.json")).not.toContain("/uploads/{spaceId}/{token}");
	});
});
