import { EVERYONE, groupPrincipal, PAGE_SIZE, personPrincipal } from "@loopbacktools/contract";
import type { Actor, QuestionInput } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Layer, Predicate } from "effect";
import { describe, expect, it, vi } from "vitest";
import { Attention } from "../../src/core/domain/attention.ts";
import { ANSWER_MS } from "../../src/core/space/alarm.ts";
import { ATTENTION_BATCH, AttentionStore, peopleUnder } from "../../src/core/space/attention.ts";
import { GroupStore, PeopleStore } from "../../src/core/space/groups-store.ts";
import { EVENTS } from "../../src/log/events.ts";
import { personClient, personName } from "../../src/core/space/rpc.ts";
import { heldAt, holdSleeps, holdWorkspace } from "./clock.ts";
import { ok } from "./answered.ts";
import { core, rawCore } from "./binding.ts";
import { callerFor } from "./caller.ts";
import {
	drain,
	inStore,
	personClientFor,
	personStub,
	spaceClientFor,
	waitingIn,
	workspaceStub,
} from "./stores.ts";
import {
	failRoomBookkeeping,
	loosenDrain,
	peopleMade,
	refuseReadingTheirs,
	tightenDrain,
} from "./worker.ts";
import type { RecordingPerson, Space } from "./worker.ts";

/**
 * Whose Your turn a move may have changed goes out through the attention port its host gives a
 * store: the store writes each person due in the move's own transaction, and its alarm hands them to
 * the port in batches, forgetting those the port took. A person's store makes its person due for
 * every change to an ask it holds and for each of their snoozes. A host that gives no port, as
 * self-host, has nothing written. Each test's person is its own, as the port hears only ids.
 */

const DAY = 24 * 60 * 60_000;

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/** A question the person's agent asks, as a background task. */
const question = (actor: Actor, text: string) => ({
	kind: "question" as const,
	actor,
	client: "claude-code",
	input: {
		questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
		project: "attention",
	} satisfies QuestionInput,
});

const yes = {
	outcome: "answered" as const,
	version: 1,
	answers: [{ question: "1", selected: ["Yes"] }],
};

/**
 * A person of their own, in a workspace of its own, whose store's host gives it the recording ports,
 * which take what they're handed from here on. The store's clock is held a day ahead, so the job a
 * move makes due is set a day out in real time, and runs only when a test runs the store's alarm.
 */
const recording = async () => {
	const space = crypto.randomUUID();
	const person = `p-${crypto.randomUUID()}`;
	const actor: Actor = { id: person };
	holdWorkspace(space, Date.now() + DAY);

	const stub = exports.RecordingPerson.getByName(personName(space, person));
	await runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.hinting = true;
		object.recording.accepting = true;
		object.recording.roll = undefined;
	});

	const store = personClient(() => stub, {
		revision: REVISION,
		reader: { id: person, groups: [] },
		store: { space, person },
	});

	return { space, person, actor, stub, store };
};

type Recorded = Awaited<ReturnType<typeof recording>>;

/** Each batch the attention port took that names the person. */
const hinted = ({ stub, person }: Recorded) =>
	runInDurableObject(stub, (object: RecordingPerson) =>
		object.recording.hinted.filter((batch) => batch.includes(person)).map((batch) => [...batch]),
	);

/**
 * Whether the store's ports take the batches they're handed: the attention port, and the ask-events
 * port beside it, whose outbox would otherwise set the alarm for its own job.
 */
const hinting = ({ stub }: Recorded, takes: boolean) =>
	runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.hinting = takes;
		object.recording.accepting = takes;
	});

/**
 * The roll every back-off of the store's queues is drawn by from here on, so each waits the same and
 * a row can say when: at 0.5, three quarters of its back-off.
 */
const rolling = ({ stub }: Recorded, roll: number) =>
	runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.roll = roll;
	});

/** Whether the attention port never answers, as every store here shares it. */
const portStalls = (space: string, stalls: boolean) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.stalling = stalls;
	});

/** How many batches the workspace's attention port was handed while it stalled. */
const stalledIn = (space: string) =>
	runInDurableObject(workspaceStub(space), (object: Space) => object.recording.stalled);

/** When the store's alarm is set for, if it is. */
const alarmOf = ({ stub }: Recorded) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

describe("a person's store's hints to the attention port", () => {
	it("are handed over as the store is erased, as by its person's removal or its workspace's erasure", async () => {
		const recorded = await recording();
		const { store, stub, person, actor } = recorded;
		await run(store.open(question(actor, "Ship it?")));

		expect(await waitingIn(stub, "attention")).toBe(1);

		await stub.erase();

		expect(await hinted(recorded)).toEqual([[person]]);
	});

	it("are dropped, counted in one warning, and the store erased all the same, while the port refuses, as by its person's removal", async () => {
		const recorded = await recording();
		const { store, stub, actor } = recorded;
		await run(store.open(question(actor, "Ship it?")));
		const warned = vi.spyOn(console, "warn");

		expect(await waitingIn(stub, "attention")).toBe(1);
		await portTakes(recorded.space, false);

		try {
			await stub.erase();
		} finally {
			await portTakes(recorded.space, true);
		}

		const dropped = droppedIn(warned.mock.calls);
		warned.mockRestore();

		expect(await hinted(recorded)).toEqual([]);
		expect(await waitingIn(stub, "attention")).toBe(0);
		expect(dropped).toEqual([
			expect.objectContaining({
				message: expect.stringMatching(/erased them with the rest/),
				"loopback.attention.dropped": 1,
			}),
		]);
	});

	it("are counted as dropped only once the store is erased, so an erase that fails and runs again says so once", async () => {
		const recorded = await recording();
		const { store, stub, actor } = recorded;
		await run(store.open(question(actor, "Ship it?")));
		const warned = vi.spyOn(console, "warn");
		const failed = vi.spyOn(console, "error").mockImplementation(() => {});
		await portTakes(recorded.space, false);
		const restore = failRoomBookkeeping();

		try {
			const first = await stub.erase().then(
				() => "erased",
				() => "refused",
			);

			restore();
			expect(first).toBe("refused");
			expect(droppedIn(warned.mock.calls)).toEqual([]);
			expect(await waitingIn(stub, "attention")).toBe(1);

			await stub.erase();
			expect(droppedIn(warned.mock.calls)).toEqual([
				expect.objectContaining({ "loopback.attention.dropped": 1 }),
			]);
		} finally {
			restore();
			await portTakes(recorded.space, true);
			warned.mockRestore();
			failed.mockRestore();
		}
	});

	it("makes its person due once for many changes, and hands them to the port once the alarm runs", async () => {
		const recorded = await recording();
		const { store, stub, person, actor } = recorded;
		const asked = await run(store.open(question(actor, "Ship it?")));
		await run(store.reply(asked.id, { outcome: "follow_up", question: "Why now?" }, actor));
		await run(store.update({ askId: asked.id, message: "The release is cut." }));
		await run(store.reply(asked.id, yes, actor));

		expect(await waitingIn(stub, "attention")).toBe(1);
		expect(await hinted(recorded)).toEqual([]);

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await hinted(recorded)).toEqual([[person]]);
		expect(await waitingIn(stub, "attention")).toBe(0);
	});

	it("makes its person due as they snooze an ask and wake it, and not for a wake that changes nothing", async () => {
		const recorded = await recording();
		const { store, stub, person, actor } = recorded;
		const asked = await run(store.open(question(actor, "Ship it?")));
		await runDurableObjectAlarm(stub);

		await run(store.wake(asked.id, person));
		expect(await waitingIn(stub, "attention")).toBe(0);

		await run(store.snooze(asked.id, person, new Date(heldAt(recorded.space) + DAY).toISOString()));
		expect(await waitingIn(stub, "attention")).toBe(1);
		await runDurableObjectAlarm(stub);

		await run(store.wake(asked.id, person));
		expect(await waitingIn(stub, "attention")).toBe(1);
		await runDurableObjectAlarm(stub);
		expect(await hinted(recorded)).toEqual([[person], [person], [person]]);
	});

	it("keeps a batch the port refuses, and hands it over after its back-off, which a move meanwhile waits for", async () => {
		const recorded = await recording();
		const { store, stub, person, actor } = recorded;
		await hinting(recorded, false);
		await rolling(recorded, 0.5);
		await run(store.open(question(actor, "Ship it?")));

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await waitingIn(stub, "attention")).toBe(1);
		expect(await hinted(recorded)).toEqual([]);

		const retry = heldAt(recorded.space) + 7500;
		expect(await alarmOf(recorded)).toBe(retry);

		await run(store.open(question(actor, "Merge it?")));
		expect(await alarmOf(recorded)).toBe(retry);

		await hinting(recorded, true);
		holdWorkspace(recorded.space, retry);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await hinted(recorded)).toEqual([[person]]);
		expect(await waitingIn(stub, "attention")).toBe(0);
	});

	it("keeps its person due when a change lands while a batch naming them is out with the port", async () => {
		const recorded = await recording();
		const { store, stub, person, actor } = recorded;
		await run(store.open(question(actor, "Ship it?")));

		await runInDurableObject(stub, (object: RecordingPerson) => {
			// The store's own client, made as the port runs: a stub is the request's that made it.
			object.recording.whileHinting = async () => {
				const meanwhile = personClient(
					() => exports.RecordingPerson.getByName(personName(recorded.space, person)),
					{
						revision: REVISION,
						reader: { id: person, groups: [] },
						store: { space: recorded.space, person },
					},
				);

				await run(meanwhile.open(question(actor, "Merge it?")));
			};
		});

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await hinted(recorded)).toEqual([[person]]);
		expect(await waitingIn(stub, "attention")).toBe(1);
	});

	it("keeps a person made due again while a batch naming them was out", async () => {
		const { stub, person } = await recording();

		const kept = await inStore(
			stub,
			person,
			Effect.gen(function* () {
				const due = yield* AttentionStore;
				yield* due.add([person, "someone-else"], new Set(), 1000);
				const out = yield* due.ready(100, 1000);
				yield* due.add([person], new Set(out.map((row) => row.person)), 2000);
				yield* due.done(out);

				return yield* due.ready(100, 1000);
			}),
		);

		expect(kept.map((row) => row.person)).toEqual([person]);
	});

	it("starts a person afresh whose new hint came while the port took them at last, and leaves one it couldn't take waiting", async () => {
		const { stub, person } = await recording();

		const read = await inStore(
			stub,
			person,
			Effect.gen(function* () {
				const due = yield* AttentionStore;
				yield* due.add([person], new Set(), 1000);
				yield* due.later([{ person, at: 6000 }]);
				yield* due.add([person], new Set(), 2000);
				const waiting = yield* due.ready(100, 5999);
				const out = yield* due.ready(100, 6000);
				yield* due.add([person], new Set([person]), 6000);
				yield* due.done(out);

				return { waiting, out, afresh: yield* due.ready(100, 6000) };
			}),
		);

		expect(read.waiting).toEqual([]);
		expect(read.out).toEqual([{ person, n: 0, tries: 1 }]);
		expect(read.afresh).toEqual([{ person, n: 1, tries: 0 }]);
	});

	it("writes no hint when its host gives no port, and sets no alarm for one", async () => {
		const space = crypto.randomUUID();
		holdWorkspace(space, Date.now() + DAY);
		const actor: Actor = { id: "ada" };
		const store = personClientFor(space, actor.id);
		const asked = await run(store.open(question(actor, "Ship it?")));
		await run(store.reply(asked.id, yes, actor));
		const stub = personStub(space, actor.id);

		expect(await waitingIn(stub, "attention")).toBe(0);
		expect(await runInDurableObject(stub, (_object, state) => state.storage.getAlarm())).toBeNull();
	});
});

/** The people the workspace's store holds due for the attention port, in order. */
const dueIn = (space: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) =>
		state.storage.sql
			.exec<{ person: string }>("SELECT person FROM attention ORDER BY person")
			.toArray()
			.map((row) => row.person),
	);

/** Hands what the workspace's store holds due to its port, so a test reads only what comes next. */
const handOver = async (space: string) => {
	await drain(workspaceStub(space), "attention");
	expect(await dueIn(space)).toEqual([]);
};

/** A workspace of its own whose stores' clock is held a day ahead, with these people registered. */
const workspaceOf = async (...people: ReadonlyArray<string>) => {
	const space = crypto.randomUUID();
	holdWorkspace(space, Date.now() + DAY);

	for (const person of people) {
		// oxlint-disable-next-line no-await-in-loop -- each person's store registers itself with the workspace's in turn
		ok(await core().Snapshots_read(callerFor(person, space), {}));
	}

	await handOver(space);

	return space;
};

/** A new question `person`'s agent opens in `space`, not waited on, and its id. */
const askedBy = async (space: string, person: string) => {
	const opened = await core().askQuestion(
		callerFor(person, space),
		// Words of its own: the same words again rejoin the ask they opened.
		question({ id: person }, `Which colour? ${crypto.randomUUID()}`).input,
		undefined,
		undefined,
		undefined,
	);

	if (opened.outcome !== "started") {
		throw new Error(opened.outcome);
	}

	return opened.askId;
};

/** Ben shares his ask with `audience`, and his store relays it to the workspace's. */
const benShares = async (
	space: string,
	id: string,
	audience: { workspace?: boolean; groups?: Array<string>; people?: Array<string> },
) => {
	ok(
		await core().Asks_setAudience(callerFor("ben", space), {
			id,
			owner: "ben",
			workspace: audience.workspace ?? false,
			groups: audience.groups ?? [],
			canDecide: true,
			people: audience.people ?? [],
		}),
	);
	await drain(personStub(space, "ben"), "relay");
};

/** A group in `space`, with `members`, made by Ada, its workspace's owner. */
const groupOf = async (space: string, members: Array<string>) => {
	const ada = callerFor("ada", space);
	const id = ok(await core().Groups_create(ada, { name: "Design" })).body.id;
	ok(await core().Groups_setMembers(ada, { id, members }));

	return id;
};

describe("the workspace's store's hints to the attention port", () => {
	it("makes everyone a share reaches due, by group or name, and everyone it stops reaching, but not its owner", async () => {
		const space = await workspaceOf("ada", "ben", "cora", "dan");
		const design = await groupOf(space, ["cora"]);
		await handOver(space);
		const id = await askedBy(space, "ben");

		await benShares(space, id, { groups: [design], people: ["dan"] });
		expect(await dueIn(space)).toEqual(["cora", "dan"]);
		await handOver(space);

		await benShares(space, id, {});
		expect(await dueIn(space)).toEqual(["cora", "dan"]);
	});

	it("hands the rest of a batch over when the port can't take some of its people, keeping only those, each tried again after a back-off of their own, until it can", async () => {
		const space = await workspaceOf("ada", "ben", "cora");
		const id = await askedBy(space, "ben");
		const mark = await hintsTaken(space);
		const offers = await offersMade(space);
		const warned = vi.spyOn(console, "warn");

		await benShares(space, id, { workspace: true });
		expect(await dueIn(space)).toEqual(["ada", "ben", "cora"]);
		await untakes(space, ["ben"]);
		await rollsAt(space, 0.5);

		try {
			expect(await runDurableObjectAlarm(workspaceStub(space))).toBe(true);
			expect(await hintedSince(space, mark, ["ada", "ben", "cora"])).toEqual(["ada", "cora"]);
			expect(await dueIn(space)).toEqual(["ben"]);
			expect(await alarmIn(space)).toBe(heldAt(space) + 7500);

			// Still untaken, alone in his batch: he waits again, for longer, and isn't offered at once.
			holdWorkspace(space, heldAt(space) + 7500);
			expect(await runDurableObjectAlarm(workspaceStub(space))).toBe(true);
			expect(await offeredSince(space, offers, "ben")).toBe(2);
			expect(await dueIn(space)).toEqual(["ben"]);
			expect(await alarmIn(space)).toBe(heldAt(space) + 15_000);
		} finally {
			await untakes(space, []);
			await rollsAt(space, undefined);
		}

		const refused = refusedIn(warned.mock.calls);
		warned.mockRestore();
		expect(refused).toEqual([
			expect.objectContaining({ "loopback.people": 1, "loopback.attempt": 1 }),
			expect.objectContaining({ "loopback.people": 1, "loopback.attempt": 2 }),
		]);

		holdWorkspace(space, heldAt(space) + 15_000);
		await handOver(space);
		expect(await hintedSince(space, mark, ["ada", "ben", "cora"])).toEqual(["ada", "ben", "cora"]);
		expect(await alarmIn(space)).toBeNull();
	});

	it("hands a new hint over at once while someone the port couldn't take waits, whom it offers once in each back-off of their own, however many hints flow", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		const mark = await hintsTaken(space);
		const offers = await offersMade(space);
		await untakes(space, ["ben"]);
		await rollsAt(space, 0.5);

		try {
			await benShares(space, id, { workspace: true });
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await offeredSince(space, offers, "ben")).toBe(1);
			const bens = heldAt(space) + 7500;

			// Each a change that hints them both: Ada's goes at once, and Ben's, waiting, stays his one.
			for (const reach of [{}, { workspace: true }, {}]) {
				// oxlint-disable-next-line no-await-in-loop -- each change follows the hand-over of the one before
				await benShares(space, id, reach);
				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await alarmIn(space)).toBe(heldAt(space));
				// oxlint-disable-next-line no-await-in-loop -- as above
				await runDurableObjectAlarm(workspaceStub(space));
				// oxlint-disable-next-line no-await-in-loop -- as above
				expect(await alarmIn(space)).toBe(bens);
			}

			expect(await hintedSince(space, mark, ["ada", "ben"])).toEqual(["ada", "ada", "ada", "ada"]);
			expect(await offeredSince(space, offers, "ben")).toBe(1);

			holdWorkspace(space, bens);
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await offeredSince(space, offers, "ben")).toBe(2);
		} finally {
			await untakes(space, []);
			await rollsAt(space, undefined);
		}
	});

	// It walks more than a batch of people through the port, a second here and six on GitHub's runner,
	// past vitest's 5 s there (run 49444883073), so it has its own time.
	it(
		"hands everyone else over past more people than a batch holds whom the port can't take",
		{ timeout: 30_000 },
		async () => {
			const untaken = peopleOf(ATTENTION_BATCH + 1);
			const last = `later-${crypto.randomUUID()}`;
			const space = await workspaceOf(last, ...untaken);
			const mark = await hintsTaken(space);
			const offers = await offersMade(space);
			const id = await askedBy(space, "ben");
			await untakes(space, [...untaken, "ben"]);

			try {
				await benShares(space, id, { workspace: true });

				for (let batch = 0; batch < 3; batch += 1) {
					// oxlint-disable-next-line no-await-in-loop -- each batch is the alarm's next run
					await runDurableObjectAlarm(workspaceStub(space));
				}

				expect(await hintedSince(space, mark, [last])).toEqual([last]);
				expect(await dueIn(space)).toEqual(["ben", ...untaken]);

				for (const person of ["ben", ...untaken]) {
					// oxlint-disable-next-line no-await-in-loop -- a read of what the port recorded
					expect(await offeredSince(space, offers, person)).toBe(1);
				}
			} finally {
				await untakes(space, []);
			}
		},
	);

	it("backs the store off from a port that dies of a batch, as from one that refuses it, at error", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		const mark = await hintsTaken(space);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		await portDies(space, true);
		await rollsAt(space, 0.5);

		try {
			await benShares(space, id, { workspace: true });
			await runDurableObjectAlarm(workspaceStub(space));
		} finally {
			await portDies(space, false);
			await rollsAt(space, undefined);
		}

		const refused = refusedIn(errors.mock.calls);
		errors.mockRestore();
		expect(await dueIn(space)).toEqual(["ada", "ben"]);
		expect(await alarmIn(space)).toBe(heldAt(space) + 7500);
		expect(refused).toEqual([
			expect.objectContaining({ "loopback.people": 2, "loopback.attempt": 1 }),
		]);

		holdWorkspace(space, heldAt(space) + 7500);
		await handOver(space);
		expect(await hintedSince(space, mark, ["ada", "ben"])).toEqual(["ada", "ben"]);
	});

	it("hands a batch over again once the port that never answered for it has had its time", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		const mark = await hintsTaken(space);
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		await benShares(space, id, { workspace: true });
		await portStalls(space, true);
		await rollsAt(space, 0.5);
		const sleeps = holdSleeps(space);

		try {
			const ran = runDurableObjectAlarm(workspaceStub(space));
			await vi.waitFor(() => expect(sleeps.asked).toContain(ANSWER_MS), { timeout: 3000 });
			sleeps.end();
			await ran;
		} finally {
			sleeps.end();
			await portStalls(space, false);
			await rollsAt(space, undefined);
		}

		const refused = refusedIn(warned.mock.calls);
		warned.mockRestore();
		expect(await dueIn(space)).toEqual(["ada", "ben"]);
		expect(await alarmIn(space)).toBe(heldAt(space) + 7500);
		expect(refused).toEqual([
			expect.objectContaining({ "loopback.people": 2, "loopback.attempt": 1 }),
		]);

		holdWorkspace(space, heldAt(space) + 7500);
		await handOver(space);
		expect(await hintedSince(space, mark, ["ada", "ben"])).toEqual(["ada", "ben"]);
	});

	it.each([
		["nothing", undefined],
		["no `untaken`", {}],
	])(
		"backs the store off from a port that answers %s, as from one that dies, and never loses its job to it",
		async (_, answer) => {
			const space = await workspaceOf("ada", "ben");
			const id = await askedBy(space, "ben");
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			await portAnswersWrongly(space, { answer });
			await rollsAt(space, 0.5);

			try {
				await benShares(space, id, { workspace: true });
				await runDurableObjectAlarm(workspaceStub(space));
			} finally {
				await portAnswersWrongly(space, undefined);
				await rollsAt(space, undefined);
			}

			const logged = errors.mock.calls;
			errors.mockRestore();
			expect(await dueIn(space)).toEqual(["ada", "ben"]);
			expect(await alarmIn(space)).toBe(heldAt(space) + 7500);
			expect(refusedIn(logged)).toEqual([
				expect.objectContaining({ "loopback.people": 2, "loopback.attempt": 1 }),
			]);
			// The refusal's line is the only one: the job never died.
			expect(logged).toHaveLength(1);
		},
	);

	it("keeps only those it handed over, once each, of the people a port answers as untaken", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		const warned = vi.spyOn(console, "warn");
		await portAnswers(space, ["ben", "ben", "someone-else"]);
		await rollsAt(space, 0.5);

		try {
			await benShares(space, id, { workspace: true });
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await dueIn(space)).toEqual(["ben"]);
			expect(await alarmIn(space)).toBe(heldAt(space) + 7500);
			expect(refusedIn(warned.mock.calls)).toEqual([
				expect.objectContaining({ "loopback.people": 1, "loopback.attempt": 1 }),
			]);

			await core().erase(space);
			expect(droppedIn(warned.mock.calls)).toContainEqual(
				expect.objectContaining({ "loopback.space.id": space, "loopback.attention.dropped": 1 }),
			);
		} finally {
			await portAnswers(space, undefined);
			await rollsAt(space, undefined);
			warned.mockRestore();
		}
	});

	it("keeps the back-off of someone the port couldn't take as the store starts again", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		const mark = await hintsTaken(space);
		const offers = await offersMade(space);
		await untakes(space, ["ben"]);
		await rollsAt(space, 0.5);

		try {
			await benShares(space, id, { workspace: true });
			await runDurableObjectAlarm(workspaceStub(space));
			const bens = heldAt(space) + 7500;
			await evictDurableObject(workspaceStub(space));

			await benShares(space, id, {});
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await hintedSince(space, mark, ["ada"])).toEqual(["ada", "ada"]);
			expect(await offeredSince(space, offers, "ben")).toBe(1);
			expect(await alarmIn(space)).toBe(bens);

			// His second wait, twice his first, as no restart forgets how often he wasn't taken.
			await evictDurableObject(workspaceStub(space));
			holdWorkspace(space, bens);
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await offeredSince(space, offers, "ben")).toBe(2);
			expect(await alarmIn(space)).toBe(bens + 15_000);
		} finally {
			await untakes(space, []);
			await rollsAt(space, undefined);
		}
	});

	it("makes everyone the registry holds due for an ask shared with the workspace, each time it changes", async () => {
		const space = await workspaceOf("ada", "ben", "cora");
		const id = await askedBy(space, "ben");

		await benShares(space, id, { workspace: true });
		expect(await dueIn(space)).toEqual(["ada", "ben", "cora"]);
		await handOver(space);

		ok(
			await core().Asks_reply(callerFor("ben", space), {
				id,
				owner: "ben",
				reply: { outcome: "dismissed" },
			}),
		);
		await drain(personStub(space, "ben"), "relay");
		expect(await dueIn(space)).toEqual(["ada", "ben", "cora"]);
	});

	it("makes no one an ask reaches due as an agent starts or stops following it, which is no one's Your turn", async () => {
		const space = await workspaceOf("ada", "ben", "cora");
		const id = await askedBy(space, "ben");
		await benShares(space, id, { workspace: true });
		await handOver(space);
		const ben = personStub(space, "ben");

		await run(personClientFor(space, "ben").followTask(id, 0));
		expect(await waitingIn(ben, "relay")).toBe(1);
		await drain(ben, "relay");
		expect(await dueIn(space)).toEqual([]);

		// A change that may move it, a follow queued after it, still hints them all.
		ok(
			await core().Asks_reply(callerFor("ben", space), {
				id,
				owner: "ben",
				reply: { outcome: "follow_up", question: "Which shade?" },
			}),
		);
		await run(personClientFor(space, "ben").followTask(id, 0));
		await drain(ben, "relay");
		expect(await dueIn(space)).toEqual(["ada", "ben", "cora"]);
	});

	it("makes those a follow-only relay newly reaches due, as after an audience change's relay row was dropped", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		const ben = personStub(space, "ben");

		ok(
			await core().Asks_setAudience(callerFor("ben", space), {
				id,
				owner: "ben",
				workspace: false,
				groups: [],
				canDecide: true,
				people: ["ada"],
			}),
		);

		// The audience change's row, dropped unsent, as the relay drops one refused for good.
		await runInDurableObject(ben, (_object, state) => {
			state.storage.sql.exec("DELETE FROM relay");
		});
		await handOver(space);

		await run(personClientFor(space, "ben").followTask(id, 0));
		await drain(ben, "relay");

		expect(await dueIn(space)).toEqual(["ada"]);
	});

	it("makes a sharee due as they snooze an ask shared with them and wake it, and no one as they archive one", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		await benShares(space, id, { people: ["ada"] });
		await handOver(space);
		const ada = callerFor("ada", space);

		ok(
			await core().Asks_snooze(ada, {
				id,
				owner: "ben",
				until: new Date(heldAt(space) + DAY).toISOString(),
			}),
		);
		expect(await dueIn(space)).toEqual(["ada"]);
		await handOver(space);

		ok(await core().Asks_wake(ada, { id, owner: "ben" }));
		expect(await dueIn(space)).toEqual(["ada"]);
		await handOver(space);

		// A wake of an ask they hadn't snoozed changes nothing.
		ok(await core().Asks_wake(ada, { id, owner: "ben" }));
		expect(await dueIn(space)).toEqual([]);
	});

	it("makes those a group's members change adds and removes due, every member as it goes, and no one as it is renamed", async () => {
		const space = await workspaceOf("ada", "ben", "cora", "dan");
		const ada = callerFor("ada", space);
		const id = await groupOf(space, ["ada", "cora"]);
		expect(await dueIn(space)).toEqual(["ada", "cora"]);
		await handOver(space);

		ok(await core().Groups_setMembers(ada, { id, members: ["cora", "dan"] }));
		expect(await dueIn(space)).toEqual(["ada", "dan"]);
		await handOver(space);

		ok(await core().Groups_rename(ada, { id, name: "Product" }));
		expect(await dueIn(space)).toEqual([]);

		ok(await core().Groups_remove(ada, { id }));
		expect(await dueIn(space)).toEqual(["cora", "dan"]);
	});

	it("makes a removed person due, and everyone their shared asks reached", async () => {
		const space = await workspaceOf("ada", "ben", "cora");
		const design = await groupOf(space, ["cora"]);
		const id = await askedBy(space, "ada");
		ok(
			await core().Asks_setAudience(callerFor("ada", space), {
				id,
				owner: "ada",
				workspace: false,
				groups: [design],
				canDecide: true,
				people: ["ben"],
			}),
		);
		await drain(personStub(space, "ada"), "relay");
		await handOver(space);

		await core().removePerson(space, "ada");
		expect(await dueIn(space)).toEqual(["ada", "ben", "cora"]);
	});
});

/** The asks a Your turn names, by owner and id, in order, for a test that doesn't read their order. */
const refsOf = (turn: { readonly yours: ReadonlyArray<{ owner: string; id: string }> }) =>
	turn.yours.map(({ owner, id }) => `${owner}/${id}`).toSorted();

/** Stores whose reads are kept, as `peopleUnder` reads them: everyone, and one group's members. */
const readStores = (reads: Array<string>) =>
	Layer.mergeAll(
		// SAFETY: `peopleUnder` reads `list` alone of the registry.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a stand-in for the one read the rule makes of the registry; a whole store would take its SQL
		Layer.succeed(PeopleStore, {
			list: Effect.sync(() => {
				reads.push("everyone");

				return ["ada", "bo"];
			}),
		} as unknown as PeopleStore["Service"]),
		// SAFETY: `peopleUnder` reads `members` alone of the groups.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a stand-in for the one read the rule makes of the groups; a whole store would take its SQL
		Layer.succeed(GroupStore, {
			members: (id: string) =>
				Effect.sync(() => {
					reads.push(`group ${id}`);

					return ["dee"];
				}),
		} as unknown as GroupStore["Service"]),
	);

describe("the people a hint reaches (peopleUnder)", () => {
	it("reads the registry and the groups only where the host gives a port, so a deployment with none reads nothing", async () => {
		const reads: Array<string> = [];
		const principals = [EVERYONE, groupPrincipal("g1"), personPrincipal("cy")];

		expect(
			await Effect.runPromise(peopleUnder(principals).pipe(Effect.provide(readStores(reads)))),
		).toEqual([]);
		expect(reads).toEqual([]);

		const port = Layer.succeed(
			Attention,
			Attention.of({ publish: () => Effect.succeed({ untaken: [] }) }),
		);

		expect(
			await Effect.runPromise(
				peopleUnder(principals).pipe(Effect.provide(Layer.merge(readStores(reads), port))),
			),
		).toEqual(["ada", "bo", "dee", "cy"]);
		expect(reads).toEqual(["everyone", "group g1"]);
	});
});

describe("a person's Your turn, as the core answers a host (attention)", () => {
	it("names the open asks their inbox lists as theirs, their own and those shared with them to decide, and when a snoozed one wakes", async () => {
		const space = await workspaceOf("ada", "ben");
		const ada = callerFor("ada", space);
		const mine = await askedBy(space, "ada");
		const snoozed = await askedBy(space, "ada");
		const until = new Date(heldAt(space) + DAY).toISOString();
		ok(await core().Asks_snooze(ada, { id: snoozed, owner: "ada", until }));
		const closed = await askedBy(space, "ada");
		ok(await core().Asks_reply(ada, { id: closed, owner: "ada", reply: { outcome: "dismissed" } }));
		const toDecide = await askedBy(space, "ben");
		await benShares(space, toDecide, { people: ["ada"] });
		const toSee = await askedBy(space, "ben");

		ok(
			await core().Asks_setAudience(callerFor("ben", space), {
				id: toSee,
				owner: "ben",
				workspace: false,
				groups: [],
				canDecide: false,
				people: ["ada"],
			}),
		);
		await drain(personStub(space, "ben"), "relay");

		const turn = await core().attention(space, "ada");

		expect(refsOf(turn)).toEqual([`ada/${mine}`, `ben/${toDecide}`].toSorted());
		expect(turn.wakes).toBe(until);
	});

	it("reads every page of their open asks", async () => {
		const space = await workspaceOf("ada", "ben");
		const opened: Array<string> = [];

		for (let ask = 0; ask < PAGE_SIZE + 1; ask += 1) {
			// oxlint-disable-next-line no-await-in-loop -- each ask opens in turn, as an agent's do
			opened.push(`ada/${await askedBy(space, "ada")}`);
		}

		const shared = await askedBy(space, "ben");
		await benShares(space, shared, { people: ["ada"] });

		const turn = await core().attention(space, "ada");

		expect(refsOf(turn)).toEqual([...opened, `ben/${shared}`].toSorted());
		expect(turn.wakes).toBeUndefined();
	});

	it("answers nothing for someone the registry doesn't hold, though an ask is shared with everyone, and reaches no store of theirs", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		await benShares(space, id, { workspace: true });
		const made = peopleMade.length;

		expect(await core().attention(space, "nobody")).toEqual({ yours: [] });
		expect(peopleMade.slice(made)).not.toContain(personName(space, "nobody"));
		expect(
			await runInDurableObject(workspaceStub(space), (_object, state) =>
				state.storage.sql
					.exec<{ person: string }>("SELECT person FROM people ORDER BY person")
					.toArray()
					.map((row) => row.person),
			),
		).toEqual(["ada", "ben"]);
	});

	it("answers nothing for someone removed, though an ask they may decide is shared with everyone", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		await benShares(space, id, { workspace: true });
		expect(refsOf(await core().attention(space, "ada"))).toEqual([`ben/${id}`]);

		await core().removePerson(space, "ada");

		expect(await core().attention(space, "ada")).toEqual({ yours: [] });
	});

	it("fails as a store that didn't answer when an owner's store can't be read, rather than leave their asks out", async () => {
		const space = await workspaceOf("ada", "ben");
		const id = await askedBy(space, "ben");
		await benShares(space, id, { people: ["ada"] });
		refuseReadingTheirs(space);

		const answered = await rawCore().attention(space, "ada", 2);

		expect(answered).toMatchObject({ rpc: 2, ok: false, error: { code: "StoreUnreachable" } });
	});
});

describe("a person's first call in a workspace", () => {
	it("makes them due as the registry takes them, and no one as it takes them again", async () => {
		const space = crypto.randomUUID();
		holdWorkspace(space, Date.now() + DAY);
		ok(await core().Snapshots_read(callerFor("ada", space), {}));

		expect(await dueIn(space)).toEqual(["ada"]);
		await handOver(space);

		ok(await core().Snapshots_read(callerFor("ada", space), {}));
		expect(await dueIn(space)).toEqual([]);
	});
});

/** Whether the attention port takes what it's handed, as every store here shares it. */
const portTakes = (space: string, takes: boolean) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.hinting = takes;
	});

/** The people the attention port can't take now, as every store here shares it: none, unless named. */
const untakes = (space: string, people: ReadonlyArray<string>) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.untaking.clear();

		for (const person of people) {
			object.recording.untaking.add(person);
		}
	});

/** Has the attention port answer each batch it takes with something its type rules out, or rightly again. */
const portAnswersWrongly = (
	space: string,
	wrongly: { readonly answer: object | undefined } | undefined,
) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.wrongly = wrongly;
	});

/** Whether the attention port dies of what it's handed, as every store here shares it. */
const portDies = (space: string, dies: boolean) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.dying = dies;
	});

/** Has the attention port answer these as untaken whatever it's handed, or what it can't take. */
const portAnswers = (space: string, untaken: ReadonlyArray<string> | undefined) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.answering = untaken;
	});

/** The roll every store here draws its back-offs by, or a random one each time when none. */
const rollsAt = (space: string, roll: number | undefined) =>
	runInDurableObject(workspaceStub(space), (object: Space) => {
		object.recording.roll = roll;
	});

/** When the workspace's store's alarm is set for, if it is. */
const alarmIn = (space: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) => state.storage.getAlarm());

/** How many batches the attention port was handed, of any store's: a mark to read on from. */
const offersMade = (space: string) =>
	runInDurableObject(workspaceStub(space), (object: Space) => object.recording.offered.length);

/** How often the port was handed `person` since `mark`, whether it took them or not. */
const offeredSince = (space: string, mark: number, person: string) =>
	runInDurableObject(
		workspaceStub(space),
		(object: Space) =>
			object.recording.offered
				.slice(mark)
				.flat()
				.filter((offered) => offered === person).length,
	);

/** How many hints the attention port has taken, of any store's: a mark to read on from. */
const hintsTaken = (space: string) =>
	runInDurableObject(workspaceStub(space), (object: Space) => object.recording.hinted.length);

/** Each of `people` the port took in a batch since `mark`, once for each time it took them. */
const hintedSince = (space: string, mark: number, people: ReadonlyArray<string>) =>
	runInDurableObject(workspaceStub(space), (object: Space) =>
		object.recording.hinted
			.slice(mark)
			.flat()
			.filter((person) => people.includes(person))
			.toSorted(),
	);

/** A line the core wrote that a store erased hints it couldn't hand over, and how many. */
interface DroppedLine {
	readonly event?: string;
	readonly message?: string;
	readonly "loopback.space.id"?: string;
	readonly "loopback.attention.dropped"?: number;
}

/** The `core.attention_dropped` lines among what a console spy took. */
const droppedIn = (calls: ReadonlyArray<ReadonlyArray<unknown>>) =>
	calls.flatMap(([line]): Array<DroppedLine> => {
		const written: DroppedLine | undefined = Predicate.isObject(line) ? line : undefined;

		return written?.event === EVENTS.attentionDropped ? [written] : [];
	});

/** A line the core wrote that the port didn't take a batch, or some of one. */
interface RefusedLine {
	readonly event?: string;
	readonly "loopback.people"?: number;
	readonly "loopback.attempt"?: number;
}

/** The `core.attention_refused` lines among what a console spy took. */
const refusedIn = (calls: ReadonlyArray<ReadonlyArray<unknown>>) =>
	calls.flatMap(([line]): Array<RefusedLine> => {
		const written: RefusedLine | undefined = Predicate.isObject(line) ? line : undefined;

		return written?.event === EVENTS.attentionRefused ? [written] : [];
	});

/** `count` people of a test's own. */
const peopleOf = (count: number) =>
	Array.from({ length: count }, () => `erased-${crypto.randomUUID()}`).toSorted();

describe("a workspace's erasure", () => {
	it("hands everyone its registry holds to the attention port, once, before its store goes", async () => {
		const people = peopleOf(2);
		const space = await workspaceOf(...people);
		const mark = await hintsTaken(space);

		await core().erase(space);

		expect(await hintedSince(space, mark, people)).toEqual(people);
	});

	it("erases while the port refuses, handing over nothing: the hints it held are dropped, counted in one warning, and nothing is an error", async () => {
		const people = peopleOf(2);
		const space = await workspaceOf(...people);
		const mark = await hintsTaken(space);
		const warned = vi.spyOn(console, "warn");
		const errors = vi.spyOn(console, "error");

		await portTakes(space, false);

		try {
			await core().erase(space);
		} finally {
			await portTakes(space, true);
		}

		const dropped = droppedIn(warned.mock.calls);
		const errored = errors.mock.calls.length;
		warned.mockRestore();
		errors.mockRestore();

		expect(await hintedSince(space, mark, people)).toEqual([]);
		expect(await dueIn(space)).toEqual([]);
		// The workspace's store dropped both people's hints, in one line naming the workspace.
		expect(dropped).toContainEqual(
			expect.objectContaining({ "loopback.space.id": space, "loopback.attention.dropped": 2 }),
		);
		expect(errored).toBe(0);

		// It was erased whole: a second erasure finds no one to hint.
		await core().erase(space);
		expect(await hintedSince(space, mark, people)).toEqual([]);
	});

	it("answers what it's asked while it waits for the port", async () => {
		const people = peopleOf(1);
		const space = await workspaceOf(...people);
		const ended: Array<string> = [];
		const before = await stalledIn(space);

		tightenDrain(space, 3000);
		await portStalls(space, true);

		try {
			const erasing = core()
				.erase(space)
				.then(() => ended.push("erased"));

			await vi.waitFor(async () => expect(await stalledIn(space)).toBeGreaterThan(before), 2500);
			// Its alarm may have handed over the first: by now the erasure waits for the port.
			await scheduler.wait(500);
			await run(spaceClientFor(space).people());
			ended.push("answered");
			await erasing;
		} finally {
			await portStalls(space, false);
			loosenDrain(space);
		}

		expect(ended).toEqual(["answered", "erased"]);
	});

	it.each([
		["with time of its own", 1500],
		["as the budget ends", 50],
	])(
		"erases once a port that doesn't answer a batch begun %s is given up on, dropping its hints, at warn",
		async (_when, budget) => {
			const people = peopleOf(1);
			const space = await workspaceOf(...people);
			const warned = vi.spyOn(console, "warn");

			tightenDrain(space, budget);
			await portStalls(space, true);

			try {
				await core().erase(space);
			} finally {
				await portStalls(space, false);
				loosenDrain(space);
			}

			const dropped = droppedIn(warned.mock.calls);
			warned.mockRestore();

			expect(await dueIn(space)).toEqual([]);
			expect(dropped).toContainEqual(
				expect.objectContaining({ "loopback.space.id": space, "loopback.attention.dropped": 1 }),
			);
		},
	);

	it.each([
		[
			"dies of a defect of its own",
			(space: string) => portDies(space, true),
			(space: string) => portDies(space, false),
		],
		[
			"answers no `untaken`",
			(space: string) => portAnswersWrongly(space, { answer: {} }),
			(space: string) => portAnswersWrongly(space, undefined),
		],
	])(
		"erases while the port %s, dropping its hints, counted in one error",
		async (_, breaks, mends) => {
			const people = peopleOf(2);
			const space = await workspaceOf(...people);
			const warned = vi.spyOn(console, "warn");
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			await breaks(space);

			try {
				await core().erase(space);
			} finally {
				await mends(space);
			}

			const dropped = droppedIn(errors.mock.calls);
			const asWarnings = droppedIn(warned.mock.calls);
			warned.mockRestore();
			errors.mockRestore();

			expect(await dueIn(space)).toEqual([]);
			expect(dropped).toContainEqual(
				expect.objectContaining({ "loopback.space.id": space, "loopback.attention.dropped": 2 }),
			);
			expect(asWarnings).toEqual([]);
		},
	);

	it("hands everyone the port can take over as it erases, past those it can't, dropping only those", async () => {
		const people = peopleOf(3);
		const space = await workspaceOf(...people);
		const mark = await hintsTaken(space);
		const [untaken = ""] = people;
		const warned = vi.spyOn(console, "warn");

		await untakes(space, [untaken]);

		try {
			await core().erase(space);
		} finally {
			await untakes(space, []);
		}

		const dropped = droppedIn(warned.mock.calls);
		warned.mockRestore();

		expect(await hintedSince(space, mark, people)).toEqual(people.slice(1));
		expect(dropped).toContainEqual(
			expect.objectContaining({ "loopback.space.id": space, "loopback.attention.dropped": 1 }),
		);
	});

	it("hands over someone still waiting out their back-off, as no later hand-over will", async () => {
		const people = peopleOf(2);
		const space = await workspaceOf(...people);
		const [waiting = ""] = people;
		const mark = await hintsTaken(space);
		const owner = callerFor(waiting, space);
		const { id } = ok(await core().Groups_create(owner, { name: "Design" })).body;
		ok(await core().Groups_setMembers(owner, { id, members: people }));
		await untakes(space, [waiting]);

		try {
			await runDurableObjectAlarm(workspaceStub(space));
		} finally {
			await untakes(space, []);
		}

		expect(await dueIn(space)).toEqual([waiting]);
		expect(await alarmIn(space)).toBeGreaterThan(heldAt(space));

		// Past the erasure's begin, which hints everyone again, and leaves the one waiting as they are.
		await core().erase(space);
		expect(await hintedSince(space, mark, [waiting])).toEqual([waiting]);
	});

	it(
		"hands over what its time allows, then erases, dropping the rest, counted",
		{ timeout: 30_000 },
		async () => {
			const people = peopleOf(ATTENTION_BATCH + 1);
			const space = await workspaceOf(...people);
			const mark = await hintsTaken(space);
			const warned = vi.spyOn(console, "warn");

			tightenDrain(space);

			try {
				// One batch, then the budget is spent with one person left.
				await core().erase(space);
			} finally {
				loosenDrain(space);
			}

			const dropped = droppedIn(warned.mock.calls);
			warned.mockRestore();

			expect(await hintedSince(space, mark, people)).toHaveLength(ATTENTION_BATCH);
			expect(await dueIn(space)).toEqual([]);
			expect(dropped).toContainEqual(
				expect.objectContaining({ "loopback.space.id": space, "loopback.attention.dropped": 1 }),
			);
		},
	);
});
