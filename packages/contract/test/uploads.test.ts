import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

const pathsOf = (path: string) =>
	Object.keys((JSON.parse(readFileSync(join(root, path), "utf8")) as { paths: object }).paths);

describe("the upload route", () => {
	it("revision 3 puts the workspace in front of the space", () => {
		expect(pathsOf("openapi/openapi.3.json")).toContain("/uploads/{workspace}/{spaceId}/{token}");
		expect(pathsOf("openapi/openapi.3.json")).not.toContain("/uploads/{spaceId}/{token}");
	});

	it("revision 2 still has the two-part form", () => {
		expect(pathsOf("openapi/openapi.2.json")).toContain("/uploads/{spaceId}/{token}");
	});
});
