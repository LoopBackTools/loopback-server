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
	isParenthesizedExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyDeclaration,
	isSatisfiesExpression,
	isStringLiteral,
	isTemplateExpression,
	isTypeAssertion,
	isTypeQueryNode,
} from "typescript/ast/is";
import type { API } from "typescript/sync";

/**
 * The rule every package of the line keeps for the text its errors may show: an error's fixed text is
 * declared as `static readonly [SafeMessage] = "..."`, a string literal and nothing else, so what a
 * log or a caller is told is fixed where it is written and never computed from what failed; and no
 * file but the one that makes the mark (`SafeMessage` in packages/server/src/log/safe.ts) makes it
 * again, names its key, or hands it to code that could set a text at run time.
 *
 * The server's architecture tests hold its source to it, and Messages' its own, each over its own
 * files: one implementation, which both import, as the stores' storage rule is (tools/storage). It
 * reads the source with TypeScript's own parser, as the import reader in tools/architecture does.
 */

/**
 * The key `mark` is registered under, read from the mark itself, which nothing else may name: it
 * would make the mark again.
 */
const keyOf = (mark: symbol) => {
	const key = Symbol.keyFor(mark);

	if (key === undefined) {
		throw new Error(
			"SafeMessage is no registered symbol, so no rule here can tell it is made again.",
		);
	}

	return key;
};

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
const registryMisuseOf = (access: Node, mark: symbol): string | undefined => {
	const { parent } = access;

	if (!isCallExpression(parent) || parent.expression !== access) {
		return "hands Symbol.for on";
	}

	const [key] = parent.arguments;
	const text = key === undefined ? undefined : textOf(key);

	if (text === undefined) {
		return "registers a symbol under a key only the running code knows";
	}

	return Symbol.for(text) === mark ? "makes the mark again" : undefined;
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
 * Only the file that makes the mark, `maker`, may name it otherwise, to make it and read it.
 */
const misuseOf = (name: Identifier, maker: boolean): string | undefined => {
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

	return maker ? undefined : "hands SafeMessage on";
};

/** How one file uses the mark: its misuses, and the classes it declares as it should. */
export interface MarkUses {
	readonly misuses: Array<string>;
	readonly declared: Array<string>;
}

/** The mark a package's rule holds its files to, and the one file that makes it, if one of them does. */
export interface Mark {
	/** `SafeMessage` itself, as the package imports it. */
	readonly mark: symbol;
	/** The file, from the package's root, that makes the mark and reads it, where the package has it. */
	readonly maker?: string;
}

/**
 * Every misuse of the mark in one file's source, as `"<file>:<line> <what>"`, and every class's text
 * it declares as it should, as `"<file>:<line> declares <Class>'s"`, read from the syntax tree
 * TypeScript's own parser builds (`api`).
 */
export const safeMessagesIn = (
	api: API,
	{ mark, maker }: Mark,
	file: string,
	source: string,
): MarkUses => {
	const key = keyOf(mark);
	const making = file === maker;
	const leased = api.createSourceFile(file, source);

	try {
		const tree = leased.sourceFile;
		const found: Array<string> = [];
		const declared: Array<string> = [];
		const lineOf = (node: Node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
		const at = (node: Node, what: string) => found.push(`${file}:${lineOf(node)} ${what}`);

		const visit = (node: Node) => {
			if (isIdentifier(node) && node.text === "SafeMessage") {
				const misuse = misuseOf(node, making);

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
				node.text.includes(key) &&
				!making
			) {
				at(node, "names the mark's key");
			}

			if (isSymbolFor(node) && !making) {
				const misuse = registryMisuseOf(node, mark);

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
