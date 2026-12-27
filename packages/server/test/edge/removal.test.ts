import type { Audience, Reply, ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { AskChange } from "@loopbacktools/contract/schema";
import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports, waitUntil } from "cloudflare:workers";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { Files, filesOf } from "../../src/core/files.ts";
import { personName, personRef, spaceClient } from "../../src/core/space/rpc.ts";
import { Spaces } from "../../src/core/spaces.ts";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { api, callTool, core, json, quietFor, refusedIn, TOKENS, withoutMeta } from "./helpers.ts";
import type { JsonObject } from "../json.ts";
import { issuedUpload, ok } from "../core/answered.ts";
import { heldAt, holdWorkspace } from "../core/clock.ts";
import { begun } from "../core/stores.ts";
import { settled } from "../settled.ts";

/**
 * Removing someone from a workspace erases them: everything their agents raised, shared asks among
 * them, their store and its files, their place in groups and the workspace's marks they made or that
 * sit on their asks; and what they heard stops, while the people their asks were shared with see
 * those asks go live. Their replies on colleagues' asks stay. Every call goes through the core's
 * entry point, as hosted's will, with the test deployment's `Person`, which has the ask-events port.
 */

const DAY = 24 * 60 * 60_000;

/**
 * Holds the clock of the stores of `space` a day ahead, so what a change makes due now is set a day
 * out in real time, and runs only when a test runs a store's alarm: the relay and the outbox stay
 * pending.
 */
const holdTheClock = (space: string) => {
	holdWorkspace(space, Date.now() + DAY);
};

type Stub = DurableObjectStub<Rpc.DurableObjectBranded | undefined>;

/** A fresh workspace's caller. */
const callerIn = (space: string, person: string): Caller => ({
	space,
	actor: { id: person },
	role: "owner",
	freshUntil: "unbounded",
});

const personStub = (space: string, person: string): Stub =>
	exports.Person.getByName(personName(space, person));

const workspaceStub = (space: string): Stub => exports.Space.getByName(space);

/** The ref a person's store's files are kept under. */
const refOf = (space: string, person: string) =>
	personRef(exports.Person.idFromName(personName(space, person)).toString());

/** Every row of `table` in a store, as SQL reads them. */
const rowsOf = (stub: Stub, table: string) =>
	runInDurableObject(stub, (_object, state) =>
		state.storage.sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${table}`).toArray(),
	);

/**
 * How many rows each table a store holds, by name: every table its schema made, but the migrations'
 * record and the search index's own, which an empty index keeps.
 */
const tablesOf = (stub: Stub) =>
	runInDurableObject(stub, (_object, state) => {
		const names = state.storage.sql
			.exec<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
				AND name NOT LIKE '_cf_%' AND name != 'effect_sql_migrations'
				AND name NOT IN ('ask_text_data', 'ask_text_idx', 'ask_text_config', 'ask_text_docsize')
				ORDER BY name`,
			)
			.toArray()
			.map((row) => row.name);

		return Object.fromEntries(
			names.map((name) => [
				name,
				state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`).one().n,
			]),
		);
	});

/** A question the caller's agent asks, as a task: its id. */
const asked = async (caller: Caller, text: string) => {
	const outcome = await core().askQuestion(
		caller,
		{
			questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
			project: "removal",
		},
		undefined,
		undefined,
		undefined,
	);

	if (outcome.outcome !== "started") {
		throw new Error(`The question was ${outcome.outcome}.`);
	}

	return outcome.askId;
};

/** The caller shares their own ask, which must take it. */
const share = async (caller: Caller, id: string, audience: Audience) => {
	const set = await core().Asks_setAudience(caller, { id, owner: caller.actor.id, ...audience });

	if (set.status !== 200) {
		throw new Error(`Not shared: ${JSON.stringify(set.body)}`);
	}
};

/** Runs a store's alarm until its relay and its outbox hold nothing waiting, at most ten times. */
const drain = async (stub: Stub) => {
	const waiting = () =>
		runInDurableObject(
			stub,
			(_object, state) =>
				state.storage.sql
					.exec<{ n: number }>(
						`SELECT (SELECT COUNT(*) FROM relay)
						+ (SELECT COUNT(*) FROM outbox WHERE seq > (SELECT MIN(seq) FROM outbox)) AS n`,
					)
					.one().n,
		);

	// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
	for (let run = 0; run < 10 && (await waiting()) > 0; run += 1) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await runDurableObjectAlarm(stub);
	}
};

/** Every change the port has been handed from the workspace's stores. */
const handedOver = (space: string, person: string) =>
	runInDurableObject(personStub(space, person), (object) => {
		// SAFETY: the person's store is a RecordingPerson, whose recording is read where it has one.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the store is read as the recording one it is: telling it apart would take a class check, or one of its own that adds a refusal the test doesn't make today
		const recorded = object as {
			readonly recording?: { readonly published: ReadonlyArray<Array<AskChange>> };
		};

		return (recorded.recording?.published ?? [])
			.flat()
			.filter((change) => change.workspace === space);
	});

/** An inbox socket on one of the caller's feeds, opened through the core, and what it hears. */
const follow = async (caller: Caller, feed: "own" | "workspace") => {
	const issued = await core().EventTickets_issue(caller, { feed, until: null });

	if (issued.status !== 201) {
		throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
	}

	const response = await core().fetch(eventsUpgrade(issued.body.ticket, { Upgrade: "websocket" }));

	const socket = response.webSocket;

	if (response.status !== 101 || socket === null) {
		throw new Error(`HTTP ${response.status}`);
	}

	const frames: Array<ServerEvent> = [];

	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

	socket.addEventListener("message", (event) => {
		frames.push(JSON.parse(String(event.data)));
	});
	socket.accept();

	/** The frames heard, once `matches` finds one among them, or within two seconds. */
	const heard = async (matches: (frame: ServerEvent) => boolean) => {
		for (let tries = 0; tries < 40 && !frames.some(matches); tries += 1) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			await new Promise((resolve) => {
				setTimeout(resolve, 50);
			});
		}

		return frames.slice();
	};

	await heard((frame) => frame.type === "snapshot");

	return { frames, closed, heard };
};

/** Bytes for an upload's body. */
const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

/** A file the caller's agent uploads, and the review that shows it. */
const uploaded = async (caller: Caller) => {
	const upload = issuedUpload(await core().createUpload(caller, "image/png"));

	const stored = await core().Uploads_store(caller, {
		storeRef: upload.storeRef,
		token: upload.token,
		"Content-Type": "image/png",
		length: 3,
		body: bytes(1, 2, 3),
	});

	if (stored.status !== 201) {
		throw new Error(`Not stored: ${stored.status}`);
	}

	const review = await core().requestReview(
		caller,
		{
			title: "With a picture",
			content: [{ type: "image", uploadId: upload.uploadId }],
			project: "removal",
		},
		undefined,
		undefined,
		undefined,
	);

	if (review.outcome !== "started") {
		throw new Error(review.outcome);
	}

	return upload.uploadId;
};

/** An hour after `at` (ms). */
const anHourAfter = (at: number) => new Date(at + 60 * 60_000).toISOString();

const inAnHour = () => anHourAfter(Date.now());

const followUp = (question: string): Reply => ({ outcome: "follow_up", question });

/**
 * A workspace where ada, who is to leave, has asked privately and shared, holds a file, is in a
 * group with bo, marked bo's shared ask, replied to bo's, and has
 * a change to her shared ask still pending in her relay and her outbox; bo has marked her shared
 * ask; and both have inboxes open.
 */
const built = async () => {
	const space = crypto.randomUUID();
	const ada = callerIn(space, "ada");
	const bo = callerIn(space, "bo");
	const group = await core().Groups_create(ada, { name: "Backend" });

	if (group.status !== 201) {
		throw new Error("No group.");
	}

	const g1 = group.body.id;
	await core().Groups_setMembers(ada, { id: g1, members: ["ada", "bo"] });

	// Bo's ask, shared with the group, which ada marks, and holds a reply of hers.
	const bos = await asked(bo, "Bo's: ship it?");
	await share(bo, bos, { workspace: false, groups: [g1], canDecide: false });
	await drain(personStub(space, "bo"));
	expect((await core().Asks_snooze(ada, { id: bos, owner: "bo", until: inAnHour() })).status).toBe(
		200,
	);
	// Written with SQL: she asked back while whoever an ask was shared with still could.
	await runInDurableObject(personStub(space, "bo"), (_object, state) => {
		const reply = followUp("Which branch?");
		const by = { id: "ada", name: "ada" };

		state.storage.sql.exec(
			`INSERT INTO entries (ask_id, seq, author, body, delivered_at, revision)
			SELECT ?, COALESCE(MAX(seq), 0) + 1, 'human', ?, NULL, ? FROM entries WHERE ask_id = ?`,
			bos,
			JSON.stringify({ author: "human", reply, by, at: new Date().toISOString() }),
			REVISION,
			bos,
		);
	});

	// Ada's asks: one private, one shared with everyone and the group, and a file in a review.
	const secret = await asked(ada, "Ada's alone?");
	const sharedAsk = await asked(ada, "Ada's, for everyone?");
	await share(ada, sharedAsk, { workspace: true, groups: [g1], canDecide: false });
	const file = await uploaded(ada);
	await drain(personStub(space, "ada"));
	expect(
		(await core().Asks_snooze(bo, { id: sharedAsk, owner: "ada", until: inAnHour() })).status,
	).toBe(200);

	// Inboxes open: bo's on the workspace, and ada's on both feeds.
	const boHears = await follow(bo, "workspace");
	const adaWorkspace = await follow(ada, "workspace");
	const adaOwn = await follow(ada, "own");

	// A change to her shared ask still pending in her relay and her outbox.
	holdTheClock(space);
	await share(ada, sharedAsk, { workspace: true, groups: [], canDecide: false });
	expect((await rowsOf(personStub(space, "ada"), "relay")).length).toBe(1);
	// The outbox's first row is the last change handed over; after it, the change still waiting.
	expect((await rowsOf(personStub(space, "ada"), "outbox")).slice(1)).toHaveLength(1);

	return { space, ada, bo, g1, bos, secret, sharedAsk, file, boHears, adaWorkspace, adaOwn };
};

describe("removing a person from a workspace", () => {
	it("erases everything they raised, and what they made in the workspace's store, and stops what they hear", async () => {
		const world = await built();
		const { space, bo, g1, bos, sharedAsk, boHears, adaWorkspace, adaOwn } = world;
		const before = (await handedOver(space, "ada")).length;

		await core().removePerson(space, "ada");

		// The workspace's store: nothing of hers, and everything of bo's.
		const workspace = workspaceStub(space);
		expect(await rowsOf(workspace, "shared")).toEqual([
			expect.objectContaining({ principal: `g:${g1}`, ask_id: bos, owner: "bo" }),
		]);
		expect(await rowsOf(workspace, "shared_marks")).toEqual([]);
		expect(await rowsOf(workspace, "group_members")).toEqual([{ user_id: "bo", group_id: g1 }]);
		expect(await rowsOf(workspace, "people")).toEqual([{ person: "bo" }]);
		expect(await rowsOf(workspace, "removals")).toEqual([]);
		const groups = await core().Groups_list(bo, {});
		expect(groups.body).toEqual({ groups: [expect.objectContaining({ id: g1, members: ["bo"] })] });

		// Her store: every table empty, but the outbox's own first row and the search backfill every
		// store owes code before this, which holds nothing of hers; and no alarm.
		const hers = personStub(space, "ada");
		const tables = await tablesOf(hers);
		expect(Object.keys(tables)).toEqual(
			expect.arrayContaining(["asks", "entries", "relay", "outbox", "identity", "ask_uploads"]),
		);
		expect(tables).toEqual(
			Object.fromEntries(
				Object.keys(tables).map((name) => [
					name,
					name === "outbox" || name === "owed_backfills" ? 1 : 0,
				]),
			),
		);
		expect(await rowsOf(hers, "outbox")).toEqual([{ seq: 0, change: null }]);
		expect(await rowsOf(hers, "owed_backfills")).toEqual([{ name: "ask_text" }]);
		expect(await runInDurableObject(hers, (_object, state) => state.storage.getAlarm())).toBeNull();

		// Her files.
		const files = await env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect(files.objects).toEqual([]);

		// What her sharees hear, and what she hears no more.
		const heard = await boHears.heard((frame) => frame.type === "ask.removed");
		expect(heard).toContainEqual({ type: "ask.removed", askId: sharedAsk, owner: "ada" });
		expect(await adaWorkspace.closed).toBe(4001);
		expect(await adaOwn.closed).toBe(1000);

		// Her pending change never reaches the port.
		expect(await runDurableObjectAlarm(hers)).toBe(false);
		expect((await handedOver(space, "ada")).length).toBe(before);

		// Her reply on bo's ask stays, as part of his ask.
		const his = await core().Asks_read(bo, { id: bos, owner: "bo" });

		if (his.status !== 200) {
			throw new Error(`Not read: ${JSON.stringify(his.body)}`);
		}

		expect(his.body.thread).toContainEqual(
			expect.objectContaining({ author: "human", by: expect.objectContaining({ id: "ada" }) }),
		);
	});

	it("answers anyone naming them as an owner afterwards with 404, and makes no store for them", async () => {
		const { space, sharedAsk, file } = await built();
		await core().removePerson(space, "ada");
		const cy = callerIn(space, "cy");

		// The people's stores, bound only so a test can count them (`vitest.config.ts`).
		const namespace = env.PERSON_STORES;

		const stores = async () => (await listDurableObjectIds(namespace)).length;
		const people = () => rowsOf(workspaceStub(space), "people");
		const before = { stores: await stores(), people: await people() };
		const owner = "ada";
		const id = sharedAsk;

		const statuses = [
			(await core().Asks_read(cy, { id, owner })).status,
			(await core().Asks_reply(cy, { id, owner, reply: followUp("Still there?") })).status,
			(await core().Asks_snooze(cy, { id, owner, until: anHourAfter(heldAt(space)) })).status,
			(await core().Asks_wake(cy, { id, owner })).status,
			(await core().Asks_archive(cy, { id, owner })).status,
			(await core().Asks_unarchive(cy, { id, owner })).status,
			(await core().Files_read(cy, { uploadId: file, owner })).status,
		];

		expect(statuses).toEqual([404, 404, 404, 404, 404, 404, 404]);
		expect({ stores: await stores(), people: await people() }).toEqual(before);
		expect(before.people).not.toContainEqual({ person: "ada" });
		expect(await rowsOf(personStub(space, "ada"), "identity")).toEqual([]);
	});

	it("finishes a removal that stopped partway when it runs again, refusing her meanwhile", async () => {
		const { space, ada, g1, bos, sharedAsk, boHears } = await built();
		const cy = callerIn(space, "cy");

		const spaces = Spaces.layer(
			{
				space: () => exports.Space,
				person: () => exports.Person,
			},
			{ revision: REVISION },
			undefined,
			waitUntil,
		);

		// R2 fails as the first run reaches her files: her store is erased, and her files are left.
		const first = await Effect.runPromiseExit(
			Effect.gen(function* () {
				const files = yield* Files;
				yield* (yield* Spaces).removePerson(space, "ada", undefined, (ref) =>
					ref === refOf(space, "ada") ? Effect.die(new Error("R2 is down.")) : files.erase(ref),
				);
			}).pipe(Effect.provide(spaces), Effect.provide(Files.layer(env.FILES))),
		);

		expect(Exit.hasDies(first)).toBe(true);
		const adaFiles = () => env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect((await adaFiles()).objects).toHaveLength(1);
		expect(await rowsOf(workspaceStub(space), "removals")).toHaveLength(1);

		// The workspace's store let her go in the first run: no group holds her, no pointer leads to
		// her asks, no mark is hers or on hers, and the people her shared ask reached have heard it go.
		const workspace = workspaceStub(space);
		expect(await rowsOf(workspace, "group_members")).toEqual([{ user_id: "bo", group_id: g1 }]);
		expect(await rowsOf(workspace, "shared")).toEqual([
			expect.objectContaining({ principal: `g:${g1}`, ask_id: bos, owner: "bo" }),
		]);
		expect(await rowsOf(workspace, "shared_marks")).toEqual([]);
		expect(await boHears.heard((frame) => frame.type === "ask.removed")).toContainEqual({
			type: "ask.removed",
			askId: sharedAsk,
			owner: "ada",
		});

		// Meanwhile she is no one's to reach, and her own calls, her agent's and her inbox's, which
		// would make her store anew, are refused 401 before it keeps anything.
		expect((await core().Asks_read(cy, { id: sharedAsk, owner: "ada" })).status).toBe(404);

		const refused = await settled(
			core().askQuestion(
				ada,
				{ questions: [{ question: "Mid-removal?" }], project: "removal" },
				undefined,
				undefined,
				undefined,
			),
		);

		expect(refused).toMatchObject({ outcome: "refused", status: 401, code: "auth.unauthorized" });

		const ownInbox = await settled(core().Snapshots_read(ada, {}));

		expect(ownInbox).toMatchObject({ status: 401, body: { code: "auth.unauthorized" } });
		expect(await rowsOf(personStub(space, "ada"), "identity")).toEqual([]);

		await core().removePerson(space, "ada");
		expect((await adaFiles()).objects).toEqual([]);
		expect(await rowsOf(workspaceStub(space), "people")).toEqual([{ person: "bo" }]);
		expect(await rowsOf(workspaceStub(space), "removals")).toEqual([]);

		// Removing her again is harmless, and if she joins again, her store starts empty.
		await core().removePerson(space, "ada");
		const fresh = ok(await core().Snapshots_read(ada, {}));
		expect(fresh.body.open.filter((ask) => ask.owner === "ada")).toEqual([]);
		expect(await rowsOf(workspaceStub(space), "people")).toEqual([
			{ person: "ada" },
			{ person: "bo" },
		]);
	});

	it("takes someone who never opened Loopback out of every group and forgets their marks, and makes no store for them", async () => {
		const space = crypto.randomUUID();
		const bo = callerIn(space, "bo");
		// Bo has opened Loopback, so the registry holds him; dee, put in his group, never has.
		const bos = await asked(bo, "Bo's: known to the registry?");
		const group = await core().Groups_create(bo, { name: "Backend" });

		if (group.status !== 201) {
			throw new Error("No group.");
		}

		const g1 = group.body.id;
		await core().Groups_setMembers(bo, { id: g1, members: ["bo", "dee"] });
		// And she snoozes his ask, shared with the group, which reaches no store of hers.
		await share(bo, bos, { workspace: false, groups: [g1], canDecide: false });
		await drain(personStub(space, "bo"));
		const workspace = workspaceStub(space);
		const dee = callerIn(space, "dee");
		expect(
			(await core().Asks_snooze(dee, { id: bos, owner: "bo", until: inAnHour() })).status,
		).toBe(200);
		expect(await rowsOf(workspace, "shared_marks")).toEqual([
			expect.objectContaining({ person: "dee" }),
		]);
		expect(await rowsOf(workspace, "people")).toEqual([{ person: "bo" }]);

		const namespace = env.PERSON_STORES;

		const stores = async () => (await listDurableObjectIds(namespace)).length;
		const before = await stores();

		await core().removePerson(space, "dee");

		const groups = await core().Groups_list(bo, {});
		expect(groups.body).toEqual({ groups: [expect.objectContaining({ id: g1, members: ["bo"] })] });
		expect(await rowsOf(workspace, "group_members")).toEqual([{ user_id: "bo", group_id: g1 }]);
		expect(await rowsOf(workspace, "shared_marks")).toEqual([]);
		expect(await rowsOf(workspace, "removals")).toEqual([]);
		expect(await rowsOf(workspace, "people")).toEqual([{ person: "bo" }]);
		expect(await stores()).toBe(before);
		// Nothing of the removal stays to turn her away should she join after all.
		await asked(dee, "Dee's, once she joins?");
		expect(await rowsOf(workspace, "people")).toEqual([{ person: "bo" }, { person: "dee" }]);
	});

	it("never reaches a removed person's store for a pointer left to their ask, so they never rejoin the registry by it", async () => {
		const { space, bo, sharedAsk } = await built();
		await core().removePerson(space, "ada");
		// A pointer to her shared ask left behind, as a relayed batch landing during her removal could
		// have left one: written here with SQL.
		await runInDurableObject(workspaceStub(space), (_object, state) => {
			state.storage.sql.exec(
				`INSERT INTO shared (principal, state, at, ask_id, owner, can_decide)
				VALUES ('w', 0, ?, ?, 'ada', 0)`,
				heldAt(space),
				sharedAsk,
			);
		});
		const listed = await core().Asks_list(bo, { open: true });

		if (listed.status !== 200) {
			throw new Error(`Not listed: ${JSON.stringify(listed.body)}`);
		}

		expect(listed.body.items.filter((ask) => ask.owner === "ada")).toEqual([]);
		const snapshot = ok(await core().Snapshots_read(bo, {}));
		expect(snapshot.body.open.filter((ask) => ask.owner === "ada")).toEqual([]);
		expect(await rowsOf(workspaceStub(space), "people")).toEqual([{ person: "bo" }]);
		expect(await rowsOf(personStub(space, "ada"), "identity")).toEqual([]);
	});

	it("refuses an inbox socket on the workspace for someone whose removal has begun, though their ticket came before", async () => {
		const space = crypto.randomUUID();
		const ada = callerIn(space, "ada");
		await asked(ada, "Ada's: known to the registry?");
		const issued = await core().EventTickets_issue(ada, { feed: "workspace", until: null });

		if (issued.status !== 201) {
			throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
		}

		// Only the removal's mark, as `beginRemoval`'s first transaction writes it: a ticket redeemed
		// before its second, which voids her tickets, is refused by the mark alone.
		await runInDurableObject(workspaceStub(space), (_object, state) => {
			state.storage.sql.exec(
				"INSERT INTO removals (person, began_at) VALUES ('ada', ?)",
				new Date().toISOString(),
			);
		});
		expect(await rowsOf(workspaceStub(space), "event_tickets")).toHaveLength(1);

		const response = await core().fetch(
			eventsUpgrade(issued.body.ticket, { Upgrade: "websocket" }),
		);

		response.webSocket?.accept();
		response.webSocket?.close(1000, "Done.");
		expect(response.status).toBe(401);
		expect(response.webSocket).toBeNull();
	});

	it("voids the tickets issued to a removed person, so one redeemed after the removal is refused, on either feed", async () => {
		const space = crypto.randomUUID();
		const ada = callerIn(space, "ada");
		await asked(ada, "Ada's: known to the registry?");

		// Passes she was issued before she left, onto both feeds, which no gate checks again.
		const tickets = await Promise.all(
			(["workspace", "own"] as const).map(async (feed) => {
				const issued = await core().EventTickets_issue(ada, { feed, until: null });

				if (issued.status !== 201) {
					throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
				}

				return issued.body.ticket;
			}),
		);

		await core().removePerson(space, "ada");

		const redeemed = await Promise.all(
			tickets.map(async (ticket) => {
				const response = await core().fetch(eventsUpgrade(ticket, { Upgrade: "websocket" }));

				response.webSocket?.accept();
				response.webSocket?.close(1000, "Done.");

				return response.status;
			}),
		);

		// The workspace's, voided as her removal began; her own feed's, erased with her store.
		expect(redeemed).toEqual([401, 401]);
	});

	it("refuses a person a pass onto either feed while their removal is under way, through the edge as through the core", async () => {
		// The test deployment lets ada's token into its workspace, "default".
		const ada = callerIn("default", "ada");
		await asked(ada, "Ada's: known to the registry?");

		const workspace = spaceClient(() => exports.Space.getByName("default"), {
			revision: REVISION,
			reader: { id: "anyone", groups: [] },
			store: { space: "default" },
		});

		try {
			await Effect.runPromise(begun(workspace, "ada"));

			const fromCore = await core().EventTickets_issue(ada, { feed: "workspace", until: null });
			expect(fromCore).toMatchObject({ status: 401, body: { code: "auth.unauthorized" } });

			// The browser's pass, fetched to be spent later, and the socket that is issued one and
			// spends it at once.
			const fetched = await api("/events/tickets?feed=workspace", {
				method: "POST",
				token: TOKENS.ada.inbox,
			});

			expect(fetched.status).toBe(401);

			const socket = await api("/events?feed=workspace", {
				headers: { Upgrade: "websocket" },
				token: TOKENS.ada.inbox,
			});

			socket.webSocket?.accept();
			socket.webSocket?.close(1000, "Done.");
			expect(socket.status).toBe(401);

			const hers = (await rowsOf(workspaceStub("default"), "event_tickets")).filter(
				(row) => row.actor_id === "ada",
			);

			expect(hers).toEqual([]);

			// Her store erased, as the removal's next step erases it, and stalled there: a pass onto her
			// own feed would need the store to join the registry again, which refuses her.
			await exports.Person.getByName(personName("default", "ada")).erase();

			const ownFromCore = await settled(
				core().EventTickets_issue(ada, { feed: "own", until: null }),
			);

			expect(ownFromCore).toMatchObject({ status: 401, body: { code: "auth.unauthorized" } });

			const ownFetched = await api("/events/tickets?feed=own", {
				method: "POST",
				token: TOKENS.ada.inbox,
			});

			expect(ownFetched.status).toBe(401);
			// Every call of her own that reaches her store is refused 401 too: her inbox's, and her
			// agent's, over HTTP as JSON and over MCP as the message, a tool error.
			const snapshot = await api("/snapshot", { token: TOKENS.ada.inbox });
			expect(snapshot.status).toBe(401);
			const searched = await api("/agent/asks", { token: TOKENS.ada.agents });
			expect(searched.status).toBe(401);
			expect(await searched.json()).toMatchObject({ code: "auth.unauthorized" });
			const tool = await callTool("search_asks", {}, { token: TOKENS.ada.agents });

			expect(refusedIn(tool.result)).toMatchObject({
				code: "auth.unauthorized",
				message: expect.stringContaining("being removed"),
			});

			// A hook's call is never an error, as its own prompt decides: it is answered nothing.
			const hooked: ReadonlyArray<readonly [string, JsonObject]> = [
				["review_plan", { plan: "# P", planFile: "/p.md", session: "s", cwd: "/w" }],
				["ask_permission", { tool: "Bash", input: "{}", session: "s", cwd: "/w" }],
				["permission_denied", { tool: "Bash", input: "{}", reason: "", session: "s", cwd: "/w" }],
				["terminal_answered", { event: "turn", session: "s" }],
				["session_project", { session: "s", project: "p" }],
			];

			for (const [name, input] of hooked) {
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const answer = await callTool(name, input, { token: TOKENS.ada.agents, declare: false });
				expect(withoutMeta(answer.result), name).toEqual(quietFor(name));
			}
		} finally {
			// Her removal finished whatever happened, so the workspace is as it was for the tests after.
			await core().removePerson("default", "ada");
		}
	});

	it("refuses a person the asks shared with the whole workspace while their removal runs, though their token still lets them in", async () => {
		// The test deployment lets the owner's and ada's tokens into its workspace, "default".
		const owner = callerIn("default", "owner");
		const id = await asked(owner, "Seen by a leaver?");
		await share(owner, id, { workspace: true, groups: [], canDecide: false });
		await drain(personStub("default", "owner"));
		await asked(callerIn("default", "ada"), "Ada's: known to the registry?");
		const path = `/asks/${id}?owner=owner`;
		expect((await api(path, { token: TOKENS.ada.inbox })).status).toBe(200);

		const workspace = spaceClient(() => exports.Space.getByName("default"), {
			revision: REVISION,
			reader: { id: "anyone", groups: [] },
			store: { space: "default" },
		});

		try {
			await Effect.runPromise(begun(workspace, "ada"));
			// The gate still lets her token in, as a login's would until it runs out.
			expect((await api("/whoami", { token: TOKENS.ada.inbox })).status).toBe(200);
			const read = await api(path, { token: TOKENS.ada.inbox });

			const replied = await api(`/asks/${id}/reply?owner=owner`, {
				...json({ outcome: "follow_up", question: "Still here?" }),
				token: TOKENS.ada.inbox,
			});

			expect({ read: read.status, replied: replied.status }).toEqual({ read: 401, replied: 401 });
			expect(await read.json()).toMatchObject({ code: "auth.unauthorized" });
		} finally {
			// Her removal finished, and the owner's ask unshared, so the workspace is as it was for the
			// tests after.
			await core().removePerson("default", "ada");
			await share(owner, id, { workspace: false, groups: [], canDecide: false });
			await drain(personStub("default", "owner"));
		}
	});
});

describe("erasing a workspace", () => {
	it("leaves nothing in any store, nor in R2, of everything sharing and the port added, and hands nothing over after", async () => {
		const { space, boHears, adaWorkspace, adaOwn } = await built();
		const before = (await handedOver(space, "ada")).length;
		// What sharing and the port added is there to be erased: groups and their members, pointers,
		// sharees' marks, the relay's and the outbox's pending rows, and the asks an upload is shown by.
		const workspace = workspaceStub(space);
		const ada = personStub(space, "ada");

		for (const table of ["groups", "group_members", "shared", "shared_marks", "people"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await rowsOf(workspace, table), table).not.toEqual([]);
		}

		for (const table of ["relay", "ask_uploads", "asks"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await rowsOf(ada, table), table).not.toEqual([]);
		}

		expect((await rowsOf(ada, "outbox")).slice(1)).toHaveLength(1);

		await core().erase(space);

		// Every table of every store empty, but each outbox's own first row, and the search backfill
		// every store owes code before this, which holds nothing of anyone's; no alarm in any.
		for (const stub of [workspace, ada, personStub(space, "bo")]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const tables = await tablesOf(stub);
			expect(Object.keys(tables)).toEqual(
				expect.arrayContaining(["shared", "shared_marks", "relay", "outbox", "ask_uploads"]),
			);

			expect(tables).toEqual(
				Object.fromEntries(
					Object.keys(tables).map((name) => [
						name,
						name === "outbox" || name === "owed_backfills" ? 1 : 0,
					]),
				),
			);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await runInDurableObject(stub, (_object, state) => state.storage.getAlarm())).toBe(
				null,
			);
		}

		for (const ref of [
			refOf(space, "ada"),
			refOf(space, "bo"),
			exports.Space.idFromName(space).toString(),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await env.FILES.list({ prefix: filesOf(ref) })).objects, ref).toEqual([]);
		}

		// The inboxes watching it are closed.
		expect(await boHears.closed).toBe(1000);
		expect(await adaWorkspace.closed).toBe(1000);
		expect(await adaOwn.closed).toBe(1000);
		// Ada's pending change never reaches the port.
		expect(await runDurableObjectAlarm(ada)).toBe(false);
		expect((await handedOver(space, "ada")).length).toBe(before);
	});
});
