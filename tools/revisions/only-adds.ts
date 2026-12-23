/**
 * The rule that lets one server answer every client of a contract it still serves: a revision only
 * ever adds to the one before it (docs/versioned-messages.md, "A revision only adds"). `breaksIn`
 * reads two revisions' OpenAPI documents, an older one still served and the latest, and says every
 * place where the latest does more than add.
 *
 * What "adds" means depends on who reads a message, so each schema is read in the direction the
 * document uses it: as a request, by what a server that has moved on still takes from an older client;
 * as an answer, by what an older client still reads from that server; and as both where it is sent and
 * read back. It names only what may change, and refuses the rest: a keyword it doesn't know is a break
 * like any other, so a document that starts to use one can't pass unread.
 *
 * It reads shapes. That a field keeps its meaning, and that a request which replaces something leaves
 * alone what its sender has never heard of, no schema shows: those have tests of their own.
 *
 * Every contract of the line shares this, Loopback's, Messages' and Connect's: each one's revisions
 * test imports it. It imports nothing of the workspace's, as no package resolves from here.
 */

import { isList, isNumber, isObject, isText, listAt, objectAt } from "./json.ts";
import type { Json, JsonObject } from "./json.ts";

/** Who reads a message: the server a client sent it, or a client the server answered. */
type Direction = "answer" | "request";

/** What a document doesn't say of its messages, and its package does. */
export interface Reading {
	/** The messages that travel outside the paths, as a socket's frames do, by who reads them. */
	readonly answers?: ReadonlyArray<string>;
	readonly requests?: ReadonlyArray<string>;
	/**
	 * The unions and enums whose every served reader takes a member it doesn't know as unknown, so an
	 * answer's may gain one. One added here reads so only from the revision it was added at.
	 */
	readonly growing?: ReadonlyArray<string>;
	/** The schemas no message is made of, each a list or a base the spec writes for itself. */
	readonly unsent?: ReadonlyArray<string>;
}

/** Keywords that describe a message, and change nothing of what a reader must accept. */
const PROSE: ReadonlySet<string> = new Set([
	"description",
	"title",
	"summary",
	"example",
	"examples",
	"externalDocs",
]);

/** The limits a text, a list or a number has, by which way a looser one goes. */
const LEAST: ReadonlyArray<string> = ["minLength", "minItems", "minimum", "exclusiveMinimum"];
const MOST: ReadonlyArray<string> = ["maxLength", "maxItems", "maximum", "exclusiveMaximum"];

/** The limits no two of which can be told looser from tighter: a request may only lose one. */
const EXACT: ReadonlyArray<string> = ["pattern", "format"];

/** The keywords a schema may hold. Any other is a break, as this doesn't know what it changes. */
const KEYWORDS: ReadonlySet<string> = new Set([
	...PROSE,
	...LEAST,
	...MOST,
	...EXACT,
	"$ref",
	"anyOf",
	"oneOf",
	"type",
	"const",
	"enum",
	"default",
	"contentMediaType",
	"items",
	"properties",
	"required",
	"unevaluatedProperties",
	"additionalProperties",
]);

/** What a document may hold, and its components. Anything else there could change every route unseen. */
const DOCUMENT: ReadonlySet<string> = new Set([
	"openapi",
	"info",
	"tags",
	"servers",
	"paths",
	"components",
]);

const COMPONENTS: ReadonlySet<string> = new Set(["schemas", "securitySchemes"]);

/** The keywords an operation, a parameter, a body, an answer and its header may hold. */
const OPERATION: ReadonlySet<string> = new Set([
	"operationId",
	"summary",
	"description",
	"tags",
	"x-mcp-annotations",
	"parameters",
	"requestBody",
	"responses",
	"security",
]);

const PARAMETER: ReadonlySet<string> = new Set([
	"name",
	"in",
	"description",
	"required",
	"explode",
	"schema",
]);

const BODY: ReadonlySet<string> = new Set(["description", "required", "content"]);
const RESPONSE: ReadonlySet<string> = new Set(["description", "headers", "content"]);
const HEADER: ReadonlySet<string> = new Set(["description", "required", "schema"]);
const MEDIA: ReadonlySet<string> = new Set(["schema"]);

const METHODS: ReadonlySet<string> = new Set(["get", "put", "post", "delete", "patch"]);

const SCHEMAS = "#/components/schemas/";

/** A value as text two equal values share, whatever the order of their keys, without its prose. */
const textOf = (value: Json | undefined): string => {
	if (value === undefined) {
		return "none";
	}

	if (isList(value)) {
		return `[${value.map(textOf).join(",")}]`;
	}

	if (isObject(value)) {
		return `{${Object.keys(value)
			.filter((key) => !PROSE.has(key))
			.toSorted()
			.map((key) => `${JSON.stringify(key)}:${textOf(value[key])}`)
			.join(",")}}`;
	}

	return JSON.stringify(value);
};

/** The JSON type a constant is of, as a schema names it. */
const typeOf = (value: Json): string => {
	if (value === null) {
		return "null";
	}

	if (isText(value)) {
		return "string";
	}

	if (isNumber(value)) {
		return Number.isInteger(value) ? "integer" : "number";
	}

	if (isList(value)) {
		return "array";
	}

	return isObject(value) ? "object" : "boolean";
};

/** One thing a schema takes: a constant, or a value of one type within its limits. */
interface Member {
	/** What tells it from the schema's other members, and pairs it with its own in another revision. */
	readonly name: string;
	readonly schema: JsonObject;
	readonly type: string;
	/** The constant it is, where it is one. */
	readonly value: Json | undefined;
	/** Whether it came through a union that grows. */
	readonly grows: boolean;
}

/** A document, with what is read of it. */
interface Document {
	readonly schemas: JsonObject;
	readonly growing: ReadonlySet<string>;
}

const nameOf = (ref: string): string => (ref.startsWith(SCHEMAS) ? ref.slice(SCHEMAS.length) : ref);

/** The one constant a schema is, or none. */
const constantOf = (schema: Json | undefined): Json | undefined => {
	if (!isObject(schema)) {
		return undefined;
	}

	const only = listAt(schema, "enum");

	return schema["const"] ?? (only.length === 1 ? only[0] : undefined);
};

/** The credentials an operation takes, any one of them enough: none, where it can be called without. */
const credentialsOf = (operation: JsonObject): ReadonlyArray<string> => {
	const ways = listAt(operation, "security").map(textOf);

	return ways.includes("{}") ? [] : ways;
};

/** An operation's parameters, by where each is and its name. */
const keyed = (operation: JsonObject) =>
	new Map(
		listAt(operation, "parameters")
			.filter(isObject)
			.map((parameter) => [
				`${textOf(parameter["in"])} ${textOf(parameter["name"])}`.replaceAll('"', ""),
				parameter,
			]),
	);

/**
 * What tells an object no schema names from the others of its union: each field it must have that
 * holds one constant, as a room's frame has its `t`.
 */
const tellingOf = (schema: JsonObject): string => {
	const properties = objectAt(schema, "properties");

	const telling = listAt(schema, "required")
		.filter(isText)
		.toSorted()
		.flatMap((field) => {
			const value = constantOf(properties[field]);

			return value === undefined ? [] : [`${field}: ${JSON.stringify(value)}`];
		});

	return telling.length === 0 ? "object" : `{ ${telling.join(", ")} }`;
};

/** Everything a schema takes, its unions and enums opened, and its references followed. */
const membersOf = (
	document: Document,
	schema: JsonObject,
	named?: string,
	grows = false,
): ReadonlyArray<Member> => {
	const { $ref: ref } = schema;

	if (isText(ref)) {
		const name = nameOf(ref);
		const target = document.schemas[name];

		return isObject(target)
			? membersOf(document, target, name, grows || document.growing.has(name))
			: [{ name, schema: {}, type: "missing", value: undefined, grows }];
	}

	const union = [...listAt(schema, "anyOf"), ...listAt(schema, "oneOf")].filter(isObject);

	if (union.length > 0) {
		return union.flatMap((member) => membersOf(document, member, undefined, grows));
	}

	const constants = schema["const"] === undefined ? listAt(schema, "enum") : [schema["const"]];

	if (constants.length > 0) {
		return constants.map((value) => ({
			name: JSON.stringify(value),
			schema: {},
			type: typeOf(value),
			value,
			grows,
		}));
	}

	const { type: declared } = schema;
	const types = isList(declared) ? declared.filter(isText) : [isText(declared) ? declared : "any"];

	return types.map((type) => ({
		name: type === "object" ? (named ?? tellingOf(schema)) : type,
		schema,
		type,
		value: undefined,
		grows,
	}));
};

/** Whether a member takes every value of its type: no limit holds it. */
const isUnlimited = ({ schema, value }: Member) =>
	value === undefined &&
	[...LEAST, ...MOST, ...EXACT].every((keyword) => schema[keyword] === undefined);

/** Whether `taker` takes the constant `member` is, as a text takes any `code`. */
const takes = (taker: Member, member: Member) =>
	member.value !== undefined && taker.type === member.type && isUnlimited(taker);

/** What a schema says of the keys it doesn't name: refused, let through, or each held to a schema. */
const restOf = (schema: JsonObject): JsonObject | "refused" | "taken" => {
	const rest = schema["unevaluatedProperties"] ?? schema["additionalProperties"];

	if (rest === undefined || rest === true) {
		return "taken";
	}

	return isObject(rest) && textOf(rest) !== '{"not":{}}' ? rest : "refused";
};

/** Two members, one from each revision, that a message is read as. */
interface Pair {
	readonly older: Member;
	readonly latest: Member;
}

/** Each member's own in the other revision, and those left without one. */
const paired = (older: ReadonlyArray<Member>, latest: ReadonlyArray<Member>) => {
	const [one] = older;
	const [other] = latest;

	// One object in each is the same message, whatever each revision calls its schema.
	if (
		older.length === 1 &&
		latest.length === 1 &&
		one?.type === "object" &&
		other?.type === "object"
	) {
		return { pairs: [{ older: one, latest: other }], gone: [], added: [] };
	}

	const left = [...latest];
	const pairs: Array<Pair> = [];
	const gone: Array<Member> = [];

	for (const member of older) {
		const at = left.findIndex(({ name }) => name === member.name);
		const [match] = at === -1 ? [] : left.splice(at, 1);

		if (match === undefined) {
			gone.push(member);
		} else {
			pairs.push({ older: member, latest: match });
		}
	}

	return { pairs, gone, added: left };
};

/**
 * Every place where `latest` does more than add to `older`, each as where it is and what it does, in
 * the order the older document holds them: none where a client of `older` is served as before.
 */
export const breaksIn = (
	older: JsonObject,
	latest: JsonObject,
	{ answers = [], requests = [], growing = [], unsent = [] }: Reading = {},
): ReadonlyArray<string> => {
	const breaks = new Set<string>();
	/** The schemas read already, by both their names and who reads them: a schema may hold itself. */
	const read = new Set<string>();
	/** The older revision's schemas something reads. */
	const reached = new Set<string>();

	const documentOf = (document: JsonObject): Document => ({
		schemas: objectAt(objectAt(document, "components"), "schemas"),
		growing: new Set(growing),
	});

	const from = documentOf(older);
	const to = documentOf(latest);

	const say = (where: string, what: string) => {
		breaks.add(`${where} ${what}`);
	};

	/** Refuses a keyword of either revision's that this doesn't know. */
	const known = (
		where: string,
		keywords: ReadonlySet<string>,
		...values: ReadonlyArray<JsonObject>
	) => {
		for (const key of values.flatMap((value) => Object.keys(value))) {
			if (!keywords.has(key)) {
				say(where, `holds \`${key}\`, which this check can't read`);
			}
		}
	};

	/** Refuses what one schema holds that this would pass over unread. */
	const readable = (where: string, document: Document, schema: JsonObject) => {
		known(where, KEYWORDS, schema);

		if (isText(schema["$ref"]) && !(nameOf(schema["$ref"]) in document.schemas)) {
			say(where, `names ${schema["$ref"]}, which isn't there`);
		}

		// Beside a union, a reference or a constant, a limit would be passed over unread.
		const apart = ["$ref", "anyOf", "oneOf", "const", "enum"].filter((key) => key in schema);

		const beside = Object.keys(schema).filter(
			(key) => !PROSE.has(key) && key !== "type" && key !== "default" && !apart.includes(key),
		);

		if (apart.length > 1 || (apart.length === 1 && beside.length > 0)) {
			say(
				where,
				`holds ${[...apart, ...beside].map((key) => `\`${key}\``).join(" and ")} at once, which this check can't read`,
			);
		}
	};

	/** Every schema inside `schema`, itself among them, each once. */
	const within = (schema: JsonObject): ReadonlyArray<JsonObject> => {
		const rest = restOf(schema);

		return [
			schema,
			...[
				...listAt(schema, "anyOf"),
				...listAt(schema, "oneOf"),
				...Object.values(objectAt(schema, "properties")),
				...(isObject(schema["items"]) ? [schema["items"]] : []),
				...(isObject(rest) ? [rest] : []),
			]
				.filter(isObject)
				.flatMap(within),
		];
	};

	/** Refuses, anywhere in what a revision declares at `where`, what this would pass over unread. */
	const allReadable = (where: string, was: JsonObject, now: JsonObject) => {
		for (const [document, name, schema] of [
			[from, "the older revision", was],
			[to, "the latest", now],
		] as const) {
			for (const inner of within(schema)) {
				readable(`${where}, in ${name},`, document, inner);
			}
		}
	};

	const limits = (where: string, direction: Direction, { older: was, latest: now }: Pair) => {
		for (const keyword of [...LEAST, ...MOST, ...EXACT]) {
			const before = was.schema[keyword];
			const after = now.schema[keyword];

			if (textOf(before) === textOf(after)) {
				continue;
			}

			// A request's limit may go, and one that is a number may move the way that takes more.
			const looser =
				after === undefined ||
				(isNumber(before) &&
					isNumber(after) &&
					(LEAST.includes(keyword) ? after < before : MOST.includes(keyword) && after > before));

			if (direction === "answer" || !looser) {
				say(where, `changes its \`${keyword}\` from ${textOf(before)} to ${textOf(after)}`);
			}
		}

		const media = "contentMediaType";

		if (textOf(was.schema[media]) !== textOf(now.schema[media])) {
			say(where, `changes how it is written, its \`${media}\``);
		}
	};

	const fields = (where: string, direction: Direction, { older: was, latest: now }: Pair) => {
		const before = objectAt(was.schema, "properties");
		const after = objectAt(now.schema, "properties");
		const needed = new Set(listAt(was.schema, "required"));
		const needs = new Set(listAt(now.schema, "required"));

		for (const [field, schema] of Object.entries(before)) {
			const at = `${where}.${field}`;
			const next = after[field];

			if (!isObject(schema) || !isObject(next)) {
				say(at, "is gone");
				continue;
			}

			if (direction === "answer" && needed.has(field) && !needs.has(field)) {
				say(at, "may be left out of an answer, and never was before");
			}

			if (!needed.has(field) && needs.has(field)) {
				say(at, "is required, and could be left out before");
			}

			compare(at, direction, schema, next);
		}

		for (const field of Object.keys(after)) {
			if (!(field in before) && direction === "request" && needs.has(field)) {
				say(`${where}.${field}`, "is a new field a request must have");
			}
		}

		const rest = restOf(was.schema);
		const next = restOf(now.schema);

		if (isObject(rest) && isObject(next)) {
			compare(`${where}[any]`, direction, rest, next);
		} else if (rest !== next && !(direction === "request" && next === "taken")) {
			say(where, "changes what it does with a key it doesn't name");
		}
	};

	/** Holds one schema of the latest to the older revision's, as `direction` reads both. */
	function compare(where: string, direction: Direction, was: JsonObject, now: JsonObject): void {
		if (isText(was["$ref"]) && isText(now["$ref"])) {
			const once = `${direction} ${was["$ref"]} ${now["$ref"]}`;

			if (read.has(once)) {
				return;
			}

			read.add(once);
		}

		if (textOf(was["default"]) !== textOf(now["default"])) {
			say(where, `changes its default from ${textOf(was["default"])} to ${textOf(now["default"])}`);
		}

		const taken = membersOf(from, was);
		const { pairs, gone, added } = paired(taken, membersOf(to, now));

		for (const member of gone) {
			// A request that took a constant takes it still where it takes any value of its type.
			const still = [...pairs.map(({ latest: next }) => next), ...added].some((next) =>
				takes(next, member),
			);

			if (direction === "answer") {
				say(where, `is never ${member.name} any more`);
			} else if (!still) {
				say(where, `no longer takes ${member.name}`);
			}
		}

		for (const member of added) {
			const readAs = member.grows || taken.some((before) => takes(before, member));

			if (direction === "answer" && !readAs) {
				say(where, `may be ${member.name}, which an older reader doesn't know`);
			}
		}

		for (const pair of pairs) {
			const { type } = pair.older;
			const at = pairs.length === 1 && gone.length === 0 ? where : `${where} (${pair.older.name})`;

			if (pair.older.value === undefined) {
				limits(at, direction, pair);
			}

			if (type === "object") {
				fields(at, direction, pair);
			}

			if (type === "array") {
				compare(
					`${at}[]`,
					direction,
					objectAt(pair.older.schema, "items"),
					objectAt(pair.latest.schema, "items"),
				);
			}
		}
	}

	/** Holds a schema declared where it is used, beside an operation, in each revision. */
	const inline = (where: string, direction: Direction, was: JsonObject, now: JsonObject) => {
		const before = objectAt(was, "schema");
		const after = objectAt(now, "schema");

		allReadable(where, before, after);
		compare(where, direction, before, after);
	};

	const contents = (where: string, direction: Direction, was: JsonObject, now: JsonObject) => {
		const before = objectAt(was, "content");
		const after = objectAt(now, "content");

		for (const type of Object.keys(before)) {
			const at = `${where} ${type}`;
			const media = objectAt(before, type);
			const next = objectAt(after, type);

			if (!(type in after)) {
				say(at, "is gone");
				continue;
			}

			known(at, MEDIA, media, next);
			inline(at, direction, media, next);
		}

		for (const type of Object.keys(after)) {
			if (!(type in before) && direction === "answer") {
				say(`${where} ${type}`, "is a type an older reader never asked for");
			}
		}
	};

	const parameters = (where: string, was: JsonObject, now: JsonObject) => {
		const before = keyed(was);
		const after = keyed(now);

		for (const [name, parameter] of before) {
			const at = `${where} ${name}`;
			const next = after.get(name);

			if (next === undefined) {
				say(at, "is gone");
				continue;
			}

			known(at, PARAMETER, parameter, next);

			if (parameter["required"] !== true && next["required"] === true) {
				say(at, "is required, and could be left out before");
			}

			if (textOf(parameter["explode"]) !== textOf(next["explode"])) {
				say(at, "changes how it is written, its `explode`");
			}

			inline(at, "request", parameter, next);
		}

		for (const [name, parameter] of after) {
			if (!before.has(name) && parameter["required"] === true) {
				say(`${where} ${name}`, "is a new parameter a request must have");
			}
		}
	};

	const replies = (where: string, was: JsonObject, now: JsonObject) => {
		const before = objectAt(was, "responses");
		const after = objectAt(now, "responses");

		for (const status of Object.keys(before)) {
			const at = `${where} ${status}`;
			const answer = objectAt(before, status);
			const next = objectAt(after, status);

			if (!(status in after)) {
				say(at, "is gone");
				continue;
			}

			known(at, RESPONSE, answer, next);
			contents(at, "answer", answer, next);

			for (const header of Object.keys(objectAt(answer, "headers"))) {
				const named = `${at} ${header}`;
				const declared = objectAt(objectAt(answer, "headers"), header);
				const declares = objectAt(objectAt(next, "headers"), header);

				if (!(header in objectAt(next, "headers"))) {
					say(named, "is gone");
					continue;
				}

				known(named, HEADER, declared, declares);

				if (declared["required"] === true && declares["required"] !== true) {
					say(named, "may be left out of an answer, and never was before");
				}

				inline(named, "answer", declared, declares);
			}
		}
	};

	const operation = (where: string, was: JsonObject, now: JsonObject) => {
		known(where, OPERATION, was, now);
		parameters(where, was, now);

		const body = objectAt(was, "requestBody");
		const next = objectAt(now, "requestBody");

		known(`${where} body`, BODY, body, next);

		if (body["required"] !== true && next["required"] === true) {
			say(`${where} body`, "is required, and could be left out before");
		}

		contents(`${where} body`, "request", body, next);
		replies(where, was, now);

		const before = credentialsOf(was);
		const after = credentialsOf(now);

		if (after.length > 0 && before.length === 0) {
			say(where, "asks for a credential, and needed none before");
		} else if (after.length > 0 && !before.every((way) => after.includes(way))) {
			say(where, "no longer takes a credential it took");
		}
	};

	known("the document", DOCUMENT, older, latest);

	known(
		"the document's components",
		COMPONENTS,
		objectAt(older, "components"),
		objectAt(latest, "components"),
	);

	for (const name of new Set([...Object.keys(from.schemas), ...Object.keys(to.schemas)])) {
		allReadable(name, objectAt(from.schemas, name), objectAt(to.schemas, name));
	}

	const paths = objectAt(older, "paths");

	for (const path of Object.keys(paths)) {
		const was = objectAt(paths, path);
		const now = objectAt(objectAt(latest, "paths"), path);

		known(path, METHODS, was, now);

		for (const method of Object.keys(was)) {
			const where = `${method.toUpperCase()} ${path}`;

			if (method in now) {
				operation(where, objectAt(was, method), objectAt(now, method));
			} else {
				say(where, "is gone");
			}
		}
	}

	for (const [names, direction] of [
		[answers, "answer"],
		[requests, "request"],
	] as const) {
		for (const name of names) {
			reached.add(name);

			if (!(name in from.schemas)) {
				// One the latest is the first to have has no older reader.
				if (!(name in to.schemas)) {
					say(name, "is in neither revision");
				}
			} else if (name in to.schemas) {
				const $ref = `${SCHEMAS}${name}`;
				compare(name, direction, { $ref }, { $ref });
			} else {
				say(name, "is gone");
			}
		}
	}

	/** Marks every schema `value` names, and what each names in turn. */
	const reach = (value: Json): void => {
		if (isList(value)) {
			for (const inner of value) {
				reach(inner);
			}
		} else if (isObject(value)) {
			const { $ref: ref } = value;

			if (isText(ref) && !reached.has(nameOf(ref))) {
				reached.add(nameOf(ref));
				reach(from.schemas[nameOf(ref)] ?? null);
			}

			for (const inner of Object.values(value)) {
				reach(inner);
			}
		}
	};

	// Those said to be read outside the paths first, as each marks what it names.
	for (const name of [...answers, ...requests]) {
		reach(from.schemas[name] ?? null);
	}

	reach(paths);

	for (const name of Object.keys(from.schemas)) {
		if (!reached.has(name) && !unsent.includes(name)) {
			say(name, "is read by no one this check knows: say who, or that it is never sent");
		}
	}

	for (const key of ["servers", "securitySchemes"]) {
		const place = (document: JsonObject) =>
			key === "servers" ? document[key] : objectAt(document, "components")[key];

		if (textOf(place(older)) !== textOf(place(latest))) {
			say(key, "changes");
		}
	}

	return [...breaks];
};
