import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { safeMessagesIn } from "./safe-messages.ts";

let parser: API;

beforeAll(() => {
	parser = new API({ cwd: import.meta.dirname });
});

afterAll(() => {
	parser.close();
});

/** A mark of the fixture's own, registered as the server's is, under a key the fixture names. */
const MARK = Symbol.for("@fixture/log/SafeMessage");

/** The file of the fixture's package that makes its mark. */
const MAKER = "src/log/safe.ts";

/** A source that declares one text as it should, then misuses the mark every way the rule refuses. */
const MISUSES = [
	'import { SafeMessage, SafeMessage as Mark } from "../log/index.ts";',
	'class Fixed extends Error { static readonly [SafeMessage] = "The store is gone."; }',
	"class Templated extends Error { static readonly [SafeMessage] = `Refused: ${why}`; }",
	'class Joined extends Error { static readonly [SafeMessage] = "Refused: " + why; }',
	"class Got extends Error { static get [SafeMessage]() { return why; } }",
	'class Loose extends Error { static [SafeMessage] = "Not readonly."; }',
	'class Own extends Error { readonly [SafeMessage] = "Not static."; }',
	"class Blocked extends Error { static { this[SafeMessage] = why; } }",
	"(Fixed as { [SafeMessage]: string })[SafeMessage] = why;",
	"Object.defineProperty(Fixed, SafeMessage, { value: why });",
	'const again = Symbol.for("@fixture/log/SafeMessage");',
	"const read: string = Fixed[SafeMessage];",
	'Object.defineProperty(Fixed, Symbol.for("@fixture/" + "log/SafeMessage"), { value: why });',
	'const spelled = Symbol["for"](`@fixture/log/${"Safe" + "Message"}`);',
	"const unread = globalThis.Symbol.for(key);",
	"const register = Symbol.for;",
	'const other = Symbol.for("@fixture/log/Other");',
].join("\n");

describe("the safe messages' rule", () => {
	it("refuses a text that's computed, a getter, a write, an alias, the mark handed on, and the mark made again", () => {
		const { misuses, declared } = safeMessagesIn(
			parser,
			{ mark: MARK, maker: MAKER },
			"src/edge/fixture.ts",
			MISUSES,
		);

		expect(misuses).toEqual([
			"src/edge/fixture.ts:1 renames SafeMessage",
			"src/edge/fixture.ts:3 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:4 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:5 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:6 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:7 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:8 writes SafeMessage",
			"src/edge/fixture.ts:9 writes SafeMessage",
			"src/edge/fixture.ts:10 hands SafeMessage on",
			"src/edge/fixture.ts:11 makes the mark again",
			"src/edge/fixture.ts:11 names the mark's key",
			"src/edge/fixture.ts:13 makes the mark again",
			"src/edge/fixture.ts:14 makes the mark again",
			"src/edge/fixture.ts:15 registers a symbol under a key only the running code knows",
			"src/edge/fixture.ts:16 hands Symbol.for on",
		]);
		// And it finds the one declared as it should be, so a rule over a package's source can see one.
		expect(declared).toEqual(["src/edge/fixture.ts:2 declares Fixed's"]);
	});

	it("lets the file that makes the mark make it, name its key and hand it on, and no other", () => {
		const making = [
			'export const SafeMessage = Symbol.for("@fixture/log/SafeMessage");',
			"export const textOf = (error: object) => Reflect.get(error.constructor, SafeMessage);",
		].join("\n");

		expect(safeMessagesIn(parser, { mark: MARK, maker: MAKER }, MAKER, making).misuses).toEqual([]);

		// A package with no file that makes the mark, as Messages, which imports the server's, lets none.
		expect(safeMessagesIn(parser, { mark: MARK }, MAKER, making).misuses).toEqual([
			"src/log/safe.ts:1 hands SafeMessage on",
			"src/log/safe.ts:1 makes the mark again",
			"src/log/safe.ts:1 names the mark's key",
			"src/log/safe.ts:2 hands SafeMessage on",
		]);
	});
});
