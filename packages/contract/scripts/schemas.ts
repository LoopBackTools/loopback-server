/**
 * Generates the Effect schemas readers decode the contract with, one module per revision, from the
 * OpenAPI document `tsp compile` emits for each. Run by `pnpm generate`, after the compile.
 *
 * Three things are done on the way, each because readers need it:
 *
 * - Objects the spec seals (`unevaluatedProperties: false`, which Effect can't import) are handed to
 *   the generator as `additionalProperties: false`, which it reads as a plain struct. A plain struct
 *   ignores fields it doesn't know, which is what a reader on an older revision must do.
 * - Every schema in the contract is generated, the socket frames and MCP inputs included, not only
 *   those an HTTP route reaches.
 * - Each union a release can grow ends in a member that reads what this revision can't
 *   (`src/unknown.ts`), so one message of a newer kind doesn't fail everything around it.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { make } from "@effect/openapi-generator/JsonSchemaGenerator";
import { Predicate } from "effect";
import type { Schema } from "effect";
import type { Definitions } from "effect/JsonSchema";
import { OPENAPI_VERSIONS } from "../src/generated/document.gen.ts";
import { readRevision, writeRevision } from "../src/versions.ts";

/** The name of the synthetic schema that makes the generator emit every other one. */
const ROOT = "LoopbackContractRoot";

/** The contract's first revision. */
const FIRST = 4;

/** The unions a release can grow, by name. */
interface Growable {
	readonly [union: string]: {
		readonly member: string;
		readonly type: string;
		readonly since?: number;
	};
}

/**
 * Each union a release can grow: the member that reads what it can't, that member's type, and the
 * revision the union starts from (`since`, the first when left out). From that revision on, each
 * must match exactly once, so a union renamed in the spec fails loudly; before it, the union isn't
 * there.
 */
const GROWABLE: Growable = {
	Ask: { member: 'unknownAsk(AskStatus, "closed")', type: "UnknownAsk<AskStatus>" },
	Block: { member: "unknownBlock", type: "UnknownBlock" },
	Reply: { member: "unknownReply", type: "UnknownReply" },
	ServerEvent: { member: "unknownEvent", type: "UnknownEvent" },
	AskChange: { member: "unknownChange", type: "UnknownChange" },
};

/** What one import from `../unknown.ts` names: a member's function, or its type, without arguments. */
const importedName = (code: string) => /^[\w$]+/.exec(code)?.[0] ?? code;

/** Whether a JSON value is an object, not an array, a string, a number, a boolean or null. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/** The document with every sealed object marked closed in the form the generator reads. */
const closed = (value: Schema.Json): Schema.Json => {
	if (Array.isArray(value)) {
		return value.map(closed);
	}

	if (!isJsonObject(value)) {
		return value;
	}

	return Object.fromEntries(
		Object.entries(value).map(([key, inner]) =>
			key === "unevaluatedProperties" ? ["additionalProperties", inner] : [key, closed(inner)],
		),
	);
};

/** Replaces the one match of `pattern` in `code`, failing loudly if there isn't exactly one. */
const replaceOnce = (code: string, pattern: RegExp, replacement: string, what: string) => {
	const matches = code.match(new RegExp(pattern.source, `${pattern.flags}g`)) ?? [];

	if (matches.length !== 1) {
		throw new Error(`Expected one ${what} in the generated schemas, found ${matches.length}.`);
	}

	return code.replace(pattern, replacement);
};

/**
 * The revisions `versions` name, as the compile wrote them, each read by the contract's one rule
 * (`readRevision`); one that isn't a revision is refused, as a spec that declares one has no
 * document by that name.
 */
export const declaredRevisions = (versions: ReadonlyArray<string>): Array<number> =>
	versions.map((version) => {
		const revision = readRevision(version);

		if (revision === undefined) {
			throw new Error(`The spec declares "${version}", which is not a revision of the contract.`);
		}

		return revision;
	});

/**
 * Writes the Effect schemas of each revision in `declared`, the revisions the spec declares, from
 * the documents the compile left in `<root>/openapi`, and `schemas.gen.ts`, naming the latest.
 */
export const generateSchemas = (root: string, declared: ReadonlyArray<number>) => {
	const revisions = declared.toSorted((a, b) => a - b);

	// An earlier compile's documents and schemas for revisions the spec no longer declares, and any
	// file named as one whose digits aren't a revision, as `openapi.04.json`: nothing writes it, so
	// it is no revision's, and goes with the rest.
	for (const [folder, pattern] of [
		["openapi", /^openapi\.(\d+)\.json$/],
		["src/generated", /^schemas\.r(\d+)\.gen\.ts$/],
	] as const) {
		for (const name of readdirSync(join(root, folder))) {
			const digits = pattern.exec(name)?.[1];

			if (digits === undefined) {
				continue;
			}

			const revision = readRevision(digits);

			if (revision === undefined || !revisions.includes(revision)) {
				rmSync(join(root, folder, name));
			}
		}
	}

	for (const revision of revisions) {
		const source = `openapi/openapi.${writeRevision(revision)}.json`;

		// oxlint-disable-next-line typescript/no-unsafe-assignment -- conflict: JSON.parse returns any, and what it parses is JSON
		const parsed: Schema.Json = JSON.parse(readFileSync(join(root, source), "utf8"));

		// SAFETY: the document is the OpenAPI document the contract's TypeSpec compiles to, whose
		// components hold every schema of the revision, as the generator takes its definitions.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the compiled document is read as it came: checking its shape would refuse, in words of its own, a document whose missing components throw today as they're read
		const document = closed(parsed) as {
			components: { schemas: Definitions };
		};

		const { schemas } = document.components;
		// The generator emits what its roots reach. One synthetic root that refers to every schema
		// reaches them all, each emitted once; the root itself is cut off below.
		const generator = make();
		generator.addSchema(ROOT, {
			type: "object",
			properties: Object.fromEntries(
				Object.keys(schemas).map((name) => [name, { $ref: `#/components/schemas/${name}` }]),
			),
		});

		// Effect 4.2's generator writes the roots after the definitions they reach, with no marker
		// between them, so the definitions end where the synthetic root's type begins.
		const generated = generator.generate("openapi-3.1", schemas, false);
		const rootAt = generated.search(new RegExp(`^export type ${ROOT} `, "m"));
		const definitions = rootAt === -1 ? "" : generated.slice(0, rootAt);
		const roots = rootAt === -1 ? "" : generated.slice(rootAt);

		if (roots.match(/^export const /gm)?.length !== 1 || !roots.includes(`export const ${ROOT} `)) {
			throw new Error(
				"Expected the generator to emit only the synthetic root after its definitions.",
			);
		}

		let code = definitions;
		const applied = Object.entries(GROWABLE).filter(([, { since = FIRST }]) => revision >= since);

		for (const [name, { member, type }] of applied) {
			code = replaceOnce(
				code,
				new RegExp(`^(export type ${name} = .*)$`, "m"),
				`$1 | ${type}`,
				`type ${name}`,
			);
			code = replaceOnce(
				code,
				new RegExp(`^(export const ${name} = Schema\\.Union\\(\\[)([^\\]]*)(\\]\\))`, "m"),
				`$1$2, ${member}$3`,
				`union ${name}`,
			);
		}

		// Only what this revision's unions end in: an unused import would fail `noUnusedLocals`.
		const imports = applied
			.flatMap(([, { member, type }]) => [`type ${importedName(type)}`, importedName(member)])
			.toSorted();

		writeFileSync(
			join(root, `src/generated/schemas.r${writeRevision(revision)}.gen.ts`),
			[
				`// GENERATED by scripts/schemas.ts from ${source}. DO NOT EDIT.`,
				"// Regenerate with: pnpm generate",
				'import * as Schema from "effect/Schema";',
				"import {",
				...imports.map((name) => `\t${name},`),
				'} from "../unknown.ts";',
				code,
			].join("\n"),
		);
	}

	const latest = revisions.at(-1);

	if (latest === undefined) {
		throw new Error("The spec declares no revision of the contract.");
	}

	const written = writeRevision(latest);
	writeFileSync(
		join(root, "src/generated/schemas.gen.ts"),
		[
			"// GENERATED by scripts/schemas.ts. DO NOT EDIT. Regenerate with: pnpm generate",
			"",
			"/** The contract's latest revision: the one this release writes. */",
			`export const REVISION = ${written};`,
			"",
			"/** Every revision of the contract, oldest first. */",
			`export const REVISIONS = [${revisions.map(writeRevision).join(", ")}] as const;`,
			"",
			`export * from "./schemas.r${written}.gen.ts";`,
			"",
		].join("\n"),
	);
};

if (import.meta.main) {
	generateSchemas(join(import.meta.dirname, ".."), declaredRevisions(OPENAPI_VERSIONS));
}
