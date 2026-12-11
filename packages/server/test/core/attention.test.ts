import type { Actor, QuestionInput } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { AttentionStore } from "../../src/core/space/attention.ts";
import { personClient, personName } from "../../src/core/space/rpc.ts";
import { heldAt, holdWorkspace } from "./clock.ts";
import { inStore, personClientFor, personStub, waitingIn } from "./stores.ts";
import type { RecordingPerson } from "./worker.ts";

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

/** When the store's alarm is set for, if it is. */
const alarmOf = ({ stub }: Recorded) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

describe("a person's store's hints to the attention port", () => {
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
		await run(store.open(question(actor, "Ship it?")));

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await waitingIn(stub, "attention")).toBe(1);
		expect(await hinted(recorded)).toEqual([]);

		const retry = (await alarmOf(recorded)) ?? 0;
		expect(retry).toBeGreaterThanOrEqual(heldAt(recorded.space) + 10_000);

		await run(store.open(question(actor, "Merge it?")));
		expect(await alarmOf(recorded)).toBe(retry);

		await hinting(recorded, true);
		holdWorkspace(recorded.space, retry);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await hinted(recorded)).toEqual([[person]]);
		expect(await waitingIn(stub, "attention")).toBe(0);
	});

	it("keeps a person made due again while a batch naming them was out", async () => {
		const { stub, person } = await recording();

		const kept = await inStore(
			stub,
			person,
			Effect.gen(function* () {
				const due = yield* AttentionStore;
				yield* due.add([person, "someone-else"]);
				const out = yield* due.next(100);
				yield* due.add([person]);
				yield* due.done(out);

				return yield* due.next(100);
			}),
		);

		expect(kept.map((row) => row.person)).toEqual([person]);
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
