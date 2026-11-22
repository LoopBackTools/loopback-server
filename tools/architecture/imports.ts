import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import { SyntaxKind } from "typescript/ast";
import type { Node, SourceFile } from "typescript/ast";
import {
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isIdentifier,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isJSDocImportTag,
	isLiteralTypeNode,
	isNoSubstitutionTemplateLiteral,
	isStringLiteral,
} from "typescript/ast/is";
import { API } from "typescript/sync";

/**
 * The import reader every repository's architecture rules read a file's imports through. This
 * folder is the same tree in loopback-server, loopback-ui, loopback-cloud and self-host, held to one
 * git tree hash by each one's `scripts/tooling.test.ts`: a change to it is made in all four, and
 * each pin moves with it. So it knows nothing of any one repository: a rule says which parts there
 * are and what each may reach, and reads them through this.
 *
 * A file is read with TypeScript's own parser, as the compiler reads it, so every way it can name a
 * module is seen wherever it is: a declaration, `import x = require()`, `import()` and `require()`,
 * a type that names a module (`import("…").T`), a reference directive, a module augmentation, in a
 * JSX file as in any other, and nothing in a comment or a string. A rule that missed one would pass
 * the import it was written to refuse.
 */

/**
 * How a module is loaded: `static` with the file, by an import or export declaration or
 * `import x = require()`; `dynamic` when an `import()` or `require()` call runs; `type` by a type
 * alone, which is erased before the file runs. A type is a dependency too, so rules judge them all,
 * and tell them apart only where the runtime is what matters.
 */
export type Loading = "static" | "dynamic" | "type";

/** One module a file names. */
export interface Import {
	/** The module as the file names it, or `undefined` for one only the running code names. */
	readonly specifier: string | undefined;
	/**
	 * Where a path leads, from the root, with `.` and `..` resolved: `./../inbox.ts` from
	 * `src/core/space/a.ts` is `src/core/inbox.ts`. `undefined` for a package, or a name only the
	 * running code knows. A rule tells a path from a package by it, not by how the specifier is
	 * spelled.
	 */
	readonly target: string | undefined;
	readonly loading: Loading;
	/** The line it is named on, from 1. */
	readonly line: number;
}

/** Each extension a module can have: TypeScript, JavaScript and JSX, declaration files included. */
export const MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Whether a path from the root is `part`, a folder or a file, or inside it. */
export const within = (path: string, part: string) => path === part || path.startsWith(`${part}/`);

/** A specifier that names a path rather than a package: relative, or absolute. */
const PATH = /^(?:\.{1,2}(?:\/|$)|\/)/;

/** Where `specifier` leads from `file`, from the root, if it names a path. */
const targetOf = (root: string, file: string, specifier: string) => {
	if (!PATH.test(specifier)) {
		return undefined;
	}

	return specifier.startsWith("/")
		? relative(root, specifier)
		: posix.join(posix.dirname(file), specifier);
};

/** How the module a specifier TypeScript collected names is loaded, by what names it. */
const loadingOf = (specifier: Node): Loading => {
	const { parent } = specifier;

	if (isImportDeclaration(parent)) {
		return parent.importClause?.phaseModifier === SyntaxKind.TypeKeyword ? "type" : "static";
	}

	if (isExportDeclaration(parent)) {
		return parent.isTypeOnly ? "type" : "static";
	}

	if (isExternalModuleReference(parent)) {
		return isImportEqualsDeclaration(parent.parent) && parent.parent.isTypeOnly ? "type" : "static";
	}

	// `import("…")` in a type, its specifier a literal type, and `@import` in a JSDoc comment.
	if (isLiteralTypeNode(parent) || isJSDocImportTag(parent)) {
		return "type";
	}

	if (isCallExpression(parent)) {
		return "dynamic";
	}

	// A way to name a module this reader doesn't know is one no rule would judge, so it is no pass.
	throw new Error(
		`A module is named in a ${SyntaxKind[parent.kind]}, which the import reader can't place.`,
	);
};

/** Whether a call loads a module: `import()`, or `require()`. */
const loads = (callee: Node) =>
	callee.kind === SyntaxKind.ImportKeyword || (isIdentifier(callee) && callee.text === "require");

/** A module a file names, at its position in the file. */
interface Named {
	readonly at: number;
	readonly specifier: string | undefined;
	readonly loading: Loading;
}

/** A module a file names, where it leads, at its position in the file. */
interface Placed extends Named {
	readonly target: string | undefined;
}

/**
 * Every module `tree` names, but a `path` reference, which names a file rather than a module.
 * TypeScript collects each one named by a literal as it parses, except a `require()` outside
 * JavaScript, which is read here from the calls, as is a call that names its module only as the code
 * runs.
 */
const namedIn = (tree: SourceFile): Array<Named> => {
	const named = tree.imports.map((specifier): Named => {
		if (!(isStringLiteral(specifier) || isNoSubstitutionTemplateLiteral(specifier))) {
			throw new Error(
				`A module is named by a ${SyntaxKind[specifier.kind]}, which the import reader can't read.`,
			);
		}

		return { at: specifier.getStart(), specifier: specifier.text, loading: loadingOf(specifier) };
	});

	const collected = new Set(named.map(({ at }) => at));

	const visit = (node: Node) => {
		if (isCallExpression(node) && loads(node.expression)) {
			const [argument] = node.arguments;

			if (
				argument === undefined ||
				!(isStringLiteral(argument) || isNoSubstitutionTemplateLiteral(argument))
			) {
				named.push({ at: node.getStart(), specifier: undefined, loading: "dynamic" });
			} else if (!collected.has(argument.getStart())) {
				named.push({ at: argument.getStart(), specifier: argument.text, loading: "dynamic" });
			}
		}

		node.forEachChild(visit);
	};

	visit(tree);

	for (const augmented of tree.moduleAugmentations) {
		// `declare global {}` augments no module.
		if (isStringLiteral(augmented)) {
			named.push({ at: augmented.getStart(), specifier: augmented.text, loading: "type" });
		}
	}

	// A `types` reference names a package's types; a `lib` reference, TypeScript's own, is none.
	for (const reference of tree.typeReferenceDirectives) {
		named.push({ at: reference.pos, specifier: reference.fileName, loading: "type" });
	}

	return named;
};

/**
 * Reads the imports of the files under `root`, which every path it takes and gives is relative to.
 * TypeScript's parser runs in a process of its own until `close`.
 */
export class ImportReader {
	readonly #root: string;
	readonly #api: API;
	readonly #read = new Map<string, Promise<Array<Import>>>();

	constructor(root: string) {
		this.#root = root;
		this.#api = new API({ cwd: root });
	}

	/**
	 * Every module under a folder, or the file itself, in order, leaving out what is installed in a
	 * `node_modules`. A folder or file that isn't there throws: a rule over it would pass by reading
	 * nothing, and a renamed folder would disarm it without a word.
	 */
	async modulesIn(part: string): Promise<Array<string>> {
		const path = join(this.#root, part);

		if ((await stat(path)).isFile()) {
			return MODULE.test(part) ? [part] : [];
		}

		return (await readdir(path, { recursive: true, withFileTypes: true }))
			.flatMap((entry) => {
				const file = posix.join(part, relative(path, join(entry.parentPath, entry.name)));

				return entry.isFile() &&
					MODULE.test(entry.name) &&
					!file.split("/").includes("node_modules")
					? [file]
					: [];
			})
			.toSorted();
	}

	/** The modules a file names, in the order it names them. A file that isn't there throws. */
	importsOf(file: string): Promise<Array<Import>> {
		const known = this.#read.get(file);

		if (known !== undefined) {
			return known;
		}

		const read = readFile(join(this.#root, file), "utf8").then((source) =>
			this.importsIn(file, source),
		);

		this.#read.set(file, read);

		return read;
	}

	/** The modules `source` names, read as the file at `file`, whose extension says how it parses. */
	importsIn(file: string, source: string): Array<Import> {
		const leased = this.#api.createSourceFile(file, source);

		try {
			const tree = leased.sourceFile;
			const lineOf = (at: number) => tree.getLineAndCharacterOfPosition(at).line + 1;

			// A `path` reference names a file beside this one, with or without `./`.
			const referenced = tree.referencedFiles.map((reference): Placed => ({
				at: reference.pos,
				specifier: reference.fileName,
				target: posix.join(posix.dirname(file), reference.fileName),
				loading: "type",
			}));

			const named = namedIn(tree).map(({ at, specifier, loading }): Placed => ({
				at,
				specifier,
				target: specifier === undefined ? undefined : targetOf(this.#root, file, specifier),
				loading,
			}));

			return [...referenced, ...named]
				.toSorted((one, other) => one.at - other.at)
				.map(({ at, specifier, target, loading }) => ({
					specifier,
					target,
					loading,
					line: lineOf(at),
				}));
		} finally {
			leased.dispose();
		}
	}

	close(): void {
		this.#api.close();
	}
}
