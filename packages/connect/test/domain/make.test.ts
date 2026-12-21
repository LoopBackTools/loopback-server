import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { vectorsText } from "../../vectors/make.ts";

const committed = readFileSync(join(import.meta.dirname, "../../vectors/connect-v1.json"), "utf8");

describe("vectors/connect-v1.json", () => {
	it("is exactly what vectors/make.ts writes from it, so a value edited by hand fails here", () => {
		expect(vectorsText(committed)).toBe(committed);
	});
});
