import { readdir, readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join, relative } from "node:path";
import { projectFiles } from "archunit";
import { init, parse } from "es-module-lexer";
import { SyntaxKind } from "typescript/ast";
import type { Identifier, Node, PropertyDeclaration } from "typescript/ast";
import {
	isBinaryExpression,
	isCallExpression,
	isComputedPropertyName,
	isDeleteExpression,
	isElementAccessExpression,
	isExportSpecifier,
	isIdentifier,
	isImportSpecifier,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertyDeclaration,
	isShorthandPropertyAssignment,
	isStringLiteral,
	isTypeQueryNode,
} from "typescript/ast/is";
import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The core is the one build every deployment shares, so what it may import is held here. It knows
 * the contract and Effect, and nothing of any edge: no HTTP framework, MCP, gate, or code generated
 * from the contract. Inside it, the domain knows nothing else, and the space (the Durable Object and
 * its operations) knows only the domain, and the line it writes. `src/rpc.ts` is what edges import, so
 * it brings nothing with it. `src/log` is the line the core writes, so it knows only Effect.
 */
const FOLDERS = ["src/core", "src/core/domain", "src/core/space"] as const;

/** What the core may import from outside itself. */
const PACKAGES =
	/^(effect(\/|$)|@effect\/sql-sqlite-do$|@loopbacktools\/contract(\/|$)|cloudflare:workers$)/;

/** The only files that reach the Workers runtime: the Durable Objects, and the entrypoint. */
const RUNTIME = new Set([
	"src/core/space/object.ts",
	"src/core/space/person.ts",
	"src/core/core.ts",
]);

/** Every TypeScript file under a folder, as a path relative to the package. */
const filesIn = async (folder: string): Promise<Array<string>> =>
	(await readdir(folder, { recursive: true }))
		.filter((name) => name.endsWith(".ts"))
		.map((name) => join(folder, name));

const specifiers = (javascript: string) =>
	parse(javascript)[0].flatMap((entry) =>
		entry.specifier === null || entry.specifier === undefined ? [] : [entry.specifier],
	);

/**
 * The modules a file names, read by a JavaScript lexer from the file with TypeScript's own syntax
 * erased, which the lexer can read reliably: `every` with type-only imports kept as imports, and
 * `runtime` as the runtime loads it, with them gone.
 */
const importsOf = async (file: string) => {
	await init();
	const source = await readFile(file, "utf8");

	const typesAsValues = source
		.replaceAll(/\bimport\s+type\s+(?=[{*]|[\w$]+\s+from\b)/g, "import ")
		.replaceAll(/\bexport\s+type\s+(?=[{*])/g, "export ");

	return {
		every: specifiers(stripTypeScriptTypes(typesAsValues, { mode: "strip" })),
		runtime: specifiers(stripTypeScriptTypes(source, { mode: "strip" })),
	};
};

/** `"src/core/domain/ask.ts imports hono"` for every module a file in `folder` names that `allowed` refuses. */
const offenders = async (
	folder: string,
	allowed: (specifier: string, file: string) => boolean,
	which: "every" | "runtime" = "every",
) => {
	const found: Array<string> = [];

	for (const file of await filesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const specifier of (await importsOf(file))[which]) {
			if (!allowed(specifier, file)) {
				found.push(`${relative(".", file)} imports ${specifier}`);
			}
		}
	}

	return found;
};

const isRelative = (specifier: string) => specifier.startsWith(".");

describe("the core's dependencies", () => {
	// A rule over a folder that does not exist passes by matching nothing: a renamed folder would
	// disarm every rule below without a word. So each must exist, and hold code.
	it.each(FOLDERS)("include %s, with code in it", async (folder) => {
		expect((await filesIn(folder)).length).toBeGreaterThan(0);
	});

	it("import only the contract, Effect, SQLite on Durable Objects and the Workers runtime", async () => {
		expect(
			await offenders("src/core", (specifier) => isRelative(specifier) || PACKAGES.test(specifier)),
		).toEqual([]);
	});

	it("reach the Workers runtime only from the Durable Object and the entrypoint", async () => {
		expect(
			await offenders(
				"src/core",
				(specifier, file) => !specifier.startsWith("cloudflare:") || RUNTIME.has(file),
			),
		).toEqual([]);
	});

	it("let the domain import only Effect and the contract", async () => {
		expect(
			await offenders(
				"src/core/domain",
				(specifier) =>
					isRelative(specifier) ||
					specifier === "effect" ||
					specifier.startsWith("@loopbacktools/contract"),
			),
		).toEqual([]);
	});

	it("keep the domain to itself", async () => {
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
				(specifier) => !isRelative(specifier) || specifier.startsWith("./"),
			),
		).toEqual([]);
	});

	it("keep the space to itself, the domain and the line it writes", async () => {
		expect(
			await offenders(
				"src/core/space",
				(specifier) =>
					!isRelative(specifier) ||
					specifier.startsWith("./") ||
					specifier.startsWith("../domain/") ||
					specifier.startsWith("../../log/"),
			),
		).toEqual([]);
	});

	it("give edges an RPC module that brings nothing of the core with it", async () => {
		// `rpc.ts` sits beside `core/`, not in it: what it imports of the core is types, erased at
		// runtime. It imports only the mark its errors declare their text with, which imports nothing.
		expect((await importsOf("src/rpc.ts")).runtime).toEqual(["./log/safe.ts"]);
		expect((await importsOf("src/log/safe.ts")).runtime).toEqual([]);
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
		expect((await filesIn("src/log")).length).toBeGreaterThan(0);
	});

	it("imports only Effect", async () => {
		expect(
			await offenders(
				"src/log",
				(specifier) =>
					(isRelative(specifier) && specifier.startsWith("./")) || /^effect(\/|$)/.test(specifier),
			),
		).toEqual([]);
	});
});

/** The file that makes the mark, and reads it, where it may be named as anywhere else it may not. */
const SAFE_FILE = "src/log/safe.ts";

/** The key the mark is registered under, which nothing else may name: it would make the mark again. */
const SAFE_KEY = "@loopbacktools/server/log/SafeMessage";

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
	// TypeScript's parser, which runs in a process of its own.
	let api: API;
	beforeAll(() => {
		api = new API({ cwd: process.cwd() });
	});
	afterAll(() => {
		api.close();
	});

	it("are each declared as a static readonly string literal, and nothing else writes one", async () => {
		const found: Array<string> = [];
		const declared: Array<string> = [];

		for (const file of await filesIn("src")) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			const read = safeMessagesIn(api, file, await readFile(file, "utf8"));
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

	it("refuse a text that's computed, a getter, a write, an alias, and the mark handed on", () => {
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
		].join("\n");

		expect(safeMessageMisuses(api, "src/edge/fixture.ts", source)).toEqual([
			"src/edge/fixture.ts:1 renames SafeMessage",
			"src/edge/fixture.ts:3 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:4 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:5 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:6 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:7 declares SafeMessage other than as a static readonly string literal",
			"src/edge/fixture.ts:8 writes SafeMessage",
			"src/edge/fixture.ts:9 writes SafeMessage",
			"src/edge/fixture.ts:10 hands SafeMessage on",
			"src/edge/fixture.ts:11 names the mark's key",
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
	// TypeScript's parser, which runs in a process of its own.
	let api: API;
	beforeAll(() => {
		api = new API({ cwd: process.cwd() });
	});
	afterAll(() => {
		api.close();
	});

	// A store's SQL dies of a `SqlError` only as `StorageFailed`, which keeps the platform's marks
	// where `platformRetryable` reads them: one `orDie`, or one `SqlError` caught by its tag, would
	// drop them again, and a reset that surfaced through SQL would page.
	it("maps a SqlError only in storage.ts, and nothing in the space dies as it came", async () => {
		const files = await filesIn("src/core/space");
		const found: Array<string> = [];

		for (const file of files.filter((each) => each !== STORAGE_FILE)) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			found.push(...storageMappingsIn(api, file, await readFile(file, "utf8")));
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

		expect(storageMappingsIn(api, "src/core/space/fixture.ts", source)).toEqual([
			"src/core/space/fixture.ts:2 dies as it came",
			"src/core/space/fixture.ts:3 catches a SqlError by its tag",
			"src/core/space/fixture.ts:4 catches a SqlError by its tag",
			"src/core/space/fixture.ts:5 catches a SqlError by its tag",
		]);
	});
});
