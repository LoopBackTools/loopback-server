import { Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import type { Written } from "../../../tools/revisions/full.ts";
import { messagesOf, misread } from "../../../tools/revisions/older-readers.ts";
import type { Reader } from "../../../tools/revisions/older-readers.ts";
import { OLDEST_SERVED } from "../src/versions.ts";
import { emitted, frozen, later, latest, read, READING } from "./documents.ts";

/**
 * A client on an older revision reads what the latest writes, and the latest takes what that client
 * sends: every message, as full as its document lets it be, through the other revision's own readers
 * (tools/revisions/older-readers.ts). `test/revisions.test.ts` holds the documents to the rule these
 * readers live by (docs/versioned-messages.md, "A revision only adds").
 */

/** A text for each pattern the document has. */
const WRITTEN: Written = { [String.raw`^\S+(?:\s+\S+){0,2}$`]: "not on list" };

const asJson = Schema.decodeUnknownSync(Schema.Json);

/** A revision as its clients, or its server, read by it. */
const readerOf = async (revision: string, document: Schema.JsonObject): Promise<Reader> => {
	const generated: Readonly<Record<string, Schema.Codec<Schema.Json>>> = await import(
		`../src/generated/schemas.r${revision}.gen.ts`
	);

	const readers = Object.fromEntries(
		Object.entries(generated).map(([name, schema]) => [
			name,
			(message: Schema.Json) => asJson(Schema.decodeUnknownSync(schema)(message)),
		]),
	);

	return { document, readers };
};

describe.each(frozen.filter((revision) => Number(revision) >= OLDEST_SERVED))(
	"a client on revision %s, which is still served",
	(revision) => {
		const own = read(`revisions/${revision}.json`);
		let client: Reader = { document: own, readers: {} };

		beforeAll(async () => {
			client = await readerOf(revision, own);
		});

		const heard = messagesOf(own, "answers", READING);

		/** What it misreads of what `document` writes: of every answer it knows of, unless `names` says which. */
		const reading = (document: Schema.JsonObject, names = heard) =>
			misread(document, names, client, WRITTEN);

		it("reads every message the latest can write, with nothing unknown that it knows", () => {
			expect(heard.length).toBeGreaterThan(20);
			expect(reading(latest())).toEqual([]);
		});

		it("sends no request the latest doesn't take", async () => {
			const sent = messagesOf(own, "requests", READING);
			expect(sent.length).toBeGreaterThan(10);

			const server = await readerOf(emitted.at(-1) ?? "", latest());
			expect(misread(own, sent, server, WRITTEN)).toEqual([]);
		});

		it("reads one that has grown a field, and a new kind of ask as unknown", () => {
			const grown = later((schemas) => {
				const { QuestionAsk, Ask } = schemas;

				if (QuestionAsk === undefined) {
					throw new Error("The contract has no questions.");
				}

				const poll = structuredClone(QuestionAsk);
				poll.properties["kind"] = { type: "string", enum: ["poll"] };
				schemas["PollAsk"] = poll;
				Ask?.anyOf.push({ $ref: "#/components/schemas/PollAsk" });
				QuestionAsk.properties["mood"] = { type: "string" };
				QuestionAsk.required.push("mood");
			});

			expect(reading(grown)).toEqual([]);
		});

		// Each is what an installed app goes wrong at: the ask is filed as closed, or left out, and a live
		// message it can't read stops its feed. The rule is refused each of them too.
		it.each<[string, Parameters<typeof later>[0]]>([
			[
				"an ask in a status it doesn't know",
				({ AskStatus }) => AskStatus?.oneOf.push({ const: "paused" }),
			],
			["an ask without its id", ({ QuestionAsk }) => delete QuestionAsk?.properties["id"]],
			["an ask without its owner", ({ ReviewAsk }) => delete ReviewAsk?.properties["owner"]],
			[
				"an ask whose status is no text",
				({ UpdateAsk }) => {
					(UpdateAsk?.properties ?? {})["status"] = { type: "integer", format: "int32" };
				},
			],
			[
				"an ask whose time is a number",
				({ ActionAsk }) => {
					(ActionAsk?.properties ?? {})["updatedAt"] = { type: "integer", format: "int64" };
				},
			],
			[
				"a live message of a type it knows, without what it reads of it",
				({ SnapshotEvent }) => delete SnapshotEvent?.properties["snapshot"],
			],
		])("misreads %s, so no later revision may write one", (_, change) => {
			expect(reading(later(change), ["ServerEvent"])).not.toEqual([]);
		});
	},
);
