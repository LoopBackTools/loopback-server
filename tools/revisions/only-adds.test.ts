import { describe, expect, it } from "vitest";
import { breaksIn } from "./only-adds.ts";
import type { Reading } from "./only-adds.ts";
import type { JsonObject } from "./json.ts";

/**
 * The rule itself, on documents of one route: what a later revision may do to an answer, to a request
 * and to a message that is both, and each thing it may not. Every contract's own test holds its
 * revisions to it (`revisions.test.ts` in packages/contract, packages/messages and packages/connect).
 */

const CLOSED = { unevaluatedProperties: { not: {} } };

const object = (properties: JsonObject, required: ReadonlyArray<string> = []): JsonObject => ({
	type: "object",
	required,
	properties,
	...CLOSED,
});

const TEXT = { type: "string" };
const NUMBER = { type: "integer", format: "int32" };

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const json = (schema: JsonObject) => ({ content: { "application/json": { schema } } });

/** What one route of a document declares, beside its messages. */
interface Route {
	readonly sent?: JsonObject;
	readonly answered?: JsonObject;
	readonly operation?: JsonObject;
	readonly response?: JsonObject;
	readonly more?: JsonObject;
}

const documentOf = (
	schemas: JsonObject,
	{ sent, answered, operation = {}, response = {}, more = {} }: Route,
): JsonObject => {
	const answer = answered === undefined ? response : { ...json(answered), ...response };
	const post = { responses: { "200": answer }, ...operation };

	const thing =
		sent === undefined ? post : { requestBody: { required: true, ...json(sent) }, ...post };

	return { paths: { "/thing": { post: thing }, ...more }, components: { schemas } };
};

/** A problem whose `code` is one of `values`, or any text `text` takes. */
const problemOf = (text: JsonObject, ...values: ReadonlyArray<string>) =>
	object({ code: { anyOf: [{ oneOf: values.map((value) => ({ const: value })) }, text] } });

/** A message that holds `inner` in a list and a map, and itself. */
const nested = (inner: JsonObject) =>
	object({
		list: { type: "array", items: inner },
		map: { type: "object", unevaluatedProperties: inner },
		again: ref("Thing"),
	});

/** A document whose one route is at `path`, by `method`. */
const routeAt = (path: string, method: string) => ({
	paths: { [path]: { [method]: { responses: {} } } },
});

/** A document with one message, which no route carries. */
const framesOf = (schema: JsonObject) => ({ components: { schemas: { Frame: schema } } });

/** The breaks between two shapes of one message, read by who `route` says reads it. */
const between =
	(route: Route, reading?: Reading) =>
	(older: JsonObject, latest: JsonObject, beside: JsonObject = {}) =>
		breaksIn(
			documentOf({ Thing: older, ...beside }, route),
			documentOf({ Thing: latest, ...beside }, route),
			reading,
		);

const answer = between({ answered: ref("Thing") });
const request = between({ sent: ref("Thing") });
const both = between({ sent: ref("Thing"), answered: ref("Thing") });

const IN = "POST /thing body application/json";
const OUT = "POST /thing 200 application/json";

const older = object({ id: TEXT, note: TEXT }, ["id"]);

describe("an answer", () => {
	it("may gain a field, one that is always there as well", () => {
		expect(answer(older, object({ id: TEXT, note: TEXT, at: TEXT }, ["id", "at"]))).toEqual([]);
	});

	it.each([
		["loses a field", object({ id: TEXT }, ["id"]), [`${OUT}.note is gone`]],
		["renames a field", object({ id: TEXT, remark: TEXT }, ["id"]), [`${OUT}.note is gone`]],
		[
			"changes a field's type",
			object({ id: NUMBER, note: TEXT }, ["id"]),
			[
				`${OUT}.id is never string any more`,
				`${OUT}.id may be integer, which an older reader doesn't know`,
			],
		],
		[
			"makes a required field optional",
			object({ id: TEXT, note: TEXT }),
			[`${OUT}.id may be left out of an answer, and never was before`],
		],
		[
			"makes an optional field required, which what is stored may lack",
			object({ id: TEXT, note: TEXT }, ["id", "note"]),
			[`${OUT}.note is required, and could be left out before`],
		],
		[
			"makes a field nullable, by a list of types",
			object({ id: { type: ["string", "null"] }, note: TEXT }, ["id"]),
			[`${OUT}.id may be null, which an older reader doesn't know`],
		],
		[
			"makes a field nullable, by a union",
			object({ id: { anyOf: [TEXT, { type: "null" }] }, note: TEXT }, ["id"]),
			[`${OUT}.id may be null, which an older reader doesn't know`],
		],
		[
			"changes how a field is written",
			object({ id: { type: "string", format: "date-time" }, note: TEXT }, ["id"]),
			[`${OUT}.id changes its \`format\` from none to "date-time"`],
		],
		[
			"lets through keys it doesn't name",
			{ ...older, unevaluatedProperties: true },
			[`${OUT} changes what it does with a key it doesn't name`],
		],
	])("breaks where it %s", (_, latest, breaks) => {
		expect(answer(older, latest)).toEqual(breaks);
	});

	it.each([
		["minLength", TEXT, 2, 1, 3],
		["maxLength", TEXT, 2, 3, 1],
		["minimum", NUMBER, 2, 1, 3],
		["maximum", NUMBER, 2, 3, 1],
		["exclusiveMinimum", NUMBER, 2, 1, 3],
		["exclusiveMaximum", NUMBER, 2, 3, 1],
		["minItems", { type: "array", items: TEXT }, 2, 1, 3],
		["maxItems", { type: "array", items: TEXT }, 2, 3, 1],
	])(
		"breaks where its `%s` goes either way, comes or goes",
		(keyword, schema, at, looser, tighter) => {
			const limited = (limit?: number) =>
				object({ id: limit === undefined ? schema : { ...schema, [keyword]: limit } });

			const says = (was: string, now: string) => [
				`${OUT}.id changes its \`${keyword}\` from ${was} to ${now}`,
			];

			expect(answer(limited(at), limited(at))).toEqual([]);
			expect(answer(limited(at), limited(looser))).toEqual(says(`${at}`, `${looser}`));
			expect(answer(limited(at), limited(tighter))).toEqual(says(`${at}`, `${tighter}`));
			expect(answer(limited(at), limited())).toEqual(says(`${at}`, "none"));
			expect(answer(limited(), limited(at))).toEqual(says("none", `${at}`));
		},
	);

	it.each([
		["const", { oneOf: [{ const: "a" }, { const: "b" }] }, { oneOf: [{ const: "a" }] }],
		["enum", { type: "string", enum: ["a", "b"] }, { type: "string", enum: ["a"] }],
	])("breaks where an enum written by `%s` gains a value, or loses one", (_, two, one) => {
		expect(answer(object({ id: one }), object({ id: two }))).toEqual([
			`${OUT}.id may be "b", which an older reader doesn't know`,
		]);
		expect(answer(object({ id: two }), object({ id: one }))).toEqual([
			`${OUT}.id is never "b" any more`,
		]);
	});

	it("may gain a value where its field takes any text, as a problem's code does, and not where that text has a limit", () => {
		expect(answer(problemOf(TEXT, "a"), problemOf(TEXT, "a", "b"))).toEqual([]);

		const short = { type: "string", maxLength: 1 };
		expect(answer(problemOf(short, "a"), problemOf(short, "a", "bb"))).toEqual([
			`${OUT}.code may be "bb", which an older reader doesn't know`,
		]);
	});

	describe("that is a union", () => {
		const kinds = {
			One: object({ kind: { const: "one" } }, ["kind"]),
			Two: object({ kind: { const: "two" } }, ["kind"]),
		};

		const one = { anyOf: [ref("One")] };
		const two = { anyOf: [ref("One"), ref("Two")] };
		const unsent = ["One", "Two"];
		const growing = between({ answered: ref("Thing") }, { growing: ["Thing"], unsent });
		const fixed = between({ answered: ref("Thing") }, { unsent });

		it("may gain a member where every reader takes one it doesn't know as unknown", () => {
			expect(growing(one, two, kinds)).toEqual([]);
		});

		it("breaks where it gains one and readers don't, or loses one", () => {
			expect(fixed(one, two, kinds)).toEqual([
				`${OUT} may be Two, which an older reader doesn't know`,
			]);
			expect(growing(two, one, kinds)).toEqual([`${OUT} is never Two any more`]);
		});

		it("breaks where a member of it does", () => {
			const changed = { ...kinds, Two: object({ kind: { const: "two" } }) };

			expect(
				breaksIn(
					documentOf({ Thing: two, ...kinds }, { answered: ref("Thing") }),
					documentOf({ Thing: two, ...changed }, { answered: ref("Thing") }),
				),
			).toEqual([`${OUT} (Two).kind may be left out of an answer, and never was before`]);
		});
	});

	it("is read through its lists, its maps and a message that holds itself", () => {
		expect(answer(nested(TEXT), nested(TEXT))).toEqual([]);
		expect(answer(nested({ ...TEXT, maxLength: 1 }), nested({ ...TEXT, maxLength: 2 }))).toEqual([
			`${OUT}.list[] changes its \`maxLength\` from 1 to 2`,
			`${OUT}.map[any] changes its \`maxLength\` from 1 to 2`,
		]);
	});
});

describe("a request", () => {
	it("may gain a field that can be left out, and need one less", () => {
		expect(request(older, object({ id: TEXT, note: TEXT, at: TEXT }))).toEqual([]);
	});

	it("may take another value, and any text where it took some", () => {
		const enumOf = (...values: ReadonlyArray<string>) =>
			object({ id: { type: "string", enum: values } });

		expect(request(enumOf("a"), enumOf("a", "b"))).toEqual([]);
		expect(request(enumOf("a"), object({ id: TEXT }))).toEqual([]);
		expect(request(older, object({ id: { type: ["string", "null"] }, note: TEXT }))).toEqual([]);
	});

	it.each([
		["loses a field", object({ id: TEXT }, ["id"]), [`${IN}.note is gone`]],
		[
			"needs a field it could be sent without",
			object({ id: TEXT, note: TEXT }, ["id", "note"]),
			[`${IN}.note is required, and could be left out before`],
		],
		[
			"needs a new field",
			object({ id: TEXT, note: TEXT, at: TEXT }, ["id", "at"]),
			[`${IN}.at is a new field a request must have`],
		],
		[
			"takes another type",
			object({ id: NUMBER, note: TEXT }, ["id"]),
			[`${IN}.id no longer takes string`],
		],
		[
			"takes fewer values",
			object({ id: { type: "string", enum: ["a"] }, note: TEXT }, ["id"]),
			[`${IN}.id no longer takes string`],
		],
		[
			"reads what is left out as something else",
			object({ id: { ...TEXT, default: "a" }, note: TEXT }, ["id"]),
			[`${IN}.id changes its default from none to "a"`],
		],
	])("breaks where it %s", (_, latest, breaks) => {
		expect(request(older, latest)).toEqual(breaks);
	});

	it("breaks where it refuses keys it let through, and not the other way", () => {
		const { unevaluatedProperties: _, ...open } = older;

		expect(request(open, older)).toEqual([`${IN} changes what it does with a key it doesn't name`]);
		expect(request(older, open)).toEqual([]);
	});

	it.each([
		["minLength", TEXT, 2, 1, 3],
		["maxLength", TEXT, 2, 3, 1],
		["minimum", NUMBER, 2, 1, 3],
		["maximum", NUMBER, 2, 3, 1],
		["exclusiveMinimum", NUMBER, 2, 1, 3],
		["exclusiveMaximum", NUMBER, 2, 3, 1],
		["minItems", { type: "array", items: TEXT }, 2, 1, 3],
		["maxItems", { type: "array", items: TEXT }, 2, 3, 1],
	])(
		"may loosen its `%s` or lose it, and breaks where it tightens or comes",
		(keyword, schema, at, looser, tighter) => {
			const limited = (limit?: number) =>
				object({ id: limit === undefined ? schema : { ...schema, [keyword]: limit } });

			expect(request(limited(at), limited(looser))).toEqual([]);
			expect(request(limited(at), limited())).toEqual([]);
			expect(request(limited(at), limited(tighter))).toEqual([
				`${IN}.id changes its \`${keyword}\` from ${at} to ${tighter}`,
			]);
			expect(request(limited(), limited(at))).toEqual([
				`${IN}.id changes its \`${keyword}\` from none to ${at}`,
			]);
		},
	);

	it.each(["pattern", "format"])(
		"may lose its `%s`, and breaks where it comes or changes",
		(keyword) => {
			const held = (by?: string) =>
				object({ id: by === undefined ? TEXT : { ...TEXT, [keyword]: by } });

			expect(request(held("a"), held())).toEqual([]);
			expect(request(held(), held("a"))).toEqual([
				`${IN}.id changes its \`${keyword}\` from none to "a"`,
			]);
			expect(request(held("a"), held("b"))).toEqual([
				`${IN}.id changes its \`${keyword}\` from "a" to "b"`,
			]);
		},
	);
});

describe("a message that is sent and read back", () => {
	it("may do only what both allow", () => {
		const text = (limit: number) => object({ id: { ...TEXT, maxLength: limit } });

		expect(both(older, object({ id: TEXT, note: TEXT, at: TEXT }, ["id"]))).toEqual([]);
		expect(both(text(1), text(2))).toEqual([`${OUT}.id changes its \`maxLength\` from 1 to 2`]);
		expect(both(older, object({ id: TEXT, note: TEXT, at: TEXT }, ["id", "at"]))).toEqual([
			`${IN}.at is a new field a request must have`,
		]);
	});
});

describe("a route", () => {
	const routed = (route: Route) => documentOf({ Thing: older }, route);
	const same: Route = { answered: ref("Thing") };

	const held = (list: ReadonlyArray<JsonObject>) =>
		routed({ ...same, operation: { parameters: list } });

	const secured = (...ways: ReadonlyArray<string>) =>
		routed({
			...same,
			operation: { security: ways.map((way) => ({ [way]: [] })) },
		});

	it("may be added, and gain a status it answers and a header", () => {
		expect(
			breaksIn(
				routed(same),
				routed({
					...same,
					more: { "/other": { get: { responses: {} } } },
					response: { headers: { Lasts: { schema: TEXT } } },
				}),
			),
		).toEqual([]);

		const status = (...codes: ReadonlyArray<string>) =>
			routed({
				operation: {
					responses: Object.fromEntries(codes.map((code) => [code, json(ref("Thing"))])),
				},
			});

		expect(breaksIn(status("200"), status("200", "409"))).toEqual([]);
		expect(breaksIn(status("200", "409"), status("200"))).toEqual(["POST /thing 409 is gone"]);
	});

	it("breaks where it goes, moves or changes its method", () => {
		expect(breaksIn(routeAt("/thing", "post"), routeAt("/other", "post"))).toEqual([
			"POST /thing is gone",
		]);
		expect(breaksIn(routeAt("/thing", "post"), routeAt("/thing", "put"))).toEqual([
			"POST /thing is gone",
		]);
	});

	it.each([
		["loses a parameter", [], ["POST /thing query q is gone"]],
		[
			"needs one it could be sent without",
			[{ in: "query", name: "q", required: true, schema: TEXT }],
			["POST /thing query q is required, and could be left out before"],
		],
		[
			"needs a new one",
			[
				{ in: "query", name: "q", schema: TEXT },
				{ in: "query", name: "r", required: true, schema: TEXT },
			],
			["POST /thing query r is a new parameter a request must have"],
		],
		[
			"takes fewer values of one",
			[{ in: "query", name: "q", schema: { ...TEXT, maxLength: 1 } }],
			["POST /thing query q changes its `maxLength` from none to 1"],
		],
	])("breaks where it %s", (_, parameters, breaks) => {
		expect(breaksIn(held([{ in: "query", name: "q", schema: TEXT }]), held(parameters))).toEqual(
			breaks,
		);
	});

	it("breaks where an answer loses a header, or a type, or gains a type", () => {
		const lasts = { headers: { Lasts: { required: true, schema: TEXT } } };

		expect(breaksIn(routed({ ...same, response: lasts }), routed(same))).toEqual([
			"POST /thing 200 Lasts is gone",
		]);

		const typed = (...types: ReadonlyArray<string>) =>
			routed({
				response: {
					content: Object.fromEntries(types.map((type) => [type, { schema: ref("Thing") }])),
				},
			});

		expect(breaksIn(typed("a/b", "c/d"), typed("a/b"))).toEqual(["POST /thing 200 c/d is gone"]);
		expect(breaksIn(typed("a/b"), typed("a/b", "c/d"))).toEqual([
			"POST /thing 200 c/d is a type an older reader never asked for",
		]);
	});

	it("breaks where it stops taking a credential", () => {
		expect(breaksIn(secured("Bearer"), secured("Bearer", "Key"))).toEqual([]);
		expect(breaksIn(secured("Bearer"), secured("Key"))).toEqual([
			"POST /thing no longer takes a credential it took",
		]);
	});

	it("breaks where it asks for a credential and needed none, and may stop asking for one", () => {
		const open = routed(same);
		const asks = ["POST /thing asks for a credential, and needed none before"];

		expect(breaksIn(open, secured("Bearer"))).toEqual(asks);
		expect(breaksIn(secured(), secured("Bearer"))).toEqual(asks);
		expect(breaksIn(secured("Bearer"), secured())).toEqual([]);
		expect(breaksIn(secured("Bearer"), open)).toEqual([]);
	});
});

describe("a message no route carries", () => {
	const grown = framesOf(object({ id: TEXT, note: TEXT, at: TEXT }, ["id", "at"]));

	it("is read by whom its package says", () => {
		expect(breaksIn(framesOf(older), grown, { answers: ["Frame"] })).toEqual([]);
		expect(breaksIn(framesOf(older), grown, { requests: ["Frame"] })).toEqual([
			"Frame.at is a new field a request must have",
		]);
	});

	it("fails where nobody says who reads it, where it goes, and where a name is of nothing", () => {
		expect(breaksIn(framesOf(older), grown)).toEqual([
			"Frame is read by no one this check knows: say who, or that it is never sent",
		]);
		expect(breaksIn(framesOf(older), grown, { unsent: ["Frame"] })).toEqual([]);
		expect(breaksIn(framesOf(older), {}, { answers: ["Frame"] })).toEqual(["Frame is gone"]);
		expect(breaksIn(framesOf(older), grown, { answers: ["Frame", "Fraem"] })).toEqual([
			"Fraem is in neither revision",
		]);
	});
});

describe("what it can't read", () => {
	it.each([
		[
			"a keyword it doesn't know",
			{ ...TEXT, multipleOf: 2 },
			"holds `multipleOf`, which this check can't read",
		],
		[
			"a limit beside a reference",
			{ ...ref("Thing"), maxLength: 2 },
			"holds `$ref` and `maxLength` at once, which this check can't read",
		],
		[
			"a schema that isn't there",
			ref("Nothing"),
			"names #/components/schemas/Nothing, which isn't there",
		],
	])("fails it: %s", (_, schema, what) => {
		const holding = object({ id: schema });

		expect(answer(holding, holding)).toEqual(
			expect.arrayContaining([
				`Thing, in the older revision, ${what}`,
				`Thing, in the latest, ${what}`,
			]),
		);
	});

	it("fails it in a parameter's own schema and in an operation as well", () => {
		const holding = documentOf(
			{},
			{
				operation: {
					parameters: [{ in: "query", name: "q", schema: { ...NUMBER, multipleOf: 2 } }],
					callbacks: {},
				},
			},
		);

		expect(breaksIn(holding, holding)).toEqual([
			"POST /thing holds `callbacks`, which this check can't read",
			"POST /thing query q, in the older revision, holds `multipleOf`, which this check can't read",
			"POST /thing query q, in the latest, holds `multipleOf`, which this check can't read",
		]);
	});

	it("fails it for the whole document, and beside its schemas", () => {
		const document = documentOf({}, {});

		expect(breaksIn(document, { ...document, security: [{ Bearer: [] }] })).toEqual([
			"the document holds `security`, which this check can't read",
		]);
		expect(breaksIn(document, { ...document, components: { schemas: {}, links: {} } })).toEqual([
			"the document's components holds `links`, which this check can't read",
		]);
	});

	it("passes over wording", () => {
		expect(
			answer(older, { ...older, description: "What it is.", title: "Thing", examples: [{}] }),
		).toEqual([]);
	});
});
