import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { OPENAPI_VERSIONS } from "../src/generated/document.gen.ts";
import {
	AgentEntry,
	Ask,
	AskChange,
	AskPage,
	Revised,
	REVISION,
	REVISIONS,
	ServerEvent,
	Snapshot,
} from "../src/schema.ts";

/**
 * Readers decode the contract with the generated schemas. Every revision's messages are frozen as
 * examples in `revisions/<n>.examples.json`, and current code must read them all: each decodes
 * exactly at its own revision. A message from a newer revision decodes to an `unknown` member
 * rather than failing what holds it.
 */

const root = join(import.meta.dirname, "..");

type Examples = Record<string, ReadonlyArray<unknown>>;

const exampleRevisions = readdirSync(join(root, "revisions"))
	.flatMap((name) => /^(\d+)\.examples\.json$/.exec(name)?.[1] ?? [])
	.map(Number);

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
	const here = ["kind", "type", "outcome"].some((tag) => record[tag] === "unknown") ? [path] : [];

	return [
		...here,
		...Object.entries(record).flatMap(([key, inner]) => unknownsIn(inner, `${path}.${key}`)),
	];
};

describe("the generated schemas", () => {
	it("are at the latest revision the spec declares", () => {
		expect(REVISION).toBe(Number(OPENAPI_VERSIONS.at(-1)));
		expect([...REVISIONS]).toEqual(OPENAPI_VERSIONS.map(Number));
	});

	it("have frozen examples for every revision", () => {
		expect(exampleRevisions.toSorted((a, b) => a - b)).toEqual([...REVISIONS]);
	});

	describe.each(exampleRevisions)("revision %s's examples", (revision) => {
		const examples: Examples = JSON.parse(
			readFileSync(join(root, `revisions/${revision}.examples.json`), "utf8"),
		);

		it("each decode exactly, at their own revision, as what they are", async () => {
			const generated = await import(`../src/generated/schemas.r${revision}.gen.ts`);

			for (const [name, messages] of Object.entries(examples)) {
				const schema: Schema.Codec<unknown> = generated[name];
				expect(schema, name).toBeDefined();

				for (const message of messages) {
					const decoded = Schema.decodeUnknownSync(schema)(message, { onExcessProperty: "error" });
					expect(unknownsIn(decoded), `${name}: ${JSON.stringify(message).slice(0, 80)}`).toEqual(
						[],
					);
				}
			}
		});
	});
});

/** What the owner of an ask may do with it: anything. */
const OWNS = { see: true, askBack: true, decide: true, dismiss: true, share: true };

const question = {
	kind: "question",
	id: "ask_1",
	status: "awaiting_human",
	version: 1,
	waiting: true,
	project: "loopback",
	raisedBy: { id: "ada" },
	owner: "ada",
	audience: { workspace: false, groups: [], canDecide: false },
	permissions: OWNS,
	prompt: { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] },
	thread: [],
	createdAt: "2026-10-30T09:00:00.000Z",
	updatedAt: "2026-10-30T09:01:00.000Z",
};

const review = {
	...question,
	kind: "review",
	plan: false,
	prompt: { title: "Copy", content: [{ type: "markdown", text: "Hello." }] },
};

/** An ask of each kind as it stood at `version`. */
const replaced = (version: number) => [
	{
		kind: "question",
		version,
		prompt: { questions: [{ question: "Ship it?" }] },
	},
	{
		kind: "review",
		version,
		prompt: { title: "Copy", content: [{ type: "markdown", text: "Hello." }] },
	},
	{ kind: "action", version, prompt: { title: "Add STRIPE_KEY" } },
	{ kind: "update", version, prompt: { title: "Deployed" } },
];

describe("what an agent's move replaced", () => {
	it("names a version of at least 1, as an ask's version is, and refuses 0 of every kind", () => {
		for (const stood of replaced(1)) {
			expect(Schema.decodeUnknownSync(Revised)(stood), stood.kind).toEqual(stood);
		}

		for (const stood of replaced(0)) {
			expect(() => Schema.decodeUnknownSync(Revised)(stood), stood.kind).toThrow();
			const move = { author: "agent", replaced: stood, at: "2026-10-30T09:02:00.000Z" };
			expect(() => Schema.decodeUnknownSync(AgentEntry)(move), stood.kind).toThrow();
		}
	});
});

/** Every ask id a reply's message names: its header's `(id)`, and a `Next:` line's `askId "id"`. */
const namedIn = (message: string): Array<string> =>
	[...message.matchAll(/\(([a-z0-9]+)\)[.:,]|askId "([a-z0-9]+)"/g)].map(
		(match) => match[1] ?? match[2] ?? "",
	);

describe("revision 4's examples", () => {
	/** Every id an ask or an upload is named by, anywhere in `value`: an ask's, `askId`, `uploadId`. */
	// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a value the walk recurses into, which is of any kind, as Object.values hands it on, and no declared type takes every one
	const idsIn = <A>(value: A): Array<string> => {
		if (Array.isArray(value)) {
			return value.flatMap(idsIn);
		}

		// Arrays are walked above, so what's left to walk is an object.
		if (!Predicate.isObject(value)) {
			return [];
		}

		const record = value;

		const own = Object.entries(record).flatMap(([key, field]) =>
			Predicate.isString(field) &&
			(key === "askId" || key === "uploadId" || (key === "id" && "kind" in record))
				? [field]
				: [],
		);

		return [...own, ...Object.values(record).flatMap(idsIn)];
	};

	it("name asks and uploads as revision 4 does: eight characters of lowercase base32", () => {
		const examples: {
			readonly AgentReply: ReadonlyArray<{ readonly message: string }>;
		} = JSON.parse(readFileSync(join(root, "revisions/4.examples.json"), "utf8"));

		const ids = [
			...idsIn(examples),
			...examples.AgentReply.flatMap((reply) => namedIn(reply.message)),
		];

		expect(ids.length).toBeGreaterThan(20);
		expect(ids.filter((id) => !/^[a-z2-7]{8}$/.test(id))).toEqual([]);
	});
});

describe("a change to an ask", () => {
	const examples: {
		readonly AskChange?: ReadonlyArray<{ readonly type: string }>;
	} = JSON.parse(readFileSync(join(root, "revisions/4.examples.json"), "utf8"));

	it("has an example of each type in revision 4, each reading as itself", () => {
		const changes = examples.AskChange ?? [];
		expect([...new Set(changes.map((change) => change.type))].toSorted()).toEqual([
			"answered",
			"asked_back",
			"closed",
			"opened",
			"replied",
			"revised",
			"shared",
			"unshared",
		]);

		for (const change of changes) {
			expect(
				Schema.decodeUnknownSync(AskChange)(change, { onExcessProperty: "error" }),
				change.type,
			).toEqual(change);
		}
	});

	it("of a type this reader doesn't know reads as an unknown change, keeping what every change carries", () => {
		const common = {
			id: "0f9c8a52-3b1e-4d7a-9c61-2e4b8f0d1a37",
			seq: 12,
			at: "2026-11-18T12:00:00.000Z",
			workspace: "acme",
			person: "user_1",
			askId: "rvw4plnm",
			actor: { id: "user_1", name: "Ada" },
		};

		expect(
			Schema.decodeUnknownSync(AskChange)({ ...common, type: "renamed", title: "Copy, again" }),
		).toEqual({ ...common, type: "unknown", was: "renamed" });
	});
});

describe("a message from a newer revision", () => {
	it("of a kind of ask this reader doesn't know reads as an unknown ask, keeping what it can show", () => {
		expect(
			Schema.decodeUnknownSync(Ask)({
				...question,
				kind: "poll",
				prompt: { choices: 3 },
				waitingUntil: "2026-10-30T09:11:00.000Z",
			}),
		).toEqual({
			kind: "unknown",
			was: "poll",
			id: "ask_1",
			status: "awaiting_human",
			waiting: true,
			waitingUntil: "2026-10-30T09:11:00.000Z",
			project: "loopback",
			raisedBy: { id: "ada" },
			owner: "ada",
			permissions: OWNS,
			createdAt: "2026-10-30T09:00:00.000Z",
			updatedAt: "2026-10-30T09:01:00.000Z",
		});
	});

	it("of a kind it doesn't know, without what it doesn't need, still reads as an unknown ask", () => {
		expect(
			Schema.decodeUnknownSync(Ask)({
				kind: "poll",
				id: "ask_9",
				status: "closed",
				owner: "ada",
				createdAt: "2026-10-30T09:00:00.000Z",
				updatedAt: "2026-10-30T09:00:00.000Z",
			}),
		).toEqual({
			kind: "unknown",
			was: "poll",
			id: "ask_9",
			status: "closed",
			waiting: false,
			owner: "ada",
			createdAt: "2026-10-30T09:00:00.000Z",
			updatedAt: "2026-10-30T09:00:00.000Z",
		});
	});

	it("of a kind it doesn't know keeps the reader's own snooze and archive, so a list can hide it", () => {
		expect(
			Schema.decodeUnknownSync(Ask)({
				...question,
				kind: "poll",
				status: "closed",
				closedAt: "2026-10-30T09:02:00.000Z",
				snoozedUntil: "2026-10-31T09:00:00.000Z",
				archivedAt: "2026-10-30T09:03:00.000Z",
			}),
		).toMatchObject({
			kind: "unknown",
			snoozedUntil: "2026-10-31T09:00:00.000Z",
			archivedAt: "2026-10-30T09:03:00.000Z",
		});
	});

	it("of a kind it doesn't know keeps what the reader may do with it, so only someone who may dismisses it", () => {
		const sharee = { see: true, askBack: true, decide: false, dismiss: false, share: false };
		expect(
			Schema.decodeUnknownSync(Ask)({ ...question, kind: "poll", permissions: sharee }),
		).toMatchObject({ kind: "unknown", permissions: sharee });
	});

	it("with a status this reader doesn't know reads as an unknown ask, closed so it asks nothing", () => {
		expect(Schema.decodeUnknownSync(Ask)({ ...question, status: "snoozed" })).toMatchObject({
			kind: "unknown",
			was: "question",
			status: "closed",
		});
	});

	it("with a block it doesn't know keeps the ask, and only that block is unknown", () => {
		const decoded = Schema.decodeUnknownSync(Ask)({
			...review,
			prompt: {
				title: "Copy",
				content: [
					{ type: "markdown", text: "Hi." },
					{ type: "chart", data: [1] },
				],
			},
		});

		expect(decoded).toMatchObject({
			kind: "review",
			prompt: {
				content: [
					{ type: "markdown", text: "Hi." },
					{ type: "unknown", was: "chart" },
				],
			},
		});
	});

	it("with a reply it doesn't know keeps the ask, and only that reply is unknown", () => {
		const decoded = Schema.decodeUnknownSync(Ask)({
			...review,
			thread: [
				{
					author: "human",
					reply: { outcome: "snoozed", until: "later" },
					at: "2026-10-30T09:02:00.000Z",
				},
			],
		});

		expect(decoded).toMatchObject({
			kind: "review",
			thread: [{ reply: { outcome: "unknown", was: "snoozed" } }],
		});
	});

	it("among others in a snapshot or a page leaves the others as they are", () => {
		const unknown = { ...question, id: "ask_2", kind: "poll" };
		expect(
			unknownsIn(Schema.decodeUnknownSync(Snapshot)({ open: [question, unknown], recent: [] })),
		).toEqual(["$.open[1]"]);
		expect(unknownsIn(Schema.decodeUnknownSync(AskPage)({ items: [unknown, review] }))).toEqual([
			"$.items[0]",
		]);
	});

	it("on the event socket, of a type it doesn't know, reads as an unknown frame", () => {
		expect(Schema.decodeUnknownSync(ServerEvent)({ type: "ask.deleted", id: "ask_1" })).toEqual({
			type: "unknown",
			was: "ask.deleted",
		});
	});

	it("with fields this reader doesn't know reads as what it knows, the rest dropped", () => {
		const decoded = Schema.decodeUnknownSync(Ask)({ ...question, priority: "high" });
		expect(decoded).toMatchObject({ kind: "question", id: "ask_1" });
		expect(decoded).not.toHaveProperty("priority");
	});
});

describe("an ask of revision 4", () => {
	it("names who raised it, who it is shared with and what its reader may do, or reads as none of its kinds", () => {
		expect(Schema.decodeUnknownSync(Ask)(question)).toMatchObject({ kind: "question" });

		for (const field of ["raisedBy", "audience", "permissions"] as const) {
			const { [field]: _, ...without } = question;
			expect(Schema.decodeUnknownSync(Ask)(without), field).toMatchObject({
				kind: "unknown",
				was: "question",
			});
		}
	});
});

describe("something that isn't a message", () => {
	it("still fails", () => {
		expect(() => Schema.decodeUnknownSync(Ask)({ nonsense: true })).toThrow();
		expect(() => Schema.decodeUnknownSync(ServerEvent)("ping")).toThrow();
	});
});
