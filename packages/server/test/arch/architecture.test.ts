import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { projectFiles } from "archunit";
import { SyntaxKind } from "typescript/ast";
import type { Identifier, Node, PropertyDeclaration } from "typescript/ast";
import {
	isAsExpression,
	isBinaryExpression,
	isCallExpression,
	isComputedPropertyName,
	isDeleteExpression,
	isElementAccessExpression,
	isExportSpecifier,
	isIdentifier,
	isImportSpecifier,
	isNonNullExpression,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertyDeclaration,
	isSatisfiesExpression,
	isShorthandPropertyAssignment,
	isStringLiteral,
	isTemplateExpression,
	isTypeAssertion,
	isTypeQueryNode,
} from "typescript/ast/is";
import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImportReader, within } from "../../../../tools/architecture/imports.ts";
import type { Import } from "../../../../tools/architecture/imports.ts";
import { SafeMessage } from "../../src/log/safe.ts";

/**
 * The core is the one build every deployment shares, so what it may import is held here. It knows
 * the contract and Effect, and nothing of any edge: no HTTP framework, MCP, gate, or code generated
 * from the contract. Inside it, the domain knows nothing else but the RPC's types, and the space (the
 * Durable Object and its operations) knows only the domain, the RPC's types, the line it writes and
 * how a store meets newer code (`src/restart.ts`), which Messages' stores share.
 * `src/rpc.ts` is what edges import, so it brings nothing with it. `src/log` is the line the core
 * writes, so it knows only Effect. Where the core may reach in the workspace is held at the root, in
 * scripts/architecture.test.ts.
 *
 * Imports are read through the reader every repository shares (tools/architecture), so a type that
 * names a module, a dynamic import and every module extension are read, and each path is judged by
 * where it leads, not how it is spelled: `./../inbox.ts` from the space is the core's inbox.
 */
const FOLDERS = ["src/core", "src/core/domain", "src/core/space"] as const;

/** What the core may import from outside itself. */
const PACKAGES =
	/^(effect(\/|$)|@effect\/sql-sqlite-do$|@loopbacktools\/contract(\/|$)|cloudflare:workers$)/;

/**
 * The only files in the server that reach the Workers runtime: the Durable Objects, and the
 * entrypoint. The edge, the RPC, the log line, the release check and the name rule reach none, so
 * each runs on any runtime (the edge's tests run on Node), and a deployment's edge reaches the
 * platform only through the ports it is handed. Each file here does reach it, so the list holds no
 * more than it must.
 */
const RUNTIME = new Set(["src/core/space/object.ts", "src/core/space/room.ts", "src/core/core.ts"]);

/** The RPC's module, which the core answers, and of which the domain and the space name types alone. */
const RPC = "src/rpc.ts";

// The package's own files, from where its tests run, read with TypeScript's own parser, which runs
// in a process of its own: the reader's for imports, and this one for the rest of the source.
const reader = new ImportReader(join(import.meta.dirname, "../.."));
let parser: API;

beforeAll(() => {
	parser = new API({ cwd: process.cwd() });
});

afterAll(() => {
	reader.close();
	parser.close();
});

/** How a file names a module, for a rule's finding: the module, or that only the running code names it. */
const named = ({ specifier }: Import) => specifier ?? "a module named at run time";

/**
 * `"src/core/domain/ask.ts:3 imports hono"` for every module a file in `folder` names that `allowed`
 * refuses.
 */
const offenders = async (folder: string, allowed: (each: Import, file: string) => boolean) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			if (!allowed(each, file)) {
				found.push(`${file}:${each.line} imports ${named(each)}`);
			}
		}
	}

	return found;
};

/** Whether a module is named by its package, and that package is one `allowed` lets in. */
const fromPackage = ({ specifier, target }: Import, allowed: (specifier: string) => boolean) =>
	target === undefined && specifier !== undefined && allowed(specifier);

/** Whether a module is a path that leads inside one of `parts`. */
const reaches = ({ target }: Import, ...parts: ReadonlyArray<string>) =>
	target !== undefined && parts.some((part) => within(target, part));

/** What the runtime loads with a file: each module it names other than by a type. */
const loaded = async (file: string) =>
	(await reader.importsOf(file)).flatMap((each) =>
		each.loading === "type" ? [] : [each.target ?? named(each)],
	);

/** Whether a module is the RPC, named for its types alone, which the runtime never loads. */
const rpcTypes = ({ target, loading }: Import) => target === RPC && loading === "type";

describe("the core's dependencies", () => {
	// A rule over a folder that does not exist passes by matching nothing: a renamed folder would
	// disarm every rule below without a word. So each must exist, and hold code.
	it.each(FOLDERS)("include %s, with code in it", async (folder) => {
		expect((await reader.modulesIn(folder)).length).toBeGreaterThan(0);
	});

	it("import only the contract, Effect, SQLite on Durable Objects and the Workers runtime", async () => {
		// Where a path may lead is the root's rule, which lets the core reach only itself, the RPC and
		// the line it writes.
		expect(
			await offenders(
				"src/core",
				(each) => each.target !== undefined || fromPackage(each, (name) => PACKAGES.test(name)),
			),
		).toEqual([]);
	});

	it("reach the Workers runtime, anywhere in the server, only from the Durable Objects and the entrypoint", async () => {
		expect(
			await offenders(
				"src",
				(each, file) => !(each.specifier?.startsWith("cloudflare:") ?? false) || RUNTIME.has(file),
			),
		).toEqual([]);
	});

	it.each([...RUNTIME])("let %s reach the Workers runtime, as it does", async (file) => {
		expect(
			(await reader.importsOf(file)).some((each) => each.specifier?.startsWith("cloudflare:")),
		).toBe(true);
	});

	it("let the domain import only Effect and the contract", async () => {
		expect(
			await offenders(
				"src/core/domain",
				(each) =>
					each.target !== undefined ||
					fromPackage(
						each,
						(name) => name === "effect" || name.startsWith("@loopbacktools/contract"),
					),
			),
		).toEqual([]);
	});

	it("keep the domain to itself, and the RPC's types", async () => {
		const violations = await projectFiles()
			.inFolder("src/core/domain/**")
			.shouldNot()
			.dependOnFiles()
			.inFolder("src/core/space/**")
			.check();

		expect(violations).toEqual([]);
		expect(
			await offenders(
				"src/core/domain",
				(each) => each.target === undefined || reaches(each, "src/core/domain") || rpcTypes(each),
			),
		).toEqual([]);
	});

	it("keep the space to itself, the domain, the RPC's types, the line it writes and how a store meets newer code", async () => {
		expect(
			await offenders(
				"src/core/space",
				(each) =>
					each.target === undefined ||
					reaches(each, "src/core/space", "src/core/domain", "src/log", "src/restart.ts") ||
					rpcTypes(each),
			),
		).toEqual([]);
	});

	it("give edges an RPC module that brings nothing of the core with it", async () => {
		// `rpc.ts` sits beside `core/`, not in it, and names nothing of it. All it loads is the mark
		// its errors declare their text with, which loads nothing.
		expect(await loaded(RPC)).toEqual(["src/log/safe.ts"]);
		expect(await loaded("src/log/safe.ts")).toEqual([]);
	});

	it("have no import cycles", async () => {
		expect(await projectFiles().inFolder("src/core/**").should().haveNoCycles().check()).toEqual(
			[],
		);
	});
});

describe("the log line's helper", () => {
	// The core writes its lines through it, so what it imports is the core's too.
	it("exists, with code in it", async () => {
		expect((await reader.modulesIn("src/log")).length).toBeGreaterThan(0);
	});

	it("imports only Effect", async () => {
		expect(
			await offenders(
				"src/log",
				(each) =>
					reaches(each, "src/log") || fromPackage(each, (name) => /^effect(\/|$)/.test(name)),
			),
		).toEqual([]);
	});
});

/** The file that makes the mark, and reads it, where it may be named as anywhere else it may not. */
const SAFE_FILE = "src/log/safe.ts";

/**
 * The key the mark is registered under, read from the mark itself, which nothing else may name: it
 * would make the mark again.
 */
const SAFE_KEY = (() => {
	const key = Symbol.keyFor(SafeMessage);

	if (key === undefined) {
		throw new Error(
			"SafeMessage is no registered symbol, so no rule here can tell it is made again.",
		);
	}

	return key;
})();

/**
 * The text an expression always is, where it is built of string literals alone: quoted, a template,
 * joined with `+`, parenthesised or asserted. `undefined` where the running code could make it
 * anything.
 */
const textOf = (node: Node): string | undefined => {
	if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
		return node.text;
	}

	if (
		isParenthesizedExpression(node) ||
		isAsExpression(node) ||
		isSatisfiesExpression(node) ||
		isNonNullExpression(node) ||
		isTypeAssertion(node)
	) {
		return textOf(node.expression);
	}

	if (isTemplateExpression(node)) {
		const spans = node.templateSpans.map((span) => {
			const value = textOf(span.expression);

			return value === undefined ? undefined : `${value}${span.literal.text}`;
		});

		return spans.includes(undefined) ? undefined : `${node.head.text}${spans.join("")}`;
	}

	if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) {
		const left = textOf(node.left);
		const right = textOf(node.right);

		return left === undefined || right === undefined ? undefined : `${left}${right}`;
	}

	return undefined;
};

/** Whether an expression is the global `Symbol`, as `Symbol`, `globalThis.Symbol` or `self["Symbol"]`. */
const isSymbol = (node: Node) =>
	(isIdentifier(node) && node.text === "Symbol") ||
	(isPropertyAccessExpression(node) && node.name.text === "Symbol") ||
	(isElementAccessExpression(node) && textOf(node.argumentExpression) === "Symbol");

/** Whether an expression is `Symbol.for`, which registers a symbol under a key, however it is spelled. */
const isSymbolFor = (node: Node) =>
	(isPropertyAccessExpression(node) && node.name.text === "for" && isSymbol(node.expression)) ||
	(isElementAccessExpression(node) &&
		textOf(node.argumentExpression) === "for" &&
		isSymbol(node.expression));

/**
 * What's wrong where a file names `Symbol.for`, or `undefined` where nothing is. The mark is matched
 * by the symbol itself: a key that is the mark's, however it is spelled or joined, makes the mark
 * again, and so would a key no rule can read, or `Symbol.for` handed to code that calls it later.
 */
const registryMisuseOf = (access: Node): string | undefined => {
	const { parent } = access;

	if (!isCallExpression(parent) || parent.expression !== access) {
		return "hands Symbol.for on";
	}

	const [key] = parent.arguments;
	const text = key === undefined ? undefined : textOf(key);

	if (text === undefined) {
		return "registers a symbol under a key only the running code knows";
	}

	return Symbol.for(text) === SafeMessage ? "makes the mark again" : undefined;
};

/** Whether a property is declared `static readonly`, with a string literal and nothing else as its value. */
const isFixedText = (declaration: PropertyDeclaration) => {
	const modifiers = declaration.modifiers ?? [];
	const has = (kind: SyntaxKind) => modifiers.some((modifier) => modifier.kind === kind);
	const value = declaration.initializer;

	return (
		has(SyntaxKind.StaticKeyword) &&
		has(SyntaxKind.ReadonlyKeyword) &&
		value !== undefined &&
		(isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value))
	);
};

/** Whether `access` is written to: assigned, compound-assigned, counted up or down, or deleted. */
const isWritten = (access: Node) => {
	const { parent } = access;

	return (
		(isBinaryExpression(parent) &&
			parent.left === access &&
			parent.operatorToken.kind >= SyntaxKind.FirstAssignment &&
			parent.operatorToken.kind <= SyntaxKind.LastAssignment) ||
		((isPrefixUnaryExpression(parent) || isPostfixUnaryExpression(parent)) &&
			(parent.operator === SyntaxKind.PlusPlusToken ||
				parent.operator === SyntaxKind.MinusMinusToken)) ||
		isDeleteExpression(parent)
	);
};

/**
 * What's wrong where a file names `SafeMessage`, or `undefined` where nothing is. It may be imported
 * or exported under its own name, name a type's property, or be read as a class's text
 * (`Class[SafeMessage]`). It may name a class's property only as `static readonly`, with a string
 * literal as its value, so the text is fixed where it's written and never computed. Anything else is
 * refused: an alias, which no rule could follow, a getter, a write to it, or handing the mark to
 * anything (`Object.defineProperty`, `Reflect.set`), all of which could set the text at run time.
 * Only the file that makes the mark may name it otherwise, to make it and read it.
 */
const misuseOf = (name: Identifier, file: string): string | undefined => {
	const { parent } = name;

	if (isImportSpecifier(parent) || isExportSpecifier(parent)) {
		return parent.propertyName === undefined ? undefined : "renames SafeMessage";
	}

	if (isComputedPropertyName(parent)) {
		const member = parent.parent;

		if (member.kind === SyntaxKind.PropertySignature) {
			return undefined;
		}

		if (isPropertyDeclaration(member) && isFixedText(member)) {
			return undefined;
		}

		return "declares SafeMessage other than as a static readonly string literal";
	}

	if (isElementAccessExpression(parent) && parent.argumentExpression === name) {
		return isWritten(parent) ? "writes SafeMessage" : undefined;
	}

	if (isTypeQueryNode(parent)) {
		return undefined;
	}

	return file === SAFE_FILE ? undefined : "hands SafeMessage on";
};

/** How one file uses the mark: its misuses, and the classes it declares as it should. */
interface MarkUses {
	readonly misuses: Array<string>;
	readonly declared: Array<string>;
}

/**
 * Every misuse of the mark in one file's source, as `"<file>:<line> <what>"`, and every class's text
 * it declares as it should, as `"<file>:<line> declares <Class>'s"`, read from the syntax tree
 * TypeScript's own parser builds (`api`).
 */
const safeMessagesIn = (api: API, file: string, source: string): MarkUses => {
	const leased = api.createSourceFile(file, source);

	try {
		const tree = leased.sourceFile;
		const found: Array<string> = [];
		const declared: Array<string> = [];
		const lineOf = (node: Node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
		const at = (node: Node, what: string) => found.push(`${file}:${lineOf(node)} ${what}`);

		const visit = (node: Node) => {
			if (isIdentifier(node) && node.text === "SafeMessage") {
				const misuse = misuseOf(node, file);

				if (misuse !== undefined) {
					at(node, misuse);
				}

				const member = node.parent.parent;

				if (
					misuse === undefined &&
					isComputedPropertyName(node.parent) &&
					isPropertyDeclaration(member)
				) {
					// SAFETY: a property declaration's parent is the class it is declared in, which has a
					// name unless it is an anonymous class expression.
					const owner = member.parent as Node & { readonly name?: Identifier };
					declared.push(`${file}:${lineOf(node)} declares ${owner.name?.text ?? "a class"}'s`);
				}
			}

			if (
				(isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) &&
				node.text.includes(SAFE_KEY) &&
				file !== SAFE_FILE
			) {
				at(node, "names the mark's key");
			}

			if (isSymbolFor(node) && file !== SAFE_FILE) {
				const misuse = registryMisuseOf(node);

				if (misuse !== undefined) {
					at(node, misuse);
				}
			}

			node.forEachChild(visit);
		};

		visit(tree);

		return { misuses: found, declared };
	} finally {
		leased.dispose();
	}
};

/** Every misuse of the mark in one file's source, as `safeMessagesIn` finds them. */
const safeMessageMisuses = (api: API, file: string, source: string): Array<string> =>
	safeMessagesIn(api, file, source).misuses;

describe("the safe messages", () => {
	it("are each declared as a static readonly string literal, and nothing else writes one", async () => {
		const found: Array<string> = [];
		const declared: Array<string> = [];

		for (const file of await reader.modulesIn("src")) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			const read = safeMessagesIn(parser, file, await readFile(file, "utf8"));
			found.push(...read.misuses);
			declared.push(...read.declared);
		}

		expect(found).toEqual([]);
		// A rule that finds no declaration passes by matching nothing: the server's own are there.
		expect(declared.map((each) => each.replace(/:\d+ /, " "))).toEqual(
			expect.arrayContaining([
				"src/core/core.ts declares CallDied's",
				"src/core/space/object.ts declares AlarmFailed's",
				"src/core/space/services.ts declares SpaceUnreachable's",
				"src/core/space/store.ts declares ThreadUnreadable's",
				"src/edge/run.ts declares Unhandled's",
				"src/rpc.ts declares StoreUnreachable's",
			]),
		);
	});

	it("refuse a text that's computed, a getter, a write, an alias, the mark handed on, and the mark made again", () => {
		const source = [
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
			'const again = Symbol.for("@loopbacktools/server/log/SafeMessage");',
			"const read: string = Fixed[SafeMessage];",
			'Object.defineProperty(Fixed, Symbol.for("@loopbacktools/server/" + "log/SafeMessage"), { value: why });',
			'const spelled = Symbol["for"](`@loopbacktools/server/log/${"Safe" + "Message"}`);',
			"const unread = globalThis.Symbol.for(key);",
			"const register = Symbol.for;",
			'const other = Symbol.for("@loopbacktools/server/log/Other");',
		].join("\n");

		expect(safeMessageMisuses(parser, "src/edge/fixture.ts", source)).toEqual([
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
	});
});

/** The one file under `src/core/space` that maps a store's SQL failures (`stored`). */
const STORAGE_FILE = "src/core/space/storage.ts";

/** Whether a call's argument names `SqlError`: as a tag, or as a key of the tags it catches. */
const namesSqlError = (argument: Node) =>
	(isStringLiteral(argument) && argument.text === "SqlError") ||
	(isObjectLiteralExpression(argument) &&
		argument.properties.some(
			(property) =>
				(isPropertyAssignment(property) || isShorthandPropertyAssignment(property)) &&
				(isIdentifier(property.name) || isStringLiteral(property.name)) &&
				property.name.text === "SqlError",
		));

/**
 * Every place in one file's source that dies of a failure as it came, `Effect.orDie`, or catches a
 * `SqlError` by its tag (`catchTag`, `catchTags`), as `"<file>:<line> <what>"`, read from the syntax
 * tree TypeScript's own parser builds (`api`), so a comment that names either is none.
 */
const storageMappingsIn = (api: API, file: string, source: string): Array<string> => {
	const leased = api.createSourceFile(file, source);

	try {
		const tree = leased.sourceFile;
		const found: Array<string> = [];
		const lineOf = (node: Node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;

		const visit = (node: Node) => {
			if (
				isPropertyAccessExpression(node) &&
				isIdentifier(node.expression) &&
				node.expression.text === "Effect" &&
				node.name.text === "orDie"
			) {
				found.push(`${file}:${lineOf(node)} dies as it came`);
			}

			if (
				isCallExpression(node) &&
				isPropertyAccessExpression(node.expression) &&
				(node.expression.name.text === "catchTag" || node.expression.name.text === "catchTags") &&
				node.arguments.some(namesSqlError)
			) {
				found.push(`${file}:${lineOf(node)} catches a SqlError by its tag`);
			}

			node.forEachChild(visit);
		};

		visit(tree);

		return found;
	} finally {
		leased.dispose();
	}
};

describe("the store's storage", () => {
	// A store's SQL dies of a `SqlError` only as `StorageFailed`, which keeps the platform's marks
	// where `platformRetryable` reads them: one `orDie`, or one `SqlError` caught by its tag, would
	// drop them again, and a reset that surfaced through SQL would page.
	it("maps a SqlError only in storage.ts, and nothing in the space dies as it came", async () => {
		const files = await reader.modulesIn("src/core/space");
		const found: Array<string> = [];

		for (const file of files.filter((each) => each !== STORAGE_FILE)) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			found.push(...storageMappingsIn(parser, file, await readFile(file, "utf8")));
		}

		expect(found).toEqual([]);
		// A rule over a file that does not exist passes by matching nothing: the mapping is there.
		expect(files).toContain(STORAGE_FILE);
	});

	it("refuses Effect.orDie, and a SqlError caught by its tag, but not a comment naming either", () => {
		const source = [
			'import { Effect, Layer } from "effect";',
			"const a = statement.pipe(Effect.orDie);",
			'const b = statement.pipe(Effect.catchTag("SqlError", Effect.die));',
			'const c = Effect.catchTag(statement, "SqlError", Effect.die);',
			"const d = statement.pipe(Effect.catchTags({ SqlError: Effect.die }));",
			'// Effect.orDie, and catchTag("SqlError"), named in a comment.',
			'const e = statement.pipe(Effect.catchTag("AskNotFound", Effect.die));',
			"const f = layer.pipe(Layer.orDie);",
		].join("\n");

		expect(storageMappingsIn(parser, "src/core/space/fixture.ts", source)).toEqual([
			"src/core/space/fixture.ts:2 dies as it came",
			"src/core/space/fixture.ts:3 catches a SqlError by its tag",
			"src/core/space/fixture.ts:4 catches a SqlError by its tag",
			"src/core/space/fixture.ts:5 catches a SqlError by its tag",
		]);
	});
});
