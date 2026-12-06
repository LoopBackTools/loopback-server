import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { SafeMessage } from "@loopbacktools/server/log";
import { SyntaxKind } from "typescript/ast";
import type {
	ClassDeclaration,
	EnumDeclaration,
	FunctionDeclaration,
	GetAccessorDeclaration,
	Identifier,
	InterfaceDeclaration,
	MethodDeclaration,
	Node,
	PropertyDeclaration,
	SetAccessorDeclaration,
	TypeAliasDeclaration,
	VariableDeclaration,
	VariableStatement,
} from "typescript/ast";
import {
	isAsExpression,
	isBinaryExpression,
	isCallExpression,
	isClassDeclaration,
	isComputedPropertyName,
	isDeleteExpression,
	isElementAccessExpression,
	isEnumDeclaration,
	isExportDeclaration,
	isExportSpecifier,
	isFunctionDeclaration,
	isGetAccessorDeclaration,
	isIdentifier,
	isImportDeclaration,
	isImportSpecifier,
	isInterfaceDeclaration,
	isMethodDeclaration,
	isNamedExports,
	isNamedImports,
	isNonNullExpression,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPrivateIdentifier,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertyDeclaration,
	isSatisfiesExpression,
	isSetAccessorDeclaration,
	isShorthandPropertyAssignment,
	isStringLiteral,
	isTemplateExpression,
	isTypeAliasDeclaration,
	isTypeAssertion,
	isTypeQueryNode,
	isVariableDeclaration,
	isVariableStatement,
} from "typescript/ast/is";
import { API } from "typescript/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ImportReader, within } from "../../../../tools/architecture/imports.ts";
import type { Import } from "../../../../tools/architecture/imports.ts";

/**
 * Messages' own layers, held here as the server holds its core's. Every module in `src` is in one of
 * the package's parts, so a file added outside them is refused until a part names it.
 *
 * - The contract is the types and schemas the TypeSpec definition generates, the OpenAPI document,
 *   and how a refusal is written. It imports nothing of the package outside its own folder but that
 *   document's JSON in `openapi/`, which its document module imports as a value, and no package but
 *   Effect and Loopback's contract, for its rule for writing and reading a revision alone: the domain
 *   imports the contract, never the reverse.
 * - The domain is the rules (claims, delivery, the text an agent is shown), so it knows Effect and
 *   the contract and nothing else.
 * - The core, the stores and the entrypoint in front of them, knows the domain, the contract, the
 *   RPC it answers, the line it writes, how a store meets newer code (the server's, as its stores
 *   meet it), Effect and SQLite on Durable Objects. Only the core reaches the Workers runtime.
 * - The edge mount knows the contract, the domain's refusals and the text it shows an agent, the RPC,
 *   the line, Effect, the server's edge, Hono and MCP, and never the core's code: it reaches the core
 *   through the RPC, as an edge Worker reaches a core Worker. The routes and tools
 *   generated into its `generated/` folder are held to the same rule.
 * - The client knows the contract and Effect.
 *
 * What each part may import from the rest of the workspace, and which load in any runtime, is held
 * at the root, in scripts/architecture.test.ts.
 *
 * Imports are read through the reader every repository shares (tools/architecture), so a type that
 * names a module, a dynamic import and every module extension are read, and a path is judged by where
 * it leads, not how it is spelled.
 */

/** The package's folder, which every path here is relative to. */
const PACKAGE = join(import.meta.dirname, "../..");

// The package's own files, read with TypeScript's own parser, which runs in a process of its own:
// the reader's for imports, and this one for the rest of the source.
const reader = new ImportReader(PACKAGE);
let parser: API;

beforeAll(() => {
	parser = new API({ cwd: PACKAGE });
});

afterAll(() => {
	reader.close();
	parser.close();
});

/** What a layer may import, besides its own folder. */
interface Layer {
	/** What that is, in words, for the rule's name. */
	readonly what: string;
	/** The package's parts, a folder or a file, its modules may reach. */
	readonly reaches: ReadonlyArray<string>;
	/** The packages it may import, by name or by a subpath of one. */
	readonly packages: ReadonlyArray<string>;
}

/** Layers, by the folder or the file each one's source is in. */
interface Layers {
	readonly [folder: string]: Layer;
}

/**
 * Each layer. Every path a module of it names leads inside its folder, or to one of its `reaches`.
 * The RPC and the line, which the core and the edge share, reach neither: the RPC is a file, and the
 * line a folder, with the version generated into it, as the server's is.
 */
const LAYERS: Layers = {
	"src/contract": {
		what: "Effect, Loopback's contract's revision rule, and nothing of the package outside it but its OpenAPI documents",
		reaches: ["openapi"],
		packages: ["effect", "@loopbacktools/contract"],
	},
	"src/domain": {
		what: "Effect and the contract",
		reaches: ["src/contract"],
		packages: ["effect"],
	},
	"src/core": {
		what: "the domain, the contract, the RPC, the line, how a store meets newer code, Effect, SQLite on Durable Objects and the Workers runtime",
		reaches: ["src/domain", "src/contract", "src/rpc.ts", "src/log"],
		packages: [
			"effect",
			"@effect/sql-sqlite-do",
			"cloudflare:workers",
			"@loopbacktools/server/log",
			"@loopbacktools/server/restart",
		],
	},
	// The routes and tools generated into the edge's own `generated/` are written with zod, Hono's
	// validator and secure-json-parse, as the server's are.
	"src/edge": {
		what: "the contract, the domain's text and refusals, the RPC, the line, Effect, the server's gate, Hono and MCP",
		reaches: [
			"src/contract",
			"src/domain/text.ts",
			"src/domain/errors.ts",
			"src/domain/refusals.ts",
			"src/rpc.ts",
			"src/log",
		],
		packages: [
			"effect",
			"@loopbacktools/server/edge",
			"@loopbacktools/server/log",
			"hono",
			"@hono/zod-validator",
			"zod",
			"secure-json-parse",
			"@modelcontextprotocol/server",
		],
	},
	"src/client": {
		what: "the contract and Effect",
		reaches: ["src/contract"],
		packages: ["effect"],
	},
	"src/rpc.ts": {
		what: "the contract, the domain's refusals and how each is answered, the mark its errors declare their text with, how a store meets newer code, and Effect",
		reaches: ["src/contract", "src/domain/errors.ts", "src/domain/refusals.ts"],
		packages: ["effect", "@loopbacktools/server/log", "@loopbacktools/server/restart"],
	},
	"src/log": {
		what: "the server's line and Effect",
		reaches: [],
		packages: ["effect", "@loopbacktools/server/log"],
	},
};

/**
 * The package's parts, by the folder or file each one's source is in: the layers, the RPC and the
 * line among them. Every module in `src` is in one, so no file escapes every rule by sitting beside
 * the parts.
 */
const PARTS = Object.keys(LAYERS);

/** Every module in `src` outside each of the package's parts, as `"<file> is in no part"`. */
const partless = async () =>
	(await reader.modulesIn("src")).flatMap((file) =>
		PARTS.some((part) => within(file, part)) ? [] : [`${file} is in no part`],
	);

/** How a file names a module, for a rule's finding: the module, or that only the running code names it. */
const named = ({ specifier }: Import) => specifier ?? "a module named at run time";

/** Whether `specifier` is one of `packages`, or a subpath of one. */
const isOneOf = (packages: ReadonlyArray<string>, specifier: string) =>
	packages.some((name) => specifier === name || specifier.startsWith(`${name}/`));

/** `"src/domain/rules.ts:3 imports hono"` for every module a file in `folder` names that `layer` refuses. */
const offenders = async (folder: string, layer: Layer) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			const { specifier, target } = each;

			const allowed =
				target === undefined
					? specifier !== undefined && isOneOf(layer.packages, specifier)
					: [folder, ...layer.reaches].some((part) => within(target, part));

			if (!allowed) {
				found.push(`${file}:${each.line} imports ${named(each)}`);
			}
		}
	}

	return found;
};

describe("Messages' layers", () => {
	// A rule over a folder that does not exist passes by matching nothing: a renamed folder would
	// disarm it without a word. So each must exist, and hold code.
	it.each(Object.keys(LAYERS))("include %s, with code in it", async (folder) => {
		expect((await reader.modulesIn(folder)).length).toBeGreaterThan(0);
	});

	it.each(Object.entries(LAYERS).map(([folder, layer]) => ({ folder, layer, what: layer.what })))(
		"let $folder import only $what",
		async ({ folder, layer }) => {
			expect(await offenders(folder, layer)).toEqual([]);
		},
	);

	it("put every module in src in one of the package's parts", async () => {
		// A rule that read no file would pass any stray.
		expect((await reader.modulesIn("src")).length).toBeGreaterThan(0);
		expect(await partless()).toEqual([]);
	});

	it("reach the Workers runtime from src/core alone", async () => {
		const found: Array<string> = [];
		const files = await reader.modulesIn("src");

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			for (const each of await reader.importsOf(file)) {
				if ((each.specifier?.startsWith("cloudflare:") ?? false) && !within(file, "src/core")) {
					found.push(`${file}:${each.line} imports ${named(each)}`);
				}
			}
		}

		// A rule that read no file would pass any import.
		expect(files.length).toBeGreaterThan(0);
		expect(found).toEqual([]);
	});

	// The token gate is the development edge's (dev/edge.ts): the mount is served behind whatever gate
	// its deployment hands the edge, so nothing in src names this one.
	it("leave the token gate to the development edge", async () => {
		const found: Array<string> = [];
		const files = await reader.modulesIn("src");

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			if ((await readFile(join(PACKAGE, file), "utf8")).includes("tokensGate")) {
				found.push(`${file} names tokensGate`);
			}
		}

		// A rule that read no file would pass any.
		expect(files.length).toBeGreaterThan(0);
		expect(found).toEqual([]);
	});
});

/*
 * What Messages shares, and holds no copy of: how a store meets newer code, the server's
 * `@loopbacktools/server/restart`, which its core and its RPC import; and Loopback's contract's rule
 * for writing and reading a revision, which its contract imports, and nothing else of that contract.
 * A copy of either drifts from the original without a word, so no file in `src` declares a name the
 * shared module exports, or one of the revision rule's names, at any depth: a function, a class, a
 * constant, a type, or a member of a class, a private one included.
 */

/** The server's module of how a store meets newer code, as Messages imports it. */
const RESTART = "@loopbacktools/server/restart";

/** Loopback's contract, as Messages' contract imports it. */
const CONTRACT = "@loopbacktools/contract";

/** What Messages' contract takes from Loopback's: its rule for writing and reading a revision. */
const REVISION_RULE: ReadonlyArray<string> = ["readRevision", "RELOAD_CODE", "writeRevision"];

/** Where Messages takes the revision rule from Loopback's contract: its own contract, alone. */
const CONTRACT_PART = "src/contract";

/** A statement that declares one thing by its name: a function, a class, a type or an enum. */
type NamedStatement =
	| FunctionDeclaration
	| ClassDeclaration
	| InterfaceDeclaration
	| TypeAliasDeclaration
	| EnumDeclaration;

/** Whether a statement declares one thing by its name (`NamedStatement`). */
const isNamedStatement = (node: Node): node is NamedStatement =>
	isFunctionDeclaration(node) ||
	isClassDeclaration(node) ||
	isInterfaceDeclaration(node) ||
	isTypeAliasDeclaration(node) ||
	isEnumDeclaration(node);

/** Whether a statement carries the `export` keyword. */
const isExported = (statement: VariableStatement | NamedStatement) =>
	(statement.modifiers ?? []).some((modifier) => modifier.kind === SyntaxKind.ExportKeyword);

/**
 * The names a module's source exports by declaring them: each exported function, class, constant,
 * type and enum, read from the syntax tree TypeScript's own parser builds (`api`).
 */
const exportedIn = (api: API, file: string, source: string): Array<string> => {
	const leased = api.createSourceFile(file, source);

	try {
		return leased.sourceFile.statements.flatMap((statement) => {
			if (isVariableStatement(statement) && isExported(statement)) {
				return statement.declarationList.declarations.flatMap((declaration) =>
					isIdentifier(declaration.name) ? [declaration.name.text] : [],
				);
			}

			return isNamedStatement(statement) && isExported(statement) && statement.name !== undefined
				? [statement.name.text]
				: [];
		});
	} finally {
		leased.dispose();
	}
};

/** Anything that declares something by a name of its own, at any depth: what `declaredIn` reads. */
type Declared =
	| NamedStatement
	| VariableDeclaration
	| MethodDeclaration
	| PropertyDeclaration
	| GetAccessorDeclaration
	| SetAccessorDeclaration;

/** Whether a node declares something by a name of its own (`Declared`). */
const isDeclared = (node: Node): node is Declared =>
	isNamedStatement(node) ||
	isVariableDeclaration(node) ||
	isMethodDeclaration(node) ||
	isPropertyDeclaration(node) ||
	isGetAccessorDeclaration(node) ||
	isSetAccessorDeclaration(node);

/** The name a declaration declares, a private one without its `#`; none for a pattern or a key. */
const nameOf = ({ name }: Declared): string | undefined => {
	if (name === undefined) {
		return undefined;
	}

	if (isIdentifier(name)) {
		return name.text;
	}

	return isPrivateIdentifier(name) ? name.text.slice(1) : undefined;
};

/**
 * Every name one file's source declares that is in `shared`, as `"<file>:<line> declares <name>"`:
 * a private member by its name without its `#`, so `#isLater` is `isLater`.
 */
const declaredIn = (
	api: API,
	file: string,
	source: string,
	shared: ReadonlySet<string>,
): Array<string> => {
	const leased = api.createSourceFile(file, source);

	try {
		const tree = leased.sourceFile;
		const found: Array<string> = [];

		const visit = (node: Node) => {
			const text = isDeclared(node) ? nameOf(node) : undefined;

			if (text !== undefined && shared.has(text)) {
				const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;

				found.push(`${file}:${line} declares ${text}`);
			}

			node.forEachChild(visit);
		};

		visit(tree);

		return found;
	} finally {
		leased.dispose();
	}
};

/**
 * Every place one file's source takes from Loopback's contract what `REVISION_RULE` doesn't name, as
 * `"<file>:<line> <what>"`: a name beyond it, all of the contract at once, any subpath of it, or
 * anything at all outside `CONTRACT_PART`.
 */
const takenFromContract = (api: API, file: string, source: string): Array<string> => {
	const leased = api.createSourceFile(file, source);

	try {
		const tree = leased.sourceFile;
		const found: Array<string> = [];

		for (const statement of tree.statements) {
			const imported = isImportDeclaration(statement) ? statement : undefined;
			const exported = isExportDeclaration(statement) ? statement : undefined;
			const from = (imported ?? exported)?.moduleSpecifier;

			if (
				from === undefined ||
				!isStringLiteral(from) ||
				!(from.text === CONTRACT || from.text.startsWith(`${CONTRACT}/`))
			) {
				continue;
			}

			const at = `${file}:${tree.getLineAndCharacterOfPosition(statement.getStart()).line + 1}`;

			if (!within(file, CONTRACT_PART)) {
				found.push(`${at} imports ${from.text} outside ${CONTRACT_PART}`);
				continue;
			}

			if (from.text !== CONTRACT) {
				found.push(`${at} imports ${from.text}`);
				continue;
			}

			// Named bindings alone: a default import, a namespace or `export *` takes all of it.
			const bindings =
				imported === undefined ? exported?.exportClause : imported.importClause?.namedBindings;

			const elements =
				bindings !== undefined &&
				imported?.importClause?.name === undefined &&
				(isNamedImports(bindings) || isNamedExports(bindings))
					? bindings.elements
					: undefined;

			if (elements === undefined) {
				found.push(`${at} takes all of ${CONTRACT}`);
				continue;
			}

			for (const element of elements) {
				const taken = (element.propertyName ?? element.name).text;

				if (!REVISION_RULE.includes(taken)) {
					found.push(`${at} takes ${taken} from ${CONTRACT}`);
				}
			}
		}

		return found;
	} finally {
		leased.dispose();
	}
};

describe("what Messages shares", () => {
	it("declares nothing the server's restart module or Loopback's revision rule exports, anywhere in src", async () => {
		const restart = createRequire(join(PACKAGE, "package.json")).resolve(RESTART);
		const exported = exportedIn(parser, restart, await readFile(restart, "utf8"));
		const shared = new Set([...exported, ...REVISION_RULE]);
		const files = await reader.modulesIn("src");
		const found: Array<string> = [];

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			found.push(...declaredIn(parser, file, await readFile(join(PACKAGE, file), "utf8"), shared));
		}

		// A rule that read no file, or found nothing shared, would pass any copy.
		expect(files.length).toBeGreaterThan(0);
		expect(exported).toEqual(expect.arrayContaining(["buildOf", "Outdated", "restarter"]));
		expect(found).toEqual([]);
	});

	it("takes from Loopback's contract its revision rule alone, by name, into its own contract", async () => {
		const files = await reader.modulesIn("src");
		const found: Array<string> = [];
		let taken = 0;

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			const source = await readFile(join(PACKAGE, file), "utf8");
			found.push(...takenFromContract(parser, file, source));
			taken += source.includes(`"${CONTRACT}"`) ? 1 : 0;
		}

		expect(found).toEqual([]);
		// A rule over a contract that imports none of it holds nothing: it takes the rule.
		expect(taken).toBeGreaterThan(0);
	});

	it("refuses a copy at any depth, and anything but the revision rule taken from Loopback's contract", () => {
		const shared = new Set(["isLater", "Outdated", "RESTART_DELAY_MS", "readRevision"]);

		const copies = [
			"export const isLater = (a: string, b: string) => a > b;",
			"class Outdated extends Error {}",
			"class Board { #isLater() { return true; } static readonly RESTART_DELAY_MS = 100; }",
			"const run = () => { const readRevision = Number; return readRevision; };",
			'import { isLater } from "@loopbacktools/server/restart";',
			"const later = { isLater: true };",
		].join("\n");

		expect(declaredIn(parser, "src/core/fixture.ts", copies, shared)).toEqual([
			"src/core/fixture.ts:1 declares isLater",
			"src/core/fixture.ts:2 declares Outdated",
			"src/core/fixture.ts:3 declares isLater",
			"src/core/fixture.ts:3 declares RESTART_DELAY_MS",
			"src/core/fixture.ts:4 declares readRevision",
		]);

		const takes = [
			'export { readRevision, RELOAD_CODE, writeRevision } from "@loopbacktools/contract";',
			'import { readRevision, problem } from "@loopbacktools/contract";',
			'export * from "@loopbacktools/contract";',
			'import * as loopback from "@loopbacktools/contract";',
			'import { REVISION } from "@loopbacktools/contract/schema";',
			'import { writeRevision as written } from "@loopbacktools/contract";',
		].join("\n");

		expect(takenFromContract(parser, "src/contract/fixture.ts", takes)).toEqual([
			"src/contract/fixture.ts:2 takes problem from @loopbacktools/contract",
			"src/contract/fixture.ts:3 takes all of @loopbacktools/contract",
			"src/contract/fixture.ts:4 takes all of @loopbacktools/contract",
			"src/contract/fixture.ts:5 imports @loopbacktools/contract/schema",
		]);
		expect(takenFromContract(parser, "src/client/fixture.ts", takes.split("\n")[0] ?? "")).toEqual([
			"src/client/fixture.ts:1 imports @loopbacktools/contract outside src/contract",
		]);
	});
});

/*
 * The rule below, and the reader of the source it holds to it, are the server's, in
 * packages/server/test/arch/architecture.test.ts, copied, since a test file can't be imported
 * without running its tests there too: a change to one is made to the other. Messages makes no mark
 * of its own, but imports the server's, so no file here may make the mark, hand it on or name its
 * key: only the server's own log may.
 */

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
 */
const misuseOf = (name: Identifier): string | undefined => {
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

	return "hands SafeMessage on";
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
				const misuse = misuseOf(node);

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
				node.text.includes(SAFE_KEY)
			) {
				at(node, "names the mark's key");
			}

			if (isSymbolFor(node)) {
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

/**
 * The classes in `src` that declare their text, as the rule finds them, so that a rule which stopped
 * finding them fails: it must find at least those named, as the server's does.
 */
const DECLARED: ReadonlyArray<string> = [
	"src/core/storage.ts declares StorageFailed's",
	"src/core/board/object.ts declares AlarmFailed's",
	"src/core/board/object.ts declares AnswerUnencodable's",
	"src/core/core.ts declares CallDied's",
	"src/core/stores.ts declares StoreCallFailed's",
	"src/core/stores.ts declares StoreUnanswered's",
	"src/rpc.ts declares StoreUnreachable's",
	"src/edge/handlers.ts declares CoreDied's",
	"src/edge/handlers.ts declares UndeclaredRefusal's",
];

describe("the safe messages", () => {
	it("are each declared as a static readonly string literal, and nothing else writes one", async () => {
		const files = await reader.modulesIn("src");
		const found: Array<string> = [];
		const declared: Array<string> = [];

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			const read = safeMessagesIn(parser, file, await readFile(join(PACKAGE, file), "utf8"));
			found.push(...read.misuses);
			declared.push(...read.declared);
		}

		// A rule that read no file would pass any misuse.
		expect(files.length).toBeGreaterThan(0);
		expect(found).toEqual([]);
		expect(declared.map((each) => each.replace(/:\d+ /, " "))).toEqual(
			expect.arrayContaining([...DECLARED]),
		);
		expect(
			declared.length === 0,
			`${declared.join(", ")}: name each in DECLARED, so the rule must go on finding it`,
		).toBe(DECLARED.length === 0);
	});

	it("refuse a text that's computed, a getter, a write, an alias, the mark handed on, and the mark made again", () => {
		const source = [
			'import { SafeMessage, SafeMessage as Mark } from "@loopbacktools/server/log";',
			'class Fixed extends Error { static readonly [SafeMessage] = "The board is gone."; }',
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

		const { misuses, declared } = safeMessagesIn(parser, "src/edge/fixture.ts", source);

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
		// And it finds the one declared as it should be, so the rule over `src` can see one.
		expect(declared).toEqual(["src/edge/fixture.ts:2 declares Fixed's"]);
	});
});

/*
 * The rule below is the server's, in packages/server/test/arch/architecture.test.ts, copied, as the
 * safe messages' is: a change to one is made to the other. Messages' stores are its boards and its
 * directories, and their storage is mapped in one file, src/core/storage.ts.
 */

/** The one file of the core that maps a store's SQL failures (`stored`). */
const STORAGE_FILE = "src/core/storage.ts";

/** The stores, by the folder or the file each one's source is in, which the rule reads. */
const STORES = ["src/core/board", "src/core/directory.ts"];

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

describe("the stores' storage", () => {
	// A store's SQL dies of a `SqlError` only as `StorageFailed`, which keeps the platform's marks
	// where the core reads them, to tell a store that didn't answer: one `orDie`, or one `SqlError`
	// caught by its tag, would drop them again, and a reset that surfaced through SQL would page.
	it("maps a SqlError only in storage.ts, and nothing in a store dies as it came", async () => {
		const files = (await Promise.all(STORES.map(async (store) => reader.modulesIn(store)))).flat();
		const found: Array<string> = [];

		for (const file of files) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			found.push(...storageMappingsIn(parser, file, await readFile(join(PACKAGE, file), "utf8")));
		}

		expect(found).toEqual([]);
		// A rule over a store that does not exist passes by matching nothing: each is there, and so is
		// the mapping.
		expect(STORES.filter((store) => !files.some((file) => within(file, store)))).toEqual([]);
		expect(await reader.modulesIn("src/core")).toContain(STORAGE_FILE);
	});

	it("refuses Effect.orDie, and a SqlError caught by its tag, but not a comment naming either", () => {
		const source = [
			'import { Effect, Layer } from "effect";',
			"const a = statement.pipe(Effect.orDie);",
			'const b = statement.pipe(Effect.catchTag("SqlError", Effect.die));',
			'const c = Effect.catchTag(statement, "SqlError", Effect.die);',
			"const d = statement.pipe(Effect.catchTags({ SqlError: Effect.die }));",
			'// Effect.orDie, and catchTag("SqlError"), named in a comment.',
			'const e = statement.pipe(Effect.catchTag("ThreadNotFound", Effect.die));',
			"const f = layer.pipe(Layer.orDie);",
		].join("\n");

		expect(storageMappingsIn(parser, "src/core/board/fixture.ts", source)).toEqual([
			"src/core/board/fixture.ts:2 dies as it came",
			"src/core/board/fixture.ts:3 catches a SqlError by its tag",
			"src/core/board/fixture.ts:4 catches a SqlError by its tag",
			"src/core/board/fixture.ts:5 catches a SqlError by its tag",
		]);
	});
});
