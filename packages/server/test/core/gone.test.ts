import type { Ask, PlanReviewInput, QuestionInput, Reply } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ReplyInvalid } from "../../src/core/domain/errors.ts";
import { POLL_INTERVALS } from "../../src/core/domain/polling.ts";
import type { Wait } from "../../src/rpc/index.ts";
import type { AlarmJob } from "../../src/core/space/alarm.ts";
import { jobsHook } from "../../src/core/space/object.ts";
import { personClient, personName } from "../../src/core/space/rpc.ts";
import { AskStore } from "../../src/core/space/store.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace } from "./clock.ts";
import { drain, inStore, personClientFor, personStub } from "./stores.ts";
import type { RecordingPerson } from "./worker.ts";

/**
 * An ask on its agent's move (`awaiting_agent`) whose agent has gone: no wait open on it, and no
 * task's following, the same test as whether an agent waits on it. It closes on its own an hour after
 * the agent was last there, or after the person's reply that left it so when no agent was there then,
 * as the agent's close, "The agent didn't respond", origin `expiry`. Every test holds its own
 * workspace's clock a day ahead, so an alarm a change sets runs only when the test runs it.
 */

const OWNER = { id: "owner" };

/** The owner, replying from their inbox. */
const IN_PERSON = { id: OWNER.id, name: "Owner" };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * How long after an agent's last written wait a call made again with its arguments rejoins its ask
 * (`rejoinableSince`): an hour and ten minutes. An ask on its agent's move closes no sooner than
 * the moment after.
 */
const REJOINABLE = 70 * MINUTE;

/** What the person sees an ask whose agent has gone closed with. */
const GONE = "The agent didn't respond";

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "gone",
};

const askedBack: Reply = { outcome: "follow_up", question: "Which red do you mean?" };

const iso = (ms: number) => new Date(ms).toISOString();

/** The owner's store in a workspace of its own, its clock held a day ahead, at `start`. */
const fresh = () => {
	const workspace = crypto.randomUUID();
	const start = Date.now() + DAY;
	holdWorkspace(workspace, start);

	return {
		workspace,
		start,
		stub: personStub(workspace, OWNER.id),
		space: personClientFor(workspace, OWNER.id),
		/** Holds the store's clock at `moment` (ms) from now on. */
		at: (moment: number) => {
			holdWorkspace(workspace, moment);
		},
	};
};

type Fresh = ReturnType<typeof fresh>;

const opened = ({ space }: Pick<Fresh, "space">, input: QuestionInput = colour) =>
	Effect.runPromise(space.open({ actor: OWNER, kind: "question", input }));

const reply = ({ space }: Pick<Fresh, "space">, askId: string, given: Reply = askedBack) =>
	Effect.runPromise(space.reply(askId, given, IN_PERSON));

const read = ({ space }: Pick<Fresh, "space">, askId: string): Promise<Ask> =>
	Effect.runPromise(space.get(askId));

/** The ask's status, and the last turn of its thread, its time left out. */
const standing = async (store: Pick<Fresh, "space">, askId: string) => {
	const ask = await read(store, askId);
	const { at: _at, ...last } = ask.thread.at(-1) ?? { at: "" };

	return { status: ask.status, last };
};

/** How an ask whose agent has gone stands once it has closed. */
const closedAsGone = {
	status: "closed",
	last: { author: "agent", closed: GONE, origin: "expiry" },
};

/** When an agent was last written down as waiting on the ask, as stored. */
const stamped = (stub: Fresh["stub"], askId: string) =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql
				.exec<{ last: string | null }>(
					"SELECT last_waited_at AS last FROM asks WHERE id = ?",
					askId,
				)
				.one().last,
	);

const alarmOf = (stub: Fresh["stub"]) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

/**
 * Runs the store's alarm at `moment`, as a store started again runs it: every job runs, each by what
 * it finds then.
 */
const alarmAt = async (store: Fresh, moment: number) => {
	store.at(moment);
	await evictDurableObject(store.stub);
	await runDurableObjectAlarm(store.stub);
};

/** An agent's wait on the ask, as a Worker opens one: a socket the store holds until it closes. */
const waitOn = async (stub: Fresh["stub"], askId: string, afterSeq = 0) => {
	const response = await stub.fetch(`http://space/wait/${askId}/${afterSeq}`, {
		headers: { Upgrade: "websocket" },
	});

	const socket = response.webSocket;

	if (response.status !== 101 || socket === null) {
		throw new Error(`HTTP ${response.status}`);
	}

	socket.accept();

	return socket;
};

/**
 * The agent's wait closes, at `moment`, the store's clock held there until the store has heard it:
 * until it has written down that the agent was there then, or, past fifty tries, the test goes on to
 * find what it did write.
 */
const leaves = async (store: Fresh, askId: string, socket: WebSocket, moment: number) => {
	store.at(moment);
	socket.close(1000, "Done.");

	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		if ((await stamped(store.stub, askId)) === iso(moment)) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await new Promise((resolve) => {
			setTimeout(resolve, 50);
		});
	}
};

/** Each of the person's replies on the ask: whether a call was handed it, and whether it was voided. */
const repliesOn = (stub: Fresh["stub"], askId: string) =>
	runInDurableObject(stub, (_object, state) =>
		state.storage.sql
			.exec(
				`SELECT delivered_at IS NOT NULL AS delivered, voided_at IS NOT NULL AS voided
				FROM entries WHERE ask_id = ? AND author = 'human' ORDER BY seq`,
				askId,
			)
			.toArray(),
	);

/** Sets when the ask was last waited on and last changed, with raw SQL, as a store kept them. */
const kept = (stub: Fresh["stub"], askId: string, waited: number, changed: number) =>
	runInDurableObject(stub, (_object, state) => {
		state.storage.sql.exec(
			"UPDATE asks SET last_waited_at = ?, updated_at = ? WHERE id = ?",
			iso(waited),
			iso(changed),
			askId,
		);
	});

describe("an ask whose agent has gone", () => {
	it("closes once its agent has been gone an hour and no call made again could rejoin it, not a moment sooner, as the agent's close with the origin expiry", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		store.at(start + MINUTE);
		const socket = await waitOn(store.stub, ask.id);
		// The person asks back while the agent waits; the agent stays a while, then goes.
		store.at(start + 2 * MINUTE);
		await reply(store, ask.id);
		const left = start + 7 * MINUTE;
		await leaves(store, ask.id, socket, left);

		// The hour is up, but a call made again could still rejoin it, until an hour and ten minutes
		// after the wait written as the agent left.
		await alarmAt(store, left + HOUR);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		await alarmAt(store, left + REJOINABLE);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		await alarmAt(store, left + REJOINABLE + 1);
		expect(await standing(store, ask.id)).toEqual(closedAsGone);
	});

	it("closes an hour after the person's reply, when no agent was there then and no call could rejoin it by then", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		const replied = start + 30 * MINUTE;
		store.at(replied);
		await reply(store, ask.id);

		await alarmAt(store, replied + HOUR - 1000);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		await alarmAt(store, replied + HOUR);
		expect(await standing(store, ask.id)).toEqual(closedAsGone);
	});

	it("counts the hour again from an agent that comes back, and goes", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		await reply(store, ask.id);
		// At minute 50 an agent waits on it again, as a retry rejoins it, and goes two minutes on.
		store.at(start + 50 * MINUTE);
		const socket = await waitOn(store.stub, ask.id);
		const left = start + 52 * MINUTE;
		await leaves(store, ask.id, socket, left);

		await alarmAt(store, start + REJOINABLE + 1000);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		await alarmAt(store, left + REJOINABLE);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		await alarmAt(store, left + REJOINABLE + 1);
		expect(await standing(store, ask.id)).toEqual(closedAsGone);
	});

	it("is put off when it comes due with an agent waiting on it, as a hook's ask is", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		await reply(store, ask.id);
		store.at(start + 30 * MINUTE);
		const socket = await waitOn(store.stub, ask.id);

		// It comes due from the agent's wait, with the agent still waiting: the store restarts, as a
		// deploy restarts it, and its alarm runs.
		const due = start + 30 * MINUTE + REJOINABLE + 1;
		await alarmAt(store, due);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		expect(await stamped(store.stub, ask.id)).toBe(iso(due));
		expect(await alarmOf(store.stub)).toBe(due + REJOINABLE + 1);

		await leaves(store, ask.id, socket, due + MINUTE);
	});

	it("counts the hour from when a task's held check let go of it", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		// A task's check holds it, on a wait socket, as the core holds one.
		await Effect.runPromise(store.space.followTask(ask.id, 0, POLL_INTERVALS, true));

		const held = await store.stub.fetch(`http://space/wait/${ask.id}/0`, {
			headers: { Upgrade: "websocket" },
		});

		const socket = held.webSocket;

		if (socket === null) {
			throw new Error(`no socket: ${held.status}`);
		}

		socket.accept();
		// The person asks back while it holds; the check hears it and lets go, and the task never
		// checks again.
		store.at(start + 5000);
		await reply(store, ask.id);
		const letGo = start + 6000;
		store.at(letGo);
		socket.close(1000, "news");
		await new Promise((resolve) => {
			setTimeout(resolve, 50);
		});

		await alarmAt(store, letGo + REJOINABLE);
		expect((await read(store, ask.id)).status).toBe("awaiting_agent");
		await alarmAt(store, letGo + REJOINABLE + 1);
		expect(await standing(store, ask.id)).toEqual(closedAsGone);
	});

	it("closes the asks a store held on their agents' move before this code, once it wakes, its alarm set on its first call", async () => {
		const store = fresh();
		const { start } = store;
		// Asked back three hours before, long past its hour, as the asks one inbox kept "Waiting on
		// the agent". (Days before would set the store's alarm before the real time, which the runtime
		// would run by itself, beside the test.)
		const stuck = await opened(store);
		await reply(store, stuck.id);
		// Asked back seventy minutes before, an agent written down as waiting on it five minutes after:
		// as code before wrote a wait, at most every ten minutes, it may have been there ten minutes on.
		const recent = await opened(store, { ...colour, project: "recent" });
		await reply(store, recent.id);
		await kept(store.stub, stuck.id, start - 3 * HOUR, start - 3 * HOUR);
		await kept(store.stub, recent.id, start - 65 * MINUTE, start - 70 * MINUTE);

		// As the store stood before this code: no index of asks on their agent's move, the migration
		// that makes it not yet run, and no alarm set for them.
		await runInDurableObject(store.stub, async (_object, state) => {
			state.storage.sql.exec("DROP INDEX IF EXISTS asks_awaiting_agent");
			state.storage.sql.exec("DELETE FROM effect_sql_migrations WHERE name = 'awaiting_agent'");
			await state.storage.deleteAlarm();
		});
		await evictDurableObject(store.stub);
		expect(await alarmOf(store.stub)).toBeNull();

		// Woken by a call, as the inbox's list makes, with nothing else happening: the alarm is set for
		// what it holds, the stuck ask's time, long past.
		await Effect.runPromise(store.space.page("open", null, 1));
		const alarm = await alarmOf(store.stub);
		expect(alarm).not.toBeNull();
		expect(alarm ?? Infinity).toBeLessThanOrEqual(start);

		await runDurableObjectAlarm(store.stub);
		expect(await standing(store, stuck.id)).toEqual(closedAsGone);
		// The recent one waits for its hour from the latest its agent may have been there.
		expect((await read(store, recent.id)).status).toBe("awaiting_agent");
		expect(await alarmOf(store.stub)).toBeGreaterThanOrEqual(start - 55 * MINUTE + HOUR);
	});

	it("leaves an ask on the person's move, a hook's ask on its agent's, and one the person dismissed as they are", async () => {
		const store = fresh();
		const { start } = store;
		const long = start - 3 * HOUR;
		const gone = await opened(store);
		await reply(store, gone.id);
		const theirs = await opened(store, { ...colour, project: "theirs" });

		const plan: PlanReviewInput = {
			plan: "# Plan: add farewell\n\n1. Write `farewell(name)` in greet.js.",
			planFile: "/Users/owner/.claude/plans/plan-farewell.md",
			session: "session-1",
			cwd: "/Users/owner/projects/gone",
		};

		const review = await Effect.runPromise(store.space.plan({ actor: OWNER, input: plan }));
		await reply(store, review.id, { outcome: "follow_up", question: "Why greet.js?" });
		const dismissed = await opened(store, { ...colour, project: "dismissed" });
		await reply(store, dismissed.id);
		await reply(store, dismissed.id, { outcome: "dismissed" });

		for (const askId of [gone.id, theirs.id, review.id, dismissed.id]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await kept(store.stub, askId, long, long);
		}

		await alarmAt(store, start);
		expect(await standing(store, gone.id)).toEqual(closedAsGone);
		expect((await read(store, theirs.id)).status).toBe("awaiting_human");
		// The hook's ask is the hooks job's, which closes it as expired.
		expect(await standing(store, review.id)).toEqual({
			status: "closed",
			last: {
				author: "agent",
				closed: "Expired: nothing waited on it for an hour.",
				origin: "expiry",
			},
		});
		expect(await standing(store, dismissed.id)).toEqual({
			status: "closed",
			last: { author: "human", reply: { outcome: "dismissed" }, by: IN_PERSON },
		});
	});

	it("leaves an update the person asked back on and then read closed by their reading, never as gone", async () => {
		const store = fresh();
		const { start } = store;

		const update = await Effect.runPromise(
			store.space.open({
				actor: OWNER,
				kind: "update",
				input: { title: "Webhook retries are live", project: "gone" },
			}),
		);

		await reply(store, update.id);
		await reply(store, update.id, { outcome: "read", version: 1 });

		await alarmAt(store, start + REJOINABLE + 1);
		expect(await standing(store, update.id)).toEqual({
			status: "closed",
			last: { author: "human", reply: { outcome: "read", version: 1 }, by: IN_PERSON },
		});
	});

	it("keeps the person's reply in the thread as they gave it, voided only where no call took it", async () => {
		const store = fresh();
		const { start } = store;
		const untaken = await opened(store);
		await reply(store, untaken.id);
		const taken = await opened(store, { ...colour, project: "taken" });
		const socket = await waitOn(store.stub, taken.id);
		await reply(store, taken.id, { outcome: "follow_up", question: "Crimson or scarlet?" });
		// The agent is handed it, as its wait takes it, and goes.
		const handed = await Effect.runPromise(store.space.takeReply(taken.id, 0));
		await Effect.runPromise(store.space.markDelivered(taken.id, handed?.seq ?? 0));
		await leaves(store, taken.id, socket, start + MINUTE);
		const before = await Promise.all([read(store, untaken.id), read(store, taken.id)]);

		await alarmAt(store, start + MINUTE + REJOINABLE + 1);

		for (const [index, ask] of before.entries()) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const after = await read(store, ask.id);
			expect(after.status, `ask ${index}`).toBe("closed");
			expect(after.thread.slice(0, -1), `ask ${index}`).toEqual(ask.thread);
		}

		// Nothing delivered the reply no call took: it reaches nothing after, as the hooks job's expiry
		// leaves one. The reply the agent took stays delivered.
		expect(await repliesOn(store.stub, untaken.id)).toEqual([{ delivered: 0, voided: 1 }]);
		expect(await repliesOn(store.stub, taken.id)).toEqual([{ delivered: 1, voided: 0 }]);
	});

	it("hands the close to the ask-events port, with its reason and the origin expiry", async () => {
		const workspace = crypto.randomUUID();
		const start = Date.now() + DAY;
		holdWorkspace(workspace, start);
		const stub = exports.RecordingPerson.getByName(personName(workspace, OWNER.id));
		await runInDurableObject(stub, (object: RecordingPerson) => {
			object.recording.accepting = true;
		});

		const space = personClient(() => stub, {
			revision: REVISION,
			reader: { id: OWNER.id, groups: [] },
			store: { space: workspace, person: OWNER.id },
		});

		const store = {
			workspace,
			start,
			stub,
			space,
			at: (moment: number) => {
				holdWorkspace(workspace, moment);
			},
		};

		const ask = await opened(store);
		await reply(store, ask.id);
		await drain(stub, "outbox");
		await alarmAt(store, start + REJOINABLE + 1);
		await drain(stub, "outbox");

		const closes = await runInDurableObject(stub, (object: RecordingPerson) =>
			object.recording.published
				.flat()
				.filter((change) => change.workspace === workspace && change.type === "closed"),
		);

		expect(closes).toEqual([
			expect.objectContaining({ askId: ask.id, reason: GONE, origin: "expiry", actor: OWNER }),
		]);
	});

	it("never closes an ask its agent answered after the job read it on its agent's move", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		await reply(store, ask.id);

		const asRead = await runInDurableObject(store.stub, (_object, state) =>
			state.storage.sql
				.exec<{ id: string; updatedAt: string }>(
					"SELECT id, updated_at AS updatedAt FROM asks WHERE id = ?",
					ask.id,
				)
				.one(),
		);

		// The agent answers, so the ask is the person's move again.
		await Effect.runPromise(store.space.update({ askId: ask.id, message: "Crimson." }));
		store.at(start + 2 * HOUR);

		// The store's gone job, run as its alarm runs it, reading the ask as it stood before the answer.
		const job = await runInDurableObject(store.stub, (object) => {
			// SAFETY: every store has a protected `jobsHook`, the jobs its alarm runs.
			// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the test reads the store's jobs through its protected method, which no public type names; making it public would change the published Person's API, and no check could tell the store's protected method apart
			const person = object as unknown as { [jobsHook](): ReadonlyArray<AlarmJob<unknown>> };

			return person[jobsHook]().find((each) => each.name === "gone");
		});

		if (job === undefined) {
			throw new Error("The store runs no job named gone.");
		}

		await inStore(
			store.stub,
			OWNER.id,
			Effect.gen(function* () {
				const asks = yield* AskStore;
				const stale = [{ ...asRead, lastWaitedAt: asRead.updatedAt, followedUntil: null }];

				return yield* job.run.pipe(
					Effect.provideService(
						AskStore,
						AskStore.of({ ...asks, awaitingAgent: Effect.succeed(stale) }),
					),
				);
			}),
		);

		expect(await standing(store, ask.id)).toEqual({
			status: "awaiting_human",
			last: { author: "agent", message: "Crimson." },
		});
	});

	it("leaves an ask a later revision wrote alone, and never sets the alarm before now for it", async () => {
		const store = fresh();
		const { start } = store;
		// Both long past their hour: one as this code wrote it, one as a later revision's code did,
		// as a store rolled back across a revision holds it.
		const current = await opened(store);
		await reply(store, current.id);
		const later = await opened(store, { ...colour, project: "later" });
		await reply(store, later.id);
		await kept(store.stub, current.id, start - 3 * HOUR, start - 3 * HOUR);
		await kept(store.stub, later.id, start - 3 * HOUR, start - 3 * HOUR);

		await runInDurableObject(store.stub, (_object, state) => {
			state.storage.sql.exec("UPDATE asks SET revision = ? WHERE id = ?", REVISION + 1, later.id);
		});

		const laterRow = () =>
			runInDurableObject(store.stub, (_object, state) =>
				state.storage.sql
					.exec<{ status: string; revision: number }>(
						"SELECT status, revision FROM asks WHERE id = ?",
						later.id,
					)
					.one(),
			);

		await alarmAt(store, start);
		expect(await standing(store, current.id)).toEqual(closedAsGone);
		expect(await laterRow()).toEqual({ status: "awaiting_agent", revision: REVISION + 1 });
		// Nothing is left for the job this code can touch: no alarm, where one set before now would run
		// again at once, and again, for good.
		expect(await alarmOf(store.stub)).toBeNull();

		// Woken again, by a call, the store sets no alarm for it either.
		await evictDurableObject(store.stub);
		await Effect.runPromise(store.space.page("open", null, 1));
		expect(await alarmOf(store.stub)).toBeNull();
		expect(await laterRow()).toEqual({ status: "awaiting_agent", revision: REVISION + 1 });
	});

	it("tries an ask it can't read once, then neither sets the alarm before now for it nor logs it on every turn", async () => {
		const store = fresh();
		const { start } = store;
		const ask = await opened(store);
		await reply(store, ask.id);
		await kept(store.stub, ask.id, start - 3 * HOUR, start - 3 * HOUR);

		// A row this code can't read: no one named as having raised it.
		await runInDurableObject(store.stub, (_object, state) => {
			state.storage.sql.exec("UPDATE asks SET raised_by = NULL WHERE id = ?", ask.id);
		});

		const logged = vi.spyOn(console, "error");

		/** The lines saying an ask can't be read, written since the spy was last cleared. */
		const unreadable = () =>
			logged.mock.calls.filter(([line]) => {
				const written: { readonly event?: unknown } | undefined = line;

				return written?.event === "core.ask_unreadable";
			}).length;

		try {
			await alarmAt(store, start);
			expect(await alarmOf(store.stub)).toBeNull();
			expect(unreadable()).toBeLessThanOrEqual(1);
			logged.mockClear();

			// Two more turns of the store's alarm, as another job's would make them: the job doesn't
			// run for the ask again, and nothing more is logged of it.
			for (let turn = 0; turn < 2; turn++) {
				// oxlint-disable-next-line no-await-in-loop -- each turn of the alarm runs once the one before it has finished, as a store's alarm does
				await runInDurableObject(store.stub, (_object, state) => state.storage.setAlarm(start));
				// oxlint-disable-next-line no-await-in-loop -- each turn of the alarm runs once the one before it has finished, as a store's alarm does
				await runDurableObjectAlarm(store.stub);
			}

			expect(unreadable()).toBe(0);
		} finally {
			logged.mockRestore();
		}
	});
});

describe("an agent that comes back to an ask closed as its agent gone", () => {
	it("is refused a move on it, and told by its task and by read_ask why it closed, that the reply is in the thread, and to open a new ask", async () => {
		const caller = callerFor(OWNER.id);
		const start = Date.now() + DAY;
		holdWorkspace(caller.space, start);
		const asked = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const given = await core().Asks_reply(caller, {
			id: asked.askId,
			owner: OWNER.id,
			reply: askedBack,
		});

		expect(given.status).toBe(200);
		const stub = personStub(caller.space, OWNER.id);
		holdWorkspace(caller.space, start + REJOINABLE + 1);
		await evictDurableObject(stub);
		await runDurableObjectAlarm(stub);

		expect(
			await core().updateAsk(caller, { askId: asked.askId, message: "Crimson." }, undefined),
		).toEqual({
			outcome: "refused",
			status: 409,
			code: "ask.closed",
			message: "That ask is closed. Open a new ask for anything still to settle.",
		});
		// Its task completes with the close, as the reply it never took reaches nothing: why the ask
		// closed, that what the person asked is in its thread, and to open a new ask to carry on.
		expect(await core().followTask(caller, asked.taskId)).toMatchObject({
			status: "completed",
			reply: null,
			message: `Closed: question "Which colour should the button be?" (${asked.askId}), as no agent responded to it for an hour. The person had asked something back: what they asked is in its thread, which read_ask (askId "${asked.askId}") shows. To carry on, open a new ask.`,
		});

		// So does `read_ask`'s header; the thread keeps the person's words and the close as it was.
		const told = await core().readAsk(caller, { askId: asked.askId });
		const lines = told.outcome === "read" ? told.message.split("\n") : [];
		expect(lines[1]).toMatch(
			/^Opened \d+ \w+; closed \d+ \w+: no agent responded to it for an hour\. The person had asked something back: what they asked is in the thread below\. To carry on, open a new ask\.$/,
		);
		expect(lines).toEqual(
			expect.arrayContaining([
				expect.stringContaining("They asked back: Which red do you mean?"),
				expect.stringContaining(`${GONE}.`),
			]),
		);
	});
});

describe("a blocking call made again with its arguments, after the person asked back", () => {
	/** A blocking call's wait, as its edge passes it: short, so it runs out at once with no reply. */
	const briefly: Wait = { budgetMs: 300, keepAliveMs: 100, progress: async () => {} };

	/**
	 * An agent's blocking question, whose wait runs out; the person asks back a minute on, with no
	 * agent there; the store's alarm runs at `alarmRuns` minutes; and the agent makes the same call
	 * again at `retryAt` minutes, as the first call's answer told it to. Answers the first call and
	 * the second, and how many asks the person has.
	 */
	const retried = async (alarmRuns: number, retryAt: number) => {
		const caller = callerFor(OWNER.id);
		const start = Date.now() + DAY;
		holdWorkspace(caller.space, start);
		const first = await core().askQuestion(caller, colour, undefined, briefly, undefined);

		if (first.outcome !== "waiting") {
			throw new Error(first.outcome);
		}

		holdWorkspace(caller.space, start + MINUTE);

		const given = await core().Asks_reply(caller, {
			id: first.askId,
			owner: OWNER.id,
			reply: askedBack,
		});

		expect(given.status).toBe(200);
		const stub = personStub(caller.space, OWNER.id);
		holdWorkspace(caller.space, start + alarmRuns * MINUTE);
		await evictDurableObject(stub);
		await runDurableObjectAlarm(stub);
		holdWorkspace(caller.space, start + retryAt * MINUTE);
		const again = await core().askQuestion(caller, colour, undefined, briefly, undefined);

		const listed = await Effect.runPromise(
			personClientFor(caller.space, OWNER.id).page("open", null, 10),
		);

		return { first, again, open: listed.items.map((ask) => ask.id) };
	};

	it("rejoins the ask inside the reattach window, still open though the hour is up, and is handed what they asked", async () => {
		// The alarm runs past the hour after the reply; the call comes again within the hour and ten
		// minutes after the agent's wait was last written, which a retry rejoins in.
		const { first, again, open } = await retried(61, 62);
		expect(again).toMatchObject({
			outcome: "replied",
			askId: first.askId,
			reply: askedBack,
		});
		expect(open).toEqual([first.askId]);
	});

	it("opens a new ask past the reattach window, the first closed as no agent responded to it", async () => {
		const { first, again, open } = await retried(75, 75);
		expect(again).toMatchObject({ outcome: "waiting" });
		expect(again.outcome === "waiting" && again.askId).not.toBe(first.askId);
		expect(open).toEqual([again.outcome === "waiting" ? again.askId : ""]);
	});
});

describe("an update telling of a call auto mode blocked", () => {
	const block = {
		tool: "Bash",
		input: JSON.stringify({ command: "git push --force origin main" }),
		reason: "[Destructive or Unwanted Actions]",
		session: "s",
		cwd: "/w/gone",
	};

	/** The block, told as the auto-mode hook tells it: its update, opened or rejoined. */
	const told = ({ space }: Pick<Fresh, "space">) =>
		Effect.runPromise(space.denied({ actor: OWNER, input: block }));

	it("is never noted as waited on, so the same block rejoins it only within the hour and ten minutes after it opened, and a question back, refused, leaves it unread on the person's move", async () => {
		const store = fresh();
		const { start } = store;
		const update = await told(store);
		expect(await stamped(store.stub, update.id)).toBe(iso(start));

		// Sent again half an hour on, when a wait on an update would be written down anew: it
		// rejoins, and nothing is written.
		store.at(start + 30 * MINUTE);
		expect((await told(store)).id).toBe(update.id);
		expect(await stamped(store.stub, update.id)).toBe(iso(start));

		// No agent hears a question back: it is refused, and puts the update on no agent's move.
		expect(
			await Effect.runPromise(Effect.flip(store.space.reply(update.id, askedBack, IN_PERSON))),
		).toEqual(new ReplyInvalid({ reason: "No agent hears replies on this update." }));

		// Nor words said as it's read.
		expect(
			await Effect.runPromise(
				Effect.flip(
					store.space.reply(
						update.id,
						{ outcome: "read", version: 1, comment: "Run it yourself." },
						IN_PERSON,
					),
				),
			),
		).toEqual(new ReplyInvalid({ reason: "No agent hears replies on this update." }));
		const unread = await read(store, update.id);
		expect(unread.status).toBe("awaiting_human");
		expect(unread.thread.filter((entry) => entry.author === "human")).toEqual([]);
		expect(await stamped(store.stub, update.id)).toBe(iso(start));

		// Still unread, but past the reattach window from when it opened: the block is told anew.
		store.at(start + REJOINABLE);
		expect((await told(store)).id).toBe(update.id);
		store.at(start + REJOINABLE + 1);
		expect((await told(store)).id).not.toBe(update.id);
	});
});
