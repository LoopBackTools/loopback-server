import type { QuestionInput } from "@loopbacktools/contract";
import { describe, expect, it } from "@effect/vitest";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect, Exit } from "effect";
import { HOOK_TTL_MS } from "../../src/core/domain/hooks.ts";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import { personClient, personName } from "../../src/core/space/rpc.ts";
import { Host } from "../../src/core/space/services.ts";
import { transaction } from "../../src/core/space/storage.ts";
import type { Transactions } from "../../src/core/space/storage.ts";
import { holdWorkspace } from "./clock.ts";
import {
	dieAtCommit,
	drain,
	inStore,
	personClientFor,
	personStub,
	workspaceStub,
} from "./stores.ts";
import type { FailingAlarmPerson, RecordingPerson } from "./worker.ts";

const OWNER = { id: "owner" };

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "alarm",
};

/** The owner's store in a workspace of its own. */
const fresh = () => {
	const name = crypto.randomUUID();

	return {
		workspace: name,
		stub: personStub(name, OWNER.id),
		space: personClientFor(name, OWNER.id),
	};
};

const DAY = 24 * 60 * 60_000;

/**
 * Holds the clock of the stores of `space` a day ahead, so what a change makes due now is set a day
 * out in real time, and runs only when a test runs the store's alarm. Answers the moment held.
 */
const holdTheClock = (space: string) => {
	const at = Date.now() + DAY;
	holdWorkspace(space, at);

	return at;
};

/** The owner's answer to the colour question: Red. */
const red = {
	outcome: "answered" as const,
	version: 1,
	answers: [{ question: "1", selected: ["Red"] }],
};

/** The owner, replying from their inbox. */
const IN_PERSON = { id: OWNER.id, name: "Owner" };

const alarmOf = (stub: DurableObjectStub) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

const followedUntil = (stub: DurableObjectStub, askId: string) =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql
				.exec<{ followed_until: string | null }>(
					"SELECT followed_until FROM asks WHERE id = ?",
					askId,
				)
				.one().followed_until,
	);

describe("a store's alarm", () => {
	it("drops the alarm when the only follow is cancelled", async () => {
		const { stub, space } = fresh();

		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		expect(await alarmOf(stub)).not.toBeNull();
		await Effect.runPromise(space.cancelTask(ask.id, 0));
		expect(await alarmOf(stub)).toBeNull();
	});

	it("runs every job once the object has restarted", async () => {
		const { stub, space } = fresh();

		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		await runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec(
				"UPDATE asks SET followed_until = ? WHERE id = ?",
				new Date(Date.now() - 1000).toISOString(),
				ask.id,
			);
		});
		await evictDurableObject(stub);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await followedUntil(stub, ask.id)).toBeNull();
		expect(await alarmOf(stub)).toBeNull();
	});

	it("moves the alarm later when a poll pushes the stored end back", async () => {
		const { workspace, stub, space } = fresh();

		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const start = Date.now();
		holdWorkspace(workspace, start);
		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		const first = await alarmOf(stub);
		holdWorkspace(workspace, start + 70_000);
		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		const second = await alarmOf(stub);
		expect(first).not.toBeNull();
		expect(second).toBeGreaterThan(first ?? 0);
	});

	it("ends a follow within a minute of the last poll", async () => {
		const { workspace, stub, space } = fresh();

		const ask = await Effect.runPromise(
			space.open({ actor: OWNER, kind: "question", input: colour }),
		);

		const start = Date.now();
		holdWorkspace(workspace, start);
		await Effect.runPromise(space.followTask(ask.id, 0, POLL_INTERVALS));
		expect((await Effect.runPromise(space.get(ask.id))).waiting).toBe(true);
		// The poll's own lease is 12 s; the stored end, which a restarted store would go by,
		// runs ahead of it by at most a minute, and the alarm is set for it.
		const lease = POLL_INTERVALS[0] + 10_000;
		const alarm = await alarmOf(stub);
		expect(alarm).not.toBeNull();
		expect((alarm ?? 0) - start).toBeLessThanOrEqual(lease + 60_000);
		// Between the two, the store itself knows the agent has gone.
		holdWorkspace(workspace, start + lease + 1000);
		expect((await Effect.runPromise(space.get(ask.id))).waiting).toBe(false);
		holdWorkspace(workspace, alarm ?? 0);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await followedUntil(stub, ask.id)).toBeNull();
		expect((await Effect.runPromise(space.get(ask.id))).waiting).toBe(false);
	});

	it("sets the outbox's alarm with the change, so a store that dies as it commits hands it over", async () => {
		const space = crypto.randomUUID();
		holdTheClock(space);
		const stub = exports.RecordingPerson.getByName(personName(space, OWNER.id));
		await runInDurableObject(stub, (object: RecordingPerson) => {
			object.recording.accepting = true;
		});

		const store = personClient(() => stub, {
			revision: REVISION,
			reader: { id: OWNER.id, groups: [] },
			store: { space, person: OWNER.id },
		});

		const ask = await Effect.runPromise(
			store.open({ actor: OWNER, kind: "question", input: colour }),
		);

		await drain(stub, "outbox");
		expect(await alarmOf(stub)).toBeNull();

		const restore = await dieAtCommit(stub);
		await Effect.runPromise(Effect.exit(store.reply(ask.id, red, IN_PERSON)));
		await restore();
		await evictDurableObject(stub);
		// The reply's rows are there, and so is the alarm that hands them over.
		expect(await alarmOf(stub)).not.toBeNull();
		await drain(stub, "outbox");

		const published = await runInDurableObject(stub, (object: RecordingPerson) =>
			object.recording.published
				.flat()
				.filter((change) => change.workspace === space)
				.map((change) => change.type),
		);

		expect(published).toEqual(["opened", "replied", "closed"]);
	});

	it("sets the relay's alarm with the change, so a store that dies as it commits sends it", async () => {
		const space = crypto.randomUUID();
		holdTheClock(space);

		const { stub, space: store } = {
			stub: personStub(space, OWNER.id),
			space: personClientFor(space, OWNER.id),
		};

		const ask = await Effect.runPromise(
			store.open({ actor: OWNER, kind: "question", input: colour }),
		);

		await Effect.runPromise(
			store.setAudience(ask.id, { workspace: true, groups: [], canDecide: false }, IN_PERSON, true),
		);
		await drain(stub, "relay");
		expect(await alarmOf(stub)).toBeNull();

		const restore = await dieAtCommit(stub);
		await Effect.runPromise(Effect.exit(store.reply(ask.id, red, IN_PERSON)));
		await restore();
		await evictDurableObject(stub);
		// The reply's relay row is there, and so is the alarm that sends it.
		expect(await alarmOf(stub)).not.toBeNull();
		await drain(stub, "relay");

		const pointers = await runInDurableObject(workspaceStub(space), (_object, state) =>
			state.storage.sql
				.exec<{ principal: string; state: number; askId: string }>(
					"SELECT principal, state, ask_id AS askId FROM shared",
				)
				.toArray(),
		);

		expect(pointers).toEqual([{ principal: "w", state: 1, askId: ask.id }]);
	});

	it("sets the alarm for a change after one whose transaction failed once it had set it", async () => {
		const space = crypto.randomUUID();
		const held = holdTheClock(space);

		const { stub, space: store } = {
			stub: personStub(space, OWNER.id),
			space: personClientFor(space, OWNER.id),
		};

		const ask = await Effect.runPromise(
			store.open({ actor: OWNER, kind: "question", input: colour }),
		);

		await Effect.runPromise(
			store.setAudience(ask.id, { workspace: true, groups: [], canDecide: false }, IN_PERSON, true),
		);
		await drain(stub, "relay");
		expect(await alarmOf(stub)).toBeNull();

		// A change's transaction that sets the relay's alarm and then fails, run in the store as its
		// operations run: the alarm goes back with its rows.
		const died = await runInDurableObject(stub, async (object) => {
			// SAFETY: every store has a protected run, which runs an effect in the store as its
			// operations run, with its own services.
			// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the test runs an effect in the store through its protected run, which no public type names; making it public would change the published Person's API, and no check could tell the store's protected run apart
			const runner = object as unknown as {
				run<A>(effect: Effect.Effect<A, never, Transactions | Host>): Promise<A>;
			};

			const exit = await runner.run(
				Effect.exit(
					Effect.gen(function* () {
						const host = yield* Host;

						return yield* transaction(
							Effect.andThen(
								host.arm("relay", held),
								Effect.die(new Error("The change failed after setting its alarm.")),
							),
						);
					}),
				),
			);

			return Exit.hasDies(exit);
		});

		expect(died).toBe(true);
		expect(await alarmOf(stub)).toBeNull();

		// The next change to the shared ask sets it, as a change does.
		await Effect.runPromise(store.reply(ask.id, red, IN_PERSON));
		expect(await alarmOf(stub)).toBe(held);
	});

	it("sets a job's time from inside a store transaction without waiting on the transaction", async () => {
		const { stub } = fresh();
		const at = Date.now() + DAY;

		// A change's transaction that sets the follows job's time, run in the store as its operations
		// run. Setting it asks the hooks job, whose time a store just started doesn't know, for its
		// own: a read of the store the transaction holds.
		const setting = inStore(
			stub,
			OWNER.id,
			Effect.gen(function* () {
				const host = yield* Host;

				yield* transaction(host.due("follows", at));
			}),
		).then(() => "set" as const);

		const waited = new Promise<"still waiting">((resolve) => {
			setTimeout(() => resolve("still waiting"), 1000);
		});

		expect(await Promise.race([setting, waited])).toBe("set");
		// Committed, the alarm is set for it: no other job has a time.
		expect(await alarmOf(stub)).toBe(at);
	});

	it("sets a permission prompt's expiry alarm with its ask, so a self-hosted store that dies as it commits still closes it", async () => {
		const space = crypto.randomUUID();
		const held = holdTheClock(space);

		const { stub, space: store } = {
			stub: personStub(space, OWNER.id),
			space: personClientFor(space, OWNER.id),
		};

		// The store knows whose it is: its first call records that, in a transaction of its own.
		await Effect.runPromise(store.page("open", null, 1));
		expect(await alarmOf(stub)).toBeNull();

		const restore = await dieAtCommit(stub);
		await Effect.runPromise(
			Effect.exit(
				store.permission({
					actor: OWNER,
					input: {
						tool: "Bash",
						input: JSON.stringify({ command: "pnpm test", description: "Run the tests" }),
						session: "session-1",
						cwd: "/Users/owner/projects/alarm",
					},
				}),
			),
		);
		await restore();
		await evictDurableObject(stub);

		// The prompt's ask is there, and so is the alarm that closes it an hour on.
		const prompts = await runInDurableObject(stub, (_object, state) =>
			state.storage.sql
				.exec<{ hook: string; status: string }>("SELECT hook, status FROM asks")
				.toArray(),
		);

		expect(prompts).toEqual([{ hook: "permission", status: "awaiting_human" }]);
		expect(await alarmOf(stub)).toBe(held + HOOK_TTL_MS);
	});

	it("sets the alarm on a store's first call after it wakes, for what it holds that nothing made due since", async () => {
		const space = crypto.randomUUID();
		const held = holdTheClock(space);

		const { stub, space: store } = {
			stub: personStub(space, OWNER.id),
			space: personClientFor(space, OWNER.id),
		};

		await Effect.runPromise(
			store.permission({
				actor: OWNER,
				input: {
					tool: "Bash",
					input: JSON.stringify({ command: "pnpm test", description: "Run the tests" }),
					session: "session-1",
					cwd: "/Users/owner/projects/alarm",
				},
			}),
		);

		// As a store whose code set no alarm for what it holds: its prompt is open, and no alarm is set.
		await runInDurableObject(stub, (_object, state) => state.storage.deleteAlarm());
		await evictDurableObject(stub);
		expect(await alarmOf(stub)).toBeNull();

		// Woken by a call that makes nothing due, as an inbox's list is, it sets the alarm the prompt
		// needs, an hour after it opened.
		await Effect.runPromise(store.page("open", null, 1));
		expect(await alarmOf(stub)).toBe(held + HOOK_TTL_MS);
	});

	it("keeps a job's sooner time when a change arms it again for later, so its alarm is never put off", async () => {
		const space = crypto.randomUUID();
		const held = holdTheClock(space);
		const stub = personStub(space, OWNER.id);
		// The store knows whose it is: its first call records that.
		await Effect.runPromise(personClientFor(space, OWNER.id).page("open", null, 1));

		await inStore(
			stub,
			OWNER.id,
			Effect.gen(function* () {
				const host = yield* Host;
				// Every job's time known, as once the follows job has told its own.
				yield* host.due("follows", null);
				// Two changes in a row arm the relay, for now and for a moment later.
				yield* transaction(host.arm("relay", held));
				yield* transaction(host.arm("relay", held + 5));
				// Another job tells its time: the alarm is set for the earliest any job holds.
				yield* host.due("hooks", null);
			}),
		);

		expect(await alarmOf(stub)).toBe(held);
	});

	it("never pushes an earlier alarm later as it sets a failed one again", async () => {
		const space = crypto.randomUUID();
		const held = holdTheClock(space);
		const stub = exports.FailingAlarmPerson.getByName(personName(space, OWNER.id));
		await runInDurableObject(stub, (object: FailingAlarmPerson) => {
			object.recording.accepting = true;
		});

		const store = personClient(() => stub, {
			revision: REVISION,
			reader: { id: OWNER.id, groups: [] },
			store: { space, person: OWNER.id },
		});

		// The ask's change sets the outbox's alarm for now, the held moment, a day out in real time.
		const ask = await Effect.runPromise(
			store.open({ actor: OWNER, kind: "question", input: colour }),
		);

		expect(await alarmOf(stub)).toBe(held);
		await runInDurableObject(stub, (object: FailingAlarmPerson) => {
			object.holdReady();
		});

		// The alarm fires, and is gone, and holds as the store gets ready.
		const alarmed = runDurableObjectAlarm(stub);
		await runInDurableObject(stub, (object: FailingAlarmPerson) => object.readyHeld);
		// Meanwhile the person replies: a change, which sets the outbox's alarm for now again.
		await Effect.runPromise(store.reply(ask.id, red, IN_PERSON));
		await runInDurableObject(stub, (object: FailingAlarmPerson) => {
			object.failReady();
		});

		expect(await alarmed).toBe(true);
		// The alarm that failed is set again ten seconds on only if nothing is due before then: the
		// reply's is.
		expect(await alarmOf(stub)).toBe(held);
	});
});
