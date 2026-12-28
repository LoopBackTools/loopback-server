import type { QuestionInput } from "@loopbacktools/contract";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Predicate } from "effect";
import { describe, expect, it, vi } from "vitest";
import { pictureKey } from "../../src/core/pictures.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { CORE_CALLS, REPEATABLE_CALLS } from "../../src/rpc/index.ts";
import type { Caller, CoreCalls, FileAnswer, PictureHolder } from "../../src/rpc/index.ts";
import { issuedUpload, ok } from "./answered.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { heldAt, holdWorkspace, releaseWorkspace } from "./clock.ts";
import { drain, personStub, workspaceStub } from "./stores.ts";

/**
 * The calls the core says are safe to make again (`REPEATABLE_CALLS`), each made twice with the same
 * arguments through the binding, as a router that never heard the first answer makes it again: the
 * second answers as the first did, and changes no row the first left in the workspace's store or
 * either person's. The stores' clock moves a second on between the two, so a second run that writes
 * its time again shows. Beside them, the calls a router might take for safe that the core doesn't
 * list, each made twice to show what its second run changes.
 */

/** The people of each workspace a case makes: Ada, whose calls they are, and Ben, who shares an ask. */
const PEOPLE = ["ada", "ben"] as const;

/** A store, as `runInDurableObject` takes it. */
type Stub = DurableObjectStub<Rpc.DurableObjectBranded | undefined>;

/** A value a store's row holds: a blob is read as its bytes, which an equality can compare. */
const cellOf = (value: SqlStorageValue) =>
	Predicate.isString(value) || Predicate.isNumber(value) || value === null
		? value
		: [...new Uint8Array(value)];

/**
 * Every row of a store, by table, in each table's order. SQLite's own tables and the platform's are
 * left out, and so is the record of the store's migrations, which no call writes: a store reached
 * after its erasure, as this read reaches it, runs them again, stamped by SQLite's clock.
 */
const rowsOf = (stub: Stub) =>
	runInDurableObject(stub, (_object, state) => {
		const { sql } = state.storage;

		const tables = sql
			.exec<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table'
					AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 4) <> '_cf_'
					AND name <> 'effect_sql_migrations'
				ORDER BY name`,
			)
			.toArray();

		return Object.fromEntries(
			tables.map(({ name }) => [
				name,
				sql
					.exec(`SELECT * FROM "${name}"`)
					.toArray()
					.map((row) =>
						Object.fromEntries(Object.entries(row).map(([key, value]) => [key, cellOf(value)])),
					),
			]),
		);
	});

/** Every row of a workspace's stores: its own and each of its people's. */
const rowsIn = async (space: string) => ({
	workspace: await rowsOf(workspaceStub(space)),
	ada: await rowsOf(personStub(space, "ada")),
	ben: await rowsOf(personStub(space, "ben")),
});

type Rows = Awaited<ReturnType<typeof rowsIn>>;

/** The rows once ada has been removed again: each removal its host doesn't number takes the next number. */
const removedAgain = (rows: Rows): Rows => ({
	...rows,
	workspace: {
		...rows.workspace,
		departures: [{ person: "ada", epoch: 2, away: 0 }],
		removal_numbers: [{ id: 1, last: 2 }],
	},
});

/** Sends on whatever each person's store has queued for the workspace's, so no row is mid-move as they're read. */
const settle = async (space: string) => {
	for (const person of PEOPLE) {
		// oxlint-disable-next-line no-await-in-loop -- each store's relay is drained once the one before it has been, as the workspace's store takes one batch at a time
		await drain(personStub(space, person), "relay");
	}
};

/** What a call answers, with a file's body read as its bytes, which an equality can compare. */
type Answered =
	| Exclude<Awaited<ReturnType<CoreCalls[keyof CoreCalls]>>, FileAnswer>
	| (Omit<FileAnswer, "body"> & { readonly body: ReadonlyArray<number> });

/** One way of making a call twice: what it is, and the call, on a fresh workspace it sets up first. */
interface Twice {
	readonly of: string;
	readonly given: (space: string) => Promise<() => Promise<Answered>>;
	/** The rows as a second run of a repeatable call leaves them, where it counts itself: as they were, otherwise. */
	readonly counted?: (rows: Rows) => Rows;
}

/**
 * What making a case's call twice comes to: what each made answered, and every row once the first
 * had run and again once the second had. The workspace's stores are held at one moment, and a second
 * later for the second call.
 */
const madeTwice = async ({ given }: Twice) => {
	const space = crypto.randomUUID();
	holdWorkspace(space, Date.now());

	try {
		const call = await given(space);
		const first = await call();
		await settle(space);
		const once = await rowsIn(space);
		holdWorkspace(space, heldAt(space) + 1000);
		const second = await call();
		await settle(space);

		return { first, second, once, again: await rowsIn(space) };
	} finally {
		releaseWorkspace(space);
	}
};

const question = (words: string): QuestionInput => ({
	questions: [{ question: words, options: [{ label: "Yes" }, { label: "No" }] }],
	project: "loopback",
});

/** A question the caller's agent opens, not waited on. */
const asked = async (caller: Caller, words = "Ship the release?") => {
	const opened = await core().askQuestion(caller, question(words), undefined, undefined, undefined);

	if (opened.outcome !== "started") {
		throw new Error(opened.outcome);
	}

	return opened.askId;
};

/** A question the caller's agent opens and the caller dismisses. */
const closedBy = async (caller: Caller) => {
	const id = await asked(caller, "Still needed?");
	ok(
		await core().Asks_reply(caller, {
			id,
			owner: caller.actor.id,
			reply: { outcome: "dismissed" },
		}),
	);

	return id;
};

/** A question Ben's agent opens, which he shares with everyone, relayed to the workspace's store. */
const sharedByBen = async (space: string, closed = false) => {
	const ben = callerFor("ben", space);
	const id = await asked(ben, "Which colour should the button be?");

	ok(
		await core().Asks_setAudience(ben, {
			id,
			owner: "ben",
			workspace: true,
			groups: [],
			canDecide: false,
		}),
	);

	if (closed) {
		ok(await core().Asks_reply(ben, { id, owner: "ben", reply: { outcome: "dismissed" } }));
	}

	await drain(personStub(space, "ben"), "relay");

	return id;
};

/** An hour after the moment the workspace's stores are held at. */
const inAnHour = (space: string) => new Date(heldAt(space) + 60 * 60_000).toISOString();

/** A pause of five days from the moment the workspace's stores are held at. */
const pauseOf = (space: string) => ({
	until: heldAt(space) + 5 * 24 * 60 * 60_000,
	status: 402,
	code: "plan.subscribe",
	message: "Out of asks until Monday.",
});

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

const read = async (body: ReadableStream<Uint8Array>) => [
	...new Uint8Array(await new Response(body).arrayBuffer()),
];

/** An image of three bytes the caller's agent uploads, and its id. */
const uploaded = async (caller: Caller) => {
	const issued = issuedUpload(await core().createUpload(caller, "image/png"));

	ok(
		await core().Uploads_store(caller, {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		}),
	);

	return issued.uploadId;
};

/**
 * A picture of three bytes put where a holder's of `id` would be stored, under the ref of the store
 * that holds it, and its id: put straight into the bucket, as storing one takes Images.
 */
const pictured = async (space: string, holder: PictureHolder, id = "AAAAAAAAAAAAAAAAAAAAAA") => {
	await env.FILES.put(pictureKeyOf(space, holder, id), new Uint8Array([1, 2, 3]), {
		httpMetadata: { contentType: "image/webp" },
	});

	return id;
};

/** Where a holder's picture of `id` is kept. */
const pictureKeyOf = (space: string, holder: PictureHolder, id: string) =>
	pictureKey(
		holder.kind === "workspace"
			? exports.Space.idFromName(space).toString()
			: personRef(exports.Person.idFromName(personName(space, holder.person)).toString()),
		id,
	);

/**
 * Waits until a picture put now is stored later than the holder's of `id`, by R2's time, which
 * counts in milliseconds: a keep deletes only what was stored before what it keeps.
 */
const pastPicture = async (space: string, holder: PictureHolder, id: string) => {
	const stored = (await env.FILES.head(pictureKeyOf(space, holder, id)))?.uploaded.getTime() ?? 0;

	await vi.waitFor(() => {
		expect(Date.now()).toBeGreaterThan(stored);
	});
};

/** A group the caller makes. */
const grouped = async (caller: Caller) =>
	ok(await core().Groups_create(caller, { name: "Design" })).body.id;

/** Ada, who makes every call, as the workspace's owner. */
const adaIn = (space: string) => callerFor("ada", space);

/** Each call's ways of being made twice, by the call. */
type Cases = { readonly [Call in keyof CoreCalls]?: ReadonlyArray<Twice> };

/** Each call's ways of being made twice. */
const CASES: Cases = {
	Session_whoami: [
		{
			of: "by someone whose store holds an ask",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);

				return () => core().Session_whoami(ada, {});
			},
		},
	],
	Snapshots_read: [
		{
			of: "of an ask of the caller's own and one shared with them",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);
				await sharedByBen(space);

				return () => core().Snapshots_read(ada, {});
			},
		},
	],
	Asks_list: [
		{
			of: "as a page of the open asks",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);
				await sharedByBen(space);

				return () => core().Asks_list(ada, { open: true });
			},
		},
		{
			of: "as a search",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);

				return () => core().Asks_list(ada, { query: "release" });
			},
		},
	],
	Asks_read: [
		{
			of: "of the caller's own ask",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await asked(ada);

				return () => core().Asks_read(ada, { id, owner: "ada" });
			},
		},
		{
			of: "of an ask shared with the caller",
			given: async (space) => {
				const id = await sharedByBen(space);

				return () => core().Asks_read(adaIn(space), { id, owner: "ben" });
			},
		},
	],
	Asks_snooze: [
		{
			of: "of the caller's own ask",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await asked(ada);
				const until = inAnHour(space);

				return () => core().Asks_snooze(ada, { id, owner: "ada", until });
			},
		},
		{
			of: "of an ask shared with the caller",
			given: async (space) => {
				const id = await sharedByBen(space);
				const until = inAnHour(space);

				return () => core().Asks_snooze(adaIn(space), { id, owner: "ben", until });
			},
		},
	],
	Asks_wake: [
		{
			of: "of the caller's own ask, snoozed",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await asked(ada);
				ok(await core().Asks_snooze(ada, { id, owner: "ada", until: inAnHour(space) }));

				return () => core().Asks_wake(ada, { id, owner: "ada" });
			},
		},
		{
			of: "of an ask shared with the caller, snoozed",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await sharedByBen(space);
				ok(await core().Asks_snooze(ada, { id, owner: "ben", until: inAnHour(space) }));

				return () => core().Asks_wake(ada, { id, owner: "ben" });
			},
		},
	],
	Asks_archive: [
		{
			of: "of the caller's own ask, closed",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await closedBy(ada);

				return () => core().Asks_archive(ada, { id, owner: "ada" });
			},
		},
		{
			of: "of an ask shared with the caller, closed",
			given: async (space) => {
				const id = await sharedByBen(space, true);

				return () => core().Asks_archive(adaIn(space), { id, owner: "ben" });
			},
		},
	],
	Asks_unarchive: [
		{
			of: "of the caller's own ask, archived",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await closedBy(ada);
				ok(await core().Asks_archive(ada, { id, owner: "ada" }));

				return () => core().Asks_unarchive(ada, { id, owner: "ada" });
			},
		},
		{
			of: "of an ask shared with the caller, archived",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await sharedByBen(space, true);
				ok(await core().Asks_archive(ada, { id, owner: "ben" }));

				return () => core().Asks_unarchive(ada, { id, owner: "ben" });
			},
		},
	],
	Files_read: [
		{
			of: "of an image the caller's agent uploaded",
			given: async (space) => {
				const ada = adaIn(space);
				const uploadId = await uploaded(ada);

				return async () => {
					const file = await core().Files_read(ada, { uploadId, owner: "ada" });

					return file.status === 200 ? { ...file, body: await read(file.body) } : file;
				};
			},
		},
	],
	Groups_list: [
		{
			of: "of a workspace with a group",
			given: async (space) => {
				const ada = adaIn(space);
				await grouped(ada);

				return () => core().Groups_list(ada, {});
			},
		},
	],
	Groups_rename: [
		{
			of: "to a name of its own",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await grouped(ada);

				return () => core().Groups_rename(ada, { id, name: "Product" });
			},
		},
	],
	Groups_setMembers: [
		{
			of: "to two people",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await grouped(ada);

				return () => core().Groups_setMembers(ada, { id, members: ["ada", "ben"] });
			},
		},
	],
	closeAsk: [
		{
			of: "of an open ask",
			given: async (space) => {
				const ada = adaIn(space);
				const askId = await asked(ada);

				return () => core().closeAsk(ada, { askId, reason: "Not needed now." });
			},
		},
	],
	searchAsks: [
		{
			of: "by a word an ask holds",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);

				return () => core().searchAsks(ada, { query: "release" });
			},
		},
	],
	readAsk: [
		{
			of: "of an open ask",
			given: async (space) => {
				const ada = adaIn(space);
				const askId = await asked(ada);

				return () => core().readAsk(ada, { askId });
			},
		},
	],
	erase: [
		{
			of: "of a workspace with an ask, a shared ask and a file",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);
				await uploaded(ada);
				await sharedByBen(space);

				return () => core().erase(space);
			},
		},
	],
	removePerson: [
		{
			of: "of someone with an ask, a file and a snooze of a shared ask",
			given: async (space) => {
				const ada = adaIn(space);
				await asked(ada);
				await uploaded(ada);
				const id = await sharedByBen(space);
				ok(await core().Asks_snooze(ada, { id, owner: "ben", until: inAnHour(space) }));

				return () => core().removePerson(space, "ada");
			},
			counted: removedAgain,
		},
		{
			of: "of someone an ask is shared with by name",
			given: async (space) => {
				const ada = adaIn(space);
				const ben = callerFor("ben", space);
				ok(await core().Snapshots_read(ada, {}));
				const id = await asked(ben, "Which colour should the button be, Ada?");

				ok(
					await core().Asks_setAudience(ben, {
						id,
						owner: "ben",
						workspace: false,
						groups: [],
						canDecide: false,
						people: ["ada"],
					}),
				);

				await drain(personStub(space, "ben"), "relay");

				return () => core().removePerson(space, "ada");
			},
			counted: removedAgain,
		},
	],
	attention: [
		{
			of: "of someone with an ask of their own and one shared with them",
			given: async (space) => {
				await asked(adaIn(space));
				await sharedByBen(space);

				return () => core().attention(space, "ada");
			},
		},
	],
	groupsOf: [
		{
			of: "of someone in a group",
			given: async (space) => {
				await sharedByBen(space);

				return () => core().groupsOf(space, "ada");
			},
		},
	],
	pausedNow: [
		{
			of: "of someone paused",
			given: async (space) => {
				await core().pause(space, [{ person: "ada", pause: pauseOf(space) }], 1);

				return () => core().pausedNow(adaIn(space));
			},
		},
	],
	pause: [
		{
			of: "of someone with an ask",
			given: async (space) => {
				await asked(adaIn(space));
				const said = pauseOf(space);

				return () => core().pause(space, [{ person: "ada", pause: said }], 1);
			},
		},
		{
			of: "carrying on",
			given: async (space) => {
				await asked(adaIn(space));
				await core().pause(space, [{ person: "ada", pause: pauseOf(space) }], 1);

				return () => core().pause(space, [{ person: "ada", pause: null }], 2);
			},
		},
	],
	revision: [
		{
			of: "of the core",
			given: async () => () => core().revision(),
		},
	],
	ready: [
		{
			of: "of a workspace no call has reached",
			given: async (space) => () => core().ready(space),
		},
	],
	edgeBuild: [
		{
			of: "of a workspace someone shares an ask in, at a build its store hasn't met",
			given: async (space) => {
				await sharedByBen(space);
				const later = new Date(Date.now() + 60_000).toISOString();

				return () => core().edgeBuild(space, later);
			},
		},
	],
	keepPicture: [
		{
			of: "of a person's picture, put after another of theirs",
			given: async (space) => {
				const ada: PictureHolder = { kind: "person", person: "ada" };
				await pictured(space, ada);
				const id = await pictured(space, ada, "BBBBBBBBBBBBBBBBBBBBBB");

				return () => core().keepPicture(space, ada, id);
			},
		},
		{
			of: "of a person's picture, put after the one the host read as held, which the first deletes",
			given: async (space) => {
				const ada: PictureHolder = { kind: "person", person: "ada" };
				const held = await pictured(space, ada);
				await pastPicture(space, ada, held);
				const id = await pictured(space, ada, "BBBBBBBBBBBBBBBBBBBBBB");

				return () => core().keepPicture(space, ada, id, held);
			},
		},
		{
			of: "of a copy, vouching for a stray of the host's own stored since the one it read as held",
			given: async (space) => {
				const ada: PictureHolder = { kind: "person", person: "ada" };
				const held = await pictured(space, ada);
				await pastPicture(space, ada, held);
				const stray = await pictured(space, ada, "DDDDDDDDDDDDDDDDDDDDDD");
				await pastPicture(space, ada, stray);
				const id = await pictured(space, ada, "BBBBBBBBBBBBBBBBBBBBBB");

				return () => core().keepPicture(space, ada, id, held, [stray]);
			},
		},
		{
			of: "of a copy, refused as the person took a picture since the one the host read as held",
			given: async (space) => {
				const ada: PictureHolder = { kind: "person", person: "ada" };
				const held = await pictured(space, ada);
				await pastPicture(space, ada, held);
				const theirs = await pictured(space, ada, "CCCCCCCCCCCCCCCCCCCCCC");
				await pastPicture(space, ada, theirs);
				const id = await pictured(space, ada, "BBBBBBBBBBBBBBBBBBBBBB");

				return () => core().keepPicture(space, ada, id, held);
			},
		},
	],
	readPicture: [
		{
			of: "of the workspace's picture",
			given: async (space) => {
				const id = await pictured(space, { kind: "workspace" });

				return async () => {
					const file = await core().readPicture(space, { kind: "workspace" }, id);

					return file.status === 200 ? { ...file, body: await read(file.body) } : file;
				};
			},
		},
	],
	removePicture: [
		{
			of: "of a person's picture",
			given: async (space) => {
				await pictured(space, { kind: "person", person: "ada" });

				return () => core().removePicture(space, { kind: "person", person: "ada" });
			},
		},
	],

	// Calls the core doesn't list, each with a case whose second run shows why.
	Asks_reply: [
		{
			of: "dismissing an open ask, which the second finds closed",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await asked(ada);

				return () => core().Asks_reply(ada, { id, owner: "ada", reply: { outcome: "dismissed" } });
			},
		},
	],
	EventTickets_issue: [
		{
			of: "onto the caller's own feed, which the second issues another ticket onto",
			given: async (space) => {
				const ada = adaIn(space);

				return () => core().EventTickets_issue(ada, { feed: "own", until: null });
			},
		},
	],
	RoomTickets_issue: [
		{
			of: "onto the room of the caller's own thread, which the second issues another pass onto",
			given: async (space) => {
				const ada = adaIn(space);
				const id = await asked(ada, "Talk it over in the room?");

				return () => core().RoomTickets_issue(ada, { id, owner: "ada", hz: 10, until: null });
			},
		},
	],
	createUpload: [
		{
			of: "of an image, which the second issues another ticket for",
			given: async (space) => {
				const ada = adaIn(space);

				return () => core().createUpload(ada, "image/png");
			},
		},
	],
	Groups_create: [
		{
			of: "of a group, which the second makes another of",
			given: async (space) => {
				const ada = adaIn(space);

				return () => core().Groups_create(ada, { name: "Design" });
			},
		},
	],
};

/** A call's cases, each named by the call; one that has none fails, saying so. */
const casesOf = (calls: ReadonlyArray<keyof CoreCalls>) =>
	calls.flatMap((call) =>
		(
			CASES[call] ?? [
				{
					of: "with no case",
					given: async () => {
						throw new Error(`No case here makes ${call} twice.`);
					},
				},
			]
		).map((each) => ({ call, ...each })),
	);

describe("a call the core says is safe to make again", () => {
	it.each(casesOf([...REPEATABLE_CALLS]))(
		"$call, $of, answers as it did and changes nothing, made again",
		async (each) => {
			const { first, second, once, again } = await madeTwice(each);

			expect(second).toEqual(first);
			expect(again).toEqual(each.counted?.(once) ?? once);
		},
	);
});

describe("a call the core doesn't say is safe to make again", () => {
	it.each(casesOf(CORE_CALLS.filter((call) => !REPEATABLE_CALLS.has(call) && call in CASES)))(
		"$call, $of, changes something, made again",
		async (each) => {
			const { first, second, once, again } = await madeTwice(each);

			expect({ answer: second, rows: again }).not.toEqual({ answer: first, rows: once });
		},
	);
});
