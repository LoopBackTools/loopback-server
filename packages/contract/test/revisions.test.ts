import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { isText, objectAt } from "../../../tools/revisions/json.ts";
import { breaksIn } from "../../../tools/revisions/only-adds.ts";
import type { Reading } from "../../../tools/revisions/only-adds.ts";
import { OPEN_REVISION } from "../scripts/open-revision.ts";
import { roomFrames } from "../scripts/room-frames.ts";
import { OPENAPI_VERSIONS } from "../src/generated/document.gen.ts";
import { MAX_EDIT_INSERT_BYTES, MAX_FRAME_BYTES } from "../src/room.ts";
import { OLDEST_SERVED } from "../src/versions.ts";
import {
	emitted,
	frozen,
	isJsonObject,
	later,
	latest,
	read,
	READING,
	revisionsIn,
	root,
} from "./documents.ts";
import type { Changing } from "./documents.ts";

/**
 * The contract can't change shape without a new revision. Every revision the spec declares is frozen
 * in `revisions/`, and the spec must go on emitting each one unchanged: changing a message without
 * declaring a revision changes the latest one, and editing a shipped revision changes an older one.
 * Wording is free to change: descriptions, titles, summaries and examples are not shape.
 */

/** Keys that describe a message without changing what a reader must accept. */
const PROSE = new Set(["description", "title", "summary", "example", "examples", "externalDocs"]);

/**
 * A document's outline: its paths and schemas, without prose. The revision list itself is left out:
 * declaring a revision adds to it in every document, older ones included.
 */
const outlineOf = (document: {
	readonly paths?: Schema.Json;
	readonly components?: { readonly schemas?: Schema.JsonObject };
}) => {
	const strip = (value: Schema.Json): Schema.Json => {
		if (Array.isArray(value)) {
			return value.map(strip);
		}

		if (!isJsonObject(value)) {
			return value;
		}

		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => !PROSE.has(key))
				.map(([key, inner]) => [key, strip(inner)]),
		);
	};

	const { Revisions: _, ...schemas } = document.components?.schemas ?? {};

	return {
		paths: document.paths === undefined ? undefined : strip(document.paths),
		schemas: strip(schemas),
	};
};

/** The contract's first revision: three from before launch went before it, and nothing reads them. */
const FIRST = 4;

describe("the contract's revisions", () => {
	it(`count up from the first, ${FIRST}, in the order the spec declares them`, () => {
		expect([...OPENAPI_VERSIONS]).toEqual(
			OPENAPI_VERSIONS.map((_, index) => String(FIRST + index)),
		);
		expect(emitted).toEqual([...OPENAPI_VERSIONS]);
	});

	it("are each frozen but the one being built, which is the latest", () => {
		expect(frozen).toEqual(emitted.filter((revision) => revision !== String(OPEN_REVISION)));
		expect(OPEN_REVISION === undefined || String(OPEN_REVISION) === emitted.at(-1)).toBe(true);
	});

	it.each(frozen)("still emit revision %s exactly as it was frozen", (revision) => {
		expect(outlineOf(read(`openapi/openapi.${revision}.json`))).toEqual(
			outlineOf(read(`revisions/${revision}.json`)),
		);
	});

	it("publish the latest as the package's OpenAPI document", () => {
		const manifest: {
			exports: Schema.JsonObject;
			publishConfig: { exports: Schema.JsonObject };
		} = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

		const document = `./openapi/openapi.${emitted.at(-1)}.json`;
		expect(manifest.exports["./openapi.json"]).toBe(document);
		expect(manifest.publishConfig.exports["./openapi.json"]).toBe(document);
	});
});

describe("a later revision", () => {
	it.each(frozen.filter((revision) => Number(revision) >= OLDEST_SERVED))(
		"only adds to revision %s, which is still served",
		(revision) => {
			expect(breaksIn(read(`revisions/${revision}.json`), latest(), READING)).toEqual([]);
		},
	);

	it("is held to the oldest one served, which is frozen", () => {
		expect(frozen).toContain(String(OLDEST_SERVED));
	});

	it("only adds as revision 6 did to 5, though 5 is served no more", () => {
		expect(breaksIn(read("revisions/5.json"), read("revisions/6.json"), READING)).toEqual([]);
	});

	it("may gain a kind of ask, a field that can be left out, and a frame", () => {
		const grown = later((schemas) => {
			const { QuestionAsk, QuestionInput, AskEvent, Ask, ServerEvent } = schemas;

			if (QuestionAsk === undefined || AskEvent === undefined) {
				throw new Error("The contract has no such messages.");
			}

			QuestionAsk.properties["mood"] = { type: "string" };
			QuestionAsk.required.push("mood");
			(QuestionInput?.properties ?? {})["mood"] = { type: "string" };
			schemas["PollAsk"] = QuestionAsk;
			Ask?.anyOf.push({ $ref: "#/components/schemas/PollAsk" });
			schemas["PollEvent"] = AskEvent;
			ServerEvent?.anyOf.push({ $ref: "#/components/schemas/PollEvent" });
		});

		expect(breaksIn(latest(), grown, READING)).toEqual([]);
	});

	// What an installed app goes wrong at without a word: an ask in a status it doesn't know is filed as
	// closed, one whose own fields it can't read is left out, and a frame it can't read stops its feed.
	it.each<[string, (schemas: Record<string, Changing>) => void, string]>([
		[
			"a status an older reader doesn't know",
			({ AskStatus }) => AskStatus?.oneOf.push({ const: "paused" }),
			'.status may be "paused", which an older reader doesn\'t know',
		],
		[
			"an ask without its id",
			({ QuestionAsk }) => delete QuestionAsk?.properties["id"],
			"(QuestionAsk).id is gone",
		],
		[
			"an ask that may lack its owner",
			({ QuestionAsk }) => QuestionAsk?.required.splice(QuestionAsk.required.indexOf("owner"), 1),
			"(QuestionAsk).owner may be left out of an answer, and never was before",
		],
		[
			"an ask whose time is written another way",
			({ QuestionAsk }) => {
				(QuestionAsk?.properties ?? {})["updatedAt"] = { type: "integer", format: "int64" };
			},
			"(QuestionAsk).updatedAt is never string any more",
		],
		[
			"a frame of a type it knows, without what it reads of it",
			({ SnapshotEvent }) => delete SnapshotEvent?.properties["snapshot"],
			"(SnapshotEvent).snapshot is gone",
		],
		[
			"an agent's request that needs a new field",
			({ QuestionInput }) => {
				(QuestionInput?.properties ?? {})["mood"] = { type: "string" };
				QuestionInput?.required.push("mood");
			},
			".mood is a new field a request must have",
		],
	])("is refused with %s", (_, change, what) => {
		expect(breaksIn(latest(), later(change), READING)).toEqual(
			expect.arrayContaining([expect.stringContaining(what)]),
		);
	});
});

/**
 * The routes whose request replaces the whole of something, and for each field a later revision than
 * the oldest served has added to one, the test that shows a request without it leaves it as it was. An
 * older client sends none of them, and must not erase what it has never heard of; no schema shows that.
 */
const REPLACING = {
	"PUT /asks/{id}/audience": {},
	"PUT /groups/{id}": {},
	"PUT /groups/{id}/members": {},
} satisfies Readonly<Record<string, Readonly<Record<string, string>>>>;

/** What else is put, and replaces nothing: a call of an agent's, made again under its own key, or bytes. */
const PUT_ONCE = /^PUT \/(?:agent|uploads)\//u;

/** The fields the body of `route` has in `document`, by name. */
const fieldsOf = (document: Schema.JsonObject, route: string): ReadonlyArray<string> => {
	const [method = "", path = ""] = route.split(" ");
	const operation = objectAt(objectAt(objectAt(document, "paths"), path), method.toLowerCase());
	const content = objectAt(objectAt(operation, "requestBody"), "content");
	const { $ref: ref } = objectAt(objectAt(content, "application/json"), "schema");
	const schemas = objectAt(objectAt(document, "components"), "schemas");

	return isText(ref)
		? Object.keys(objectAt(objectAt(schemas, ref.split("/").at(-1) ?? ""), "properties"))
		: [];
};

/** The fields `document` has added to a replacing request since the oldest revision served, with no test named. */
const untested = (document: Schema.JsonObject): ReadonlyArray<string> => {
	const oldest = read(`revisions/${OLDEST_SERVED}.json`);

	return Object.entries(REPLACING).flatMap(([route, tested]) => {
		const before = fieldsOf(oldest, route);
		expect(before.length, route).toBeGreaterThan(0);

		return fieldsOf(document, route).flatMap((field) =>
			before.includes(field) || field in tested ? [] : [`${route} ${field}`],
		);
	});
};

describe("a request that replaces what is there", () => {
	it("is one of those listed", () => {
		const { paths } = latest();

		const put = Object.entries(isJsonObject(paths) ? paths : {}).flatMap(([path, item]) =>
			isJsonObject(item) && "put" in item ? [`PUT ${path}`] : [],
		);

		expect(put.filter((route) => !PUT_ONCE.test(route)).toSorted()).toEqual(
			Object.keys(REPLACING).toSorted(),
		);
	});

	it("has a test for each field added since the oldest revision served", () => {
		expect(untested(latest())).toEqual([]);
	});

	it("fails with a field added and no test of it", () => {
		const grown = later(({ GroupInput }) => {
			if (GroupInput !== undefined) {
				GroupInput.properties["colour"] = { type: "string" };
			}
		});

		expect(untested(grown)).toEqual(["PUT /groups/{id} colour"]);
	});
});

/** The room's frames as this code reads and writes them, open to change. */
const frames = (change: (schemas: { client: Frame; server: Frame }) => void = () => undefined) => {
	// Read back from text, as a frozen one is.
	const written = JSON.stringify(roomFrames());

	const document: Schema.JsonObject & {
		components: { schemas: { ClientFrame: Frame; ServerFrame: Frame } };
	} = JSON.parse(written);

	const { ClientFrame, ServerFrame } = document.components.schemas;
	change({ client: ClientFrame, server: ServerFrame });

	return document;
};

/** Either way's frames: a union of each. */
interface Frame {
	anyOf: Array<Changing>;
}

/** The one of `frame`'s that holds `t`, by its place among those that do. */
const framed = ({ anyOf }: Frame, t: string): Changing => {
	const found = anyOf.find(({ properties }) => JSON.stringify(properties["t"])?.includes(`"${t}"`));

	if (found === undefined) {
		throw new Error(`The room has no ${t}.`);
	}

	return found;
};

/**
 * Who reads the room's frames: the room what a page sends, and a page what the room does, letting go of
 * a frame it doesn't know (`decodeServerFrame`).
 */
const ROOM: Reading = {
	answers: ["ServerFrame"],
	requests: ["ClientFrame"],
	growing: ["ServerFrame"],
};

/**
 * The room a thread is edited in speaks frames of its own, outside the document, to pages on every
 * revision still served: each revision's are frozen with it, and a later one's only add to them.
 */
describe("a room's frames", () => {
	const served = frozen.filter((revision) => Number(revision) >= OLDEST_SERVED);

	it("are frozen with each revision that is served", () => {
		expect(
			revisionsIn("revisions", /^(\d+)\.room\.json$/).filter(
				(revision) => Number(revision) >= OLDEST_SERVED,
			),
		).toEqual(served);
	});

	it.each(served)("only add to revision %s's", (revision) => {
		expect(breaksIn(read(`revisions/${revision}.room.json`), frames(), ROOM)).toEqual([]);
	});

	it.skipIf(OPEN_REVISION !== undefined)(
		"are the latest revision's as it was frozen, until another is being built",
		() => {
			expect(frames()).toEqual(read(`revisions/${frozen.at(-1)}.room.json`));
		},
	);

	it("may gain a frame either way, and a field that can be left out", () => {
		const grown = frames(({ client, server }) => {
			for (const way of [client, server]) {
				way.anyOf.unshift({
					...framed(way, "select"),
					properties: { v: { type: "number", enum: [1] }, t: { type: "string", enum: ["wave"] } },
					required: ["v", "t"],
				});
			}

			framed(client, "edit").properties["mood"] = { type: "string" };
			framed(server, "peers").properties["mood"] = { type: "string" };
			framed(server, "peers").required.push("mood");
		});

		expect(breaksIn(frames(), grown, ROOM)).toEqual([]);
	});

	it.each<[string, Parameters<typeof frames>[0], string]>([
		[
			"an edit that needs a new field",
			({ client }) => {
				framed(client, "edit").properties["mood"] = { type: "string" };
				framed(client, "edit").required.push("mood");
			},
			".mood is a new field a request must have",
		],
		[
			"a selection of fewer targets",
			({ client }) => {
				framed(client, "select").properties["targets"] = { type: "array", maxItems: 1 };
			},
			".targets changes its `maxItems` from 200 to 1",
		],
		[
			"a refusal for a reason an older page doesn't know",
			({ server }) => {
				framed(server, "refused").properties["reason"] = {
					type: "string",
					enum: ["cannot-edit", "behind", "stale", "too-large", "invalid", "asleep"],
				};
			},
			'.reason may be "asleep", which an older reader doesn\'t know',
		],
		[
			"no source",
			({ server }) => {
				server.anyOf.splice(server.anyOf.indexOf(framed(server, "source")), 1);
			},
			'is never { t: "source", v: 1 } any more',
		],
	])("are refused with %s", (_, change, what) => {
		expect(breaksIn(frames(), frames(change), ROOM)).toEqual(
			expect.arrayContaining([expect.stringContaining(what)]),
		);
	});

	// No schema shows a limit in bytes. A page holds an edit to the ones its revision had, and a room that
	// takes less would refuse what an older page sends.
	it("may be as many bytes as they were", () => {
		expect({ MAX_FRAME_BYTES, MAX_EDIT_INSERT_BYTES }).toEqual({
			MAX_FRAME_BYTES: 65_536,
			MAX_EDIT_INSERT_BYTES: 32_768,
		});
	});
});
