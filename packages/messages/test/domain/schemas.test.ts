import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Cause, Exit, Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { SPEC_VOCABULARIES } from "../../src/contract/index.ts";
import {
	EntriesFrame,
	Entry,
	LiveFrame,
	Page,
	REVISION,
	REVISIONS,
} from "../../src/contract/schema.ts";

/**
 * Readers decode Messages' contract with the generated schemas. Every revision's messages are
 * frozen as examples in `revisions/<revision>.examples.json`, and current code must read them all:
 * each decodes exactly at its own revision. The open revision's examples grow with it until it is
 * released. An entry of a kind from a newer revision decodes to an `unknown` entry rather than
 * failing what holds it. Loopback's contract holds its own examples the same way
 * (packages/contract/test/schemas.test.ts).
 */

const root = join(import.meta.dirname, "../..");

type Examples = Record<string, ReadonlyArray<unknown>>;

/** A schema in a revision's document, as far as these tests read one. */
interface JsonSchema {
	readonly $ref?: string;
	readonly type?: string;
	readonly anyOf?: ReadonlyArray<JsonSchema>;
	readonly oneOf?: ReadonlyArray<JsonSchema>;
}

/** Models declared only to be spread into others, never sent on their own. */
const BASES = new Set(["EntryCommon", "ClaimCommon"]);

const exampleRevisions = readdirSync(join(root, "revisions")).flatMap(
	(name) => /^(r\d+)\.examples\.json$/.exec(name)?.[1] ?? [],
);

const examplesOf = (revision: string): Examples => {
	const examples: Examples = JSON.parse(
		readFileSync(join(root, `revisions/${revision}.examples.json`), "utf8"),
	);

	return examples;
};

const schemasOf = (revision: string): Readonly<Record<string, JsonSchema>> => {
	const document: { readonly components: { readonly schemas: Record<string, JsonSchema> } } =
		JSON.parse(readFileSync(join(root, `openapi/openapi.${revision}.json`), "utf8"));

	return document.components.schemas;
};

/** Every place a decoded message says it was read as `unknown`, by path. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a value the walk recurses into, which is of any kind, as Object.values hands it on, and no declared type takes every one
const unknownsIn = <A>(value: A, path = "$"): Array<string> => {
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => unknownsIn(item, `${path}[${index}]`));
	}

	// Arrays are walked above, so what's left to walk is an object.
	if (!Predicate.isObject(value)) {
		return [];
	}

	const record = value;
	const here = record["kind"] === "unknown" ? [path] : [];

	return [
		...here,
		...Object.entries(record).flatMap(([key, inner]) => unknownsIn(inner, `${path}.${key}`)),
	];
};

/**
 * The schemas a union holds, by name, where `schema` is a union of schemas. A union of one member is
 * written as a reference to that member, as the spec emits it (`LiveFrame`, while it has one type).
 */
const membersOf = (schema: JsonSchema) => {
	const members = schema.anyOf ?? schema.oneOf ?? (schema.$ref === undefined ? [] : [schema]);
	const names = members.flatMap(({ $ref }) => $ref?.replace("#/components/schemas/", "") ?? []);

	return names.length > 0 && names.length === members.length ? names : [];
};

describe("the generated schemas", () => {
	it("are at the latest revision the spec declares", () => {
		// Each as its number, as every crossing names it: the spec's `r1` is revision 1.
		expect(`r${REVISION}`).toBe(SPEC_VOCABULARIES.Revisions.at(-1));
		expect(REVISIONS.map((revision) => `r${revision}`)).toEqual([...SPEC_VOCABULARIES.Revisions]);
	});

	it("have frozen examples for every revision", () => {
		expect(exampleRevisions.toSorted()).toEqual(
			REVISIONS.map((revision) => `r${revision}`).toSorted(),
		);
	});

	describe.each(exampleRevisions)("revision %s's examples", (revision) => {
		const examples = examplesOf(revision);
		const schemas = schemasOf(revision);

		it("each decode exactly, at their own revision, as what they are", async () => {
			const generated = await import(`../../src/contract/generated/schemas.${revision}.gen.ts`);

			const failures = Object.entries(examples).flatMap(([name, messages]) => {
				const schema: Schema.Codec<unknown> = generated[name];
				expect(schema, name).toBeDefined();
				// An empty list would hold the name to nothing.
				expect(messages.length, name).toBeGreaterThan(0);

				return messages.flatMap((message, index) => {
					const decoded = Schema.decodeUnknownExit(schema)(message, { onExcessProperty: "error" });

					// An example is what it says it is: one read as `unknown` was mistyped.
					return Exit.isSuccess(decoded)
						? unknownsIn(decoded.value).map((path) => `${name}[${index}]: unknown at ${path}`)
						: [`${name}[${index}]: ${Cause.pretty(decoded.cause)}`];
				});
			});

			expect(failures).toEqual([]);
		});

		it("hold every message the revision defines: each object or union, but the bases", () => {
			const members = new Set(Object.values(schemas).flatMap(membersOf));

			const messages = Object.entries(schemas).flatMap(([name, schema]) =>
				(schema.type === "object" || membersOf(schema).length > 0) &&
				!members.has(name) &&
				!BASES.has(name)
					? [name]
					: [],
			);

			expect(Object.keys(examples).toSorted()).toEqual(messages.toSorted());
		});

		it("hold every member of each union, as entries of every kind", async () => {
			const generated = await import(`../../src/contract/generated/schemas.${revision}.gen.ts`);

			const missing = Object.entries(examples).flatMap(([union, messages]) =>
				membersOf(schemas[union] ?? {}).flatMap((member) => {
					const schema: Schema.Codec<unknown> = generated[member];

					return messages.some((message) => Schema.is(schema)(message))
						? []
						: [`${union}: ${member}`];
				}),
			);

			expect(missing).toEqual([]);
		});
	});
});

/** An entry as revision r1 writes it. */
const reply = {
	kind: "reply",
	seq: 6,
	at: "2026-12-03T09:09:00.000Z",
	thread: "t3",
	author: "reviewer",
	person: { id: "user_1", name: "Ada" },
	text: "The lock is taken after the read.",
};

/** An entry of a kind a newer revision might add. */
const pinned = {
	kind: "pinned",
	seq: 15,
	at: "2026-12-03T09:30:00.000Z",
	thread: "t3",
	author: "reviewer",
};

describe("an entry from a newer revision", () => {
	it("of a kind this reader doesn't know reads as an unknown entry, keeping its seq and when", () => {
		expect(Schema.decodeUnknownSync(Entry)(pinned)).toEqual({
			kind: "unknown",
			was: "pinned",
			seq: 15,
			at: "2026-12-03T09:30:00.000Z",
		});
	});

	it("among others in a page or a frame leaves the others as they are", () => {
		const page = Schema.decodeUnknownSync(Page)({
			entries: [reply, pinned],
			threads: [],
			head: 15,
			more: false,
		});

		const frame = Schema.decodeUnknownSync(EntriesFrame)({
			type: "entries",
			entries: [reply, pinned],
			head: 15,
		});

		for (const { entries } of [page, frame]) {
			expect(entries[0]).toEqual(reply);
			expect(entries[1]).toMatchObject({ kind: "unknown", was: "pinned", seq: 15 });
		}
	});

	it("in a live frame is read as the socket reads its frames", () => {
		expect(
			Schema.decodeUnknownSync(LiveFrame)({ type: "entries", entries: [pinned], head: 15 }),
		).toEqual({
			type: "entries",
			entries: [{ kind: "unknown", was: "pinned", seq: 15, at: pinned.at }],
			head: 15,
		});
	});

	it("without what every entry carries still fails", () => {
		const { seq: _, ...unplaced } = pinned;
		const { kind: __, ...unnamed } = pinned;

		expect(Exit.isFailure(Schema.decodeUnknownExit(Entry)(unplaced))).toBe(true);
		expect(Exit.isFailure(Schema.decodeUnknownExit(Entry)(unnamed))).toBe(true);
	});
});

describe("a live frame from a newer revision", () => {
	it("of a type this reader doesn't know reads as an unknown frame, which a reader skips", () => {
		expect(Schema.decodeUnknownSync(LiveFrame)({ type: "presence", names: ["reviewer"] })).toEqual({
			type: "unknown",
			was: "presence",
		});
	});

	it("without its type still fails", () => {
		expect(Exit.isFailure(Schema.decodeUnknownExit(LiveFrame)({ entries: [], head: 0 }))).toBe(
			true,
		);
	});
});
