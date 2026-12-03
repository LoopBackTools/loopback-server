import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { CODES } from "../src/problems.ts";
import { ProblemCode } from "../src/schema.ts";

/**
 * A problem code explains itself where a client reads it: each code's own description reaches the
 * OpenAPI document the edge serves and the schema clients decode with, not only the operations that
 * answer it.
 */

const root = join(import.meta.dirname, "..");

/** The latest revision, whose document the edge serves: the open one, or the last frozen. */
const LATEST = Math.max(
	...readdirSync(join(root, "openapi")).flatMap((file) => {
		const revision = /^openapi\.(\d+)\.json$/.exec(file)?.[1];

		return revision === undefined ? [] : [Number(revision)];
	}),
);

/** What the published document says of each problem code: its value, and its description if any. */
interface CodeSchema {
	readonly const?: string;
	readonly description?: string;
}

const document: {
	readonly components: {
		readonly schemas: { readonly ProblemCode: { readonly oneOf?: ReadonlyArray<CodeSchema> } };
	};
} = JSON.parse(readFileSync(join(root, `openapi/openapi.${LATEST}.json`), "utf8"));

/** The code `auth.reauthenticate` says: the person must sign in again. */
const SIGN_IN_AGAIN = "The person must sign in again";

describe("the problem codes", () => {
	it("each reach the published document, as many as the contract declares", () => {
		const published = document.components.schemas.ProblemCode.oneOf ?? [];

		expect(published.map((code) => code.const)).toEqual([...CODES]);
	});

	it("carry what auth.reauthenticate means into the document and the schema clients decode with", () => {
		const published = document.components.schemas.ProblemCode.oneOf ?? [];

		expect(published.find((code) => code.const === "auth.reauthenticate")?.description).toContain(
			SIGN_IN_AGAIN,
		);

		const { ast } = ProblemCode;

		const decoded = SchemaAST.isUnion(ast)
			? ast.types.find(
					(member) => SchemaAST.isLiteral(member) && member.literal === "auth.reauthenticate",
				)
			: undefined;

		expect(decoded === undefined ? undefined : SchemaAST.resolveDescription(decoded)).toContain(
			SIGN_IN_AGAIN,
		);
	});
});
