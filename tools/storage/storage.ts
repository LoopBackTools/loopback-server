import type { Node } from "typescript/ast";
import {
	isCallExpression,
	isIdentifier,
	isObjectLiteralExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isShorthandPropertyAssignment,
	isStringLiteral,
} from "typescript/ast/is";
import type { API } from "typescript/sync";

/**
 * The rule every store of the line keeps for its storage: its SQL dies of a `SqlError` only as its
 * package's `StorageFailed`, in the one file that maps it (`stored`), which keeps the platform's
 * marks where the caller reads them, to tell a store that didn't answer. One `Effect.orDie`, or one
 * `SqlError` caught by its tag, would drop them again, and a reset that surfaced through SQL would
 * page.
 *
 * The server's architecture tests hold its stores to it, the spaces, and Messages' its boards and
 * directories, each over its own files: one implementation, which both import. It reads the source
 * with TypeScript's own parser, as the import reader in tools/architecture does.
 */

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
export const storageMappingsIn = (api: API, file: string, source: string): Array<string> => {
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
