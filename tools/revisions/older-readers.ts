import { fullOf } from "./full.ts";
import type { Written } from "./full.ts";
import { isList, isObject, isText, objectAt } from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import type { Reading } from "./only-adds.ts";

/**
 * Whether one revision's readers take what another writes: an older client the latest's answers, and
 * the latest an older client's requests. `only-adds.ts` holds the documents to the rule; this holds the
 * readers built from them, whose way with a message they don't know is what the rule leans on. Each
 * contract's test hands in its own readers.
 */

/** A revision as it reads: its document, and its reader of each message, which throws at one it can't read. */
export interface Reader {
	readonly document: JsonObject;
	readonly readers: { readonly [message: string]: (message: Json) => Json };
}

/** The messages a part of a document names. */
const namedIn = (value: Json | undefined): ReadonlyArray<string> => {
	if (isList(value)) {
		return value.flatMap(namedIn);
	}

	if (!isObject(value)) {
		return [];
	}

	return Object.entries(value).flatMap(([key, inner]) =>
		key === "$ref" && isText(inner)
			? [inner.slice("#/components/schemas/".length)]
			: namedIn(inner),
	);
};

/** The messages `document` carries in its answers or its requests, and those its package says travel so. */
export const messagesOf = (
	document: JsonObject,
	way: "answers" | "requests",
	reading: Reading,
): ReadonlyArray<string> => {
	const operations = Object.values(objectAt(document, "paths"))
		.filter(isObject)
		.flatMap((item) => Object.values(item).filter(isObject));

	const carried = operations.flatMap((operation) =>
		namedIn(operation[way === "answers" ? "responses" : "requestBody"]),
	);

	return [...new Set([...carried, ...(reading[way] ?? [])])];
};

/** Every constant a document declares: the kinds, types and outcomes its readers know among them. */
const constantsOf = (value: Json): ReadonlyArray<Json> => {
	if (isList(value)) {
		return value.flatMap(constantsOf);
	}

	if (!isObject(value)) {
		return [];
	}

	return Object.entries(value).flatMap(([key, inner]) => {
		if (key === "const") {
			return [inner];
		}

		return key === "enum" && isList(inner) ? inner : constantsOf(inner);
	});
};

/** What says which member of a union a message is. */
const TAGS = ["kind", "type", "outcome"];

/** A part of a message a reader made `unknown`: where it is, and the tag it was sent with. */
interface Unknown {
	readonly at: string;
	readonly was: Json | undefined;
}

const unknownIn = (sent: Json, made: Json | undefined, at: string): ReadonlyArray<Unknown> => {
	if (isList(sent)) {
		return isList(made)
			? sent.flatMap((item, index) => unknownIn(item, made[index], `${at}[${index}]`))
			: [];
	}

	if (!isObject(sent) || !isObject(made)) {
		return [];
	}

	return [
		...TAGS.flatMap((tag) =>
			made[tag] === "unknown" && sent[tag] !== "unknown" ? [{ at, was: sent[tag] }] : [],
		),
		...Object.entries(sent).flatMap(([key, inner]) => unknownIn(inner, made[key], `${at}.${key}`)),
	];
};

/**
 * What goes wrong as `reader` reads every full message `writer`'s document can write of `names`: one it
 * can't read, and one it reads as unknown though its own revision has it.
 */
export const misread = (
	writer: JsonObject,
	names: ReadonlyArray<string>,
	reader: Reader,
	written: Written = {},
): ReadonlyArray<string> => {
	const known = new Set(constantsOf(reader.document));

	const wrong = names.flatMap((name) => {
		const read = reader.readers[name];
		const messages = fullOf(writer, name, written);

		if (read === undefined) {
			return [`${name} has no reader`];
		}

		if (messages.length === 0) {
			return [`${name} can't be written`];
		}

		return messages.flatMap((message) => {
			try {
				return unknownIn(message, read(message), name).flatMap(({ at, was }) =>
					was !== undefined && known.has(was)
						? [`${at} is read as unknown, and was ${JSON.stringify(was)}`]
						: [],
				);
			} catch (error) {
				return [`${name} can't be read: ${String(error).slice(0, 300)}`];
			}
		});
	});

	return [...new Set(wrong)];
};
