/**
 * Generates the Effect schemas readers decode Connect's contract with, one module per revision, from
 * the OpenAPI document `tsp compile` emits for each, as Loopback's contract generates its own
 * (packages/contract/scripts/schemas.ts). Run by `pnpm generate`, after the compile.
 *
 * Three things are done on the way, each because readers need it:
 *
 * - Every schema in the contract is generated, both sockets' messages included, not only those an
 *   HTTP route reaches.
 * - What a Mac and the service send each other can grow a type, so each of those unions ends in a
 *   member that reads what this revision can't (`src/contract/unknown.ts`), and a reader passes over it.
 * - What the service says of a device can grow a value, so each of those enums ends in one that takes any
 *   other, as the spec says a reader does. Otherwise one device of a new kind would cost an app the whole
 *   list. This is for readers alone: the edge checks what it is sent by the contract itself.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { make } from "@effect/openapi-generator/JsonSchemaGenerator";
import { Predicate } from "effect";
import type { Schema } from "effect";
import type { Definitions } from "effect/JsonSchema";
import { SPEC_VOCABULARIES } from "../src/contract/generated/vocabularies.gen.ts";

/** The name of the synthetic schema that makes the generator emit every other one. */
const ROOT = "LoopbackConnectRoot";

/** The unions a release can grow, by name. */
interface Growable {
	readonly [union: string]: { readonly member: string; readonly type?: string };
}

/**
 * Each union a release can grow: the member that reads what it can't, and that member's type, where the
 * union hasn't got it already. Each must match exactly once, so a union renamed in the spec fails loudly.
 */
const GROWABLE: Growable = {
	FromMac: { member: "unknownMessage", type: "UnknownMessage" },
	ToMac: { member: "unknownMessage", type: "UnknownMessage" },
	Kind: { member: 'unknownAs("unknown")', type: '"unknown"' },
	Presence: { member: 'unknownAs("unknown")', type: '"unknown"' },
	Way: { member: 'unknownAs("unknown")', type: '"unknown"' },
	TunnelStatus: { member: 'unknownAs("making")' },
	MacDoing: { member: 'unknownAs("awake")' },
};

/** What an import from `../unknown.ts` has to name for a member, or for a type that isn't written out. */
const importedName = (code: string) => /^[\w$]+/.exec(code)?.[0];

/** Whether a JSON value is an object, not an array, a string, a number, a boolean or null. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/**
 * The document with every object closed, which the generator reads as a plain struct. A plain struct
 * passes over a field it doesn't know, and leaves it out of what it decodes to; an open one keeps it.
 */
const closed = (value: Schema.Json): Schema.Json => {
	if (Array.isArray(value)) {
		return value.map(closed);
	}

	if (!isJsonObject(value)) {
		return value;
	}

	const inner = Object.fromEntries(Object.entries(value).map(([key, each]) => [key, closed(each)]));

	return value["type"] === "object" ? { ...inner, additionalProperties: false } : inner;
};

/** Replaces the one match of `pattern` in `code`, failing loudly if there isn't exactly one. */
const replaceOnce = (code: string, pattern: RegExp, replacement: string, what: string) => {
	const matches = code.match(new RegExp(pattern.source, `${pattern.flags}g`)) ?? [];

	if (matches.length !== 1) {
		throw new Error(`Expected one ${what} in the generated schemas, found ${matches.length}.`);
	}

	return code.replace(pattern, replacement);
};

/** A revision's name as the spec declares it, `r` and its number: no other name is a revision. */
const REVISION_NAME = /^r(0|[1-9][0-9]*)$/;

/**
 * The number of the revision the spec names `name`, `r1` as 1, the one every crossing carries; a
 * name written any other way, as `r01` or `v1`, is refused, as no revision is named so.
 */
export const revisionNumber = (name: string): number => {
	const digits = REVISION_NAME.exec(name)?.[1];
	const revision = Number(digits);

	if (digits === undefined || !Number.isSafeInteger(revision)) {
		throw new Error(`The spec declares "${name}", which is not a revision of Connect's contract.`);
	}

	return revision;
};

/**
 * Writes the Effect schemas of each revision in `declared`, the revisions the spec declares in the
 * order it declares them, from the documents the compile left in `<root>/openapi`, and
 * `schemas.gen.ts`, naming the latest.
 */
export const generateSchemas = (root: string, declared: ReadonlyArray<string>) => {
	const output = join(root, "src/contract/generated");

	// An earlier compile's documents and schemas for revisions the spec no longer declares: nothing
	// writes them now, so they are no revision's, and go.
	for (const [folder, pattern] of [
		[join(root, "openapi"), /^openapi\.(.+)\.json$/],
		[output, /^schemas\.(r.+)\.gen\.ts$/],
	] as const) {
		for (const name of readdirSync(folder)) {
			const revision = pattern.exec(name)?.[1];

			if (revision !== undefined && !declared.includes(revision)) {
				rmSync(join(folder, name));
			}
		}
	}

	for (const revision of declared) {
		const source = `openapi/openapi.${revision}.json`;

		// oxlint-disable-next-line typescript/no-unsafe-assignment -- conflict: JSON.parse returns any, and what it parses is JSON
		const parsed: Schema.Json = JSON.parse(readFileSync(join(root, source), "utf8"));

		// SAFETY: the document is the OpenAPI document Connect's TypeSpec compiles to, whose components
		// hold every schema of the revision, as the generator takes its definitions.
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

		for (const [name, { member, type }] of Object.entries(GROWABLE)) {
			if (type !== undefined) {
				code = replaceOnce(
					code,
					new RegExp(`^(export type ${name} = .*)$`, "m"),
					`$1 | ${type}`,
					`type ${name}`,
				);
			}

			// An enum is written as one of its values and no other. It ends in a member that takes any text,
			// so it is read as the first that fits.
			const union = new RegExp(
				`^(export const ${name} = Schema\\.Union\\(\\[)([^\\]]*)(\\])(?:, \\{ mode: "oneOf" \\})?(\\))`,
				"m",
			);

			// A union of one member, which the spec emits as a reference to that member and the generator
			// writes as the member, suspended: written as the union it is, so it can grow too.
			const single = new RegExp(
				`^export const ${name} = Schema\\.suspend\\(\\(\\): Schema\\.Codec<\\w+> => (\\w+)\\)`,
				"m",
			);

			code = union.test(code)
				? replaceOnce(code, union, `$1$2, ${member}$3$4`, `union ${name}`)
				: replaceOnce(
						code,
						single,
						`export const ${name} = Schema.Union([$1, ${member}])`,
						`union ${name}`,
					);
		}

		const imports = [
			...new Set(
				Object.values(GROWABLE).flatMap(({ member, type = "" }) => {
					const typed = importedName(type);

					return [
						importedName(member) ?? member,
						...(typed === undefined ? [] : [`type ${typed}`]),
					];
				}),
			),
		].toSorted();

		writeFileSync(
			join(output, `schemas.${revision}.gen.ts`),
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

	const latest = declared.at(-1);

	if (latest === undefined) {
		throw new Error("The spec declares no revision of Connect's contract.");
	}

	// Each revision as its number, `r<n>` read as `n`, as every crossing names it (`REVISION_HEADER`),
	// the way Loopback's contract writes its own (`writeRevision`).
	const numbered = declared.map(revisionNumber);

	writeFileSync(
		join(output, "schemas.gen.ts"),
		[
			"// GENERATED by scripts/schemas.ts. DO NOT EDIT. Regenerate with: pnpm generate",
			"",
			"/** The contract's latest revision: the one this release writes. */",
			`export const REVISION = ${revisionNumber(latest)};`,
			"",
			"/** Every revision of the contract, oldest first. */",
			`export const REVISIONS = [${numbered.join(", ")}] as const;`,
			"",
			`export * from "./schemas.${latest}.gen.ts";`,
			"",
		].join("\n"),
	);
};

if (import.meta.main) {
	generateSchemas(join(import.meta.dirname, ".."), SPEC_VOCABULARIES.Revisions);
}
