import type { PermissionInput, QuestionInput, Reply } from "@loopbacktools/contract";
import {
	evictDurableObject,
	listDurableObjectIds,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { AskNotFound } from "../../src/core/domain/errors.ts";
import { unpausedAfter, unpausedBefore } from "../../src/core/domain/pause.ts";
import { CallFailed, CODE_TEXT } from "../../src/log/service.ts";
import type { AskOutcome, Caller, Pause, PauseWord, Wait } from "../../src/rpc/index.ts";
import { ok } from "./answered.ts";
import { core, hookedCore, rawCore } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace } from "./clock.ts";
import { hearPauses } from "./heard.ts";
import { drain, personClientFor, personStores, personStub, workspaceStub } from "./stores.ts";

/**
 * A person's asks paused by their host, as one past a plan's limit: nothing is
 * closed, voided or deleted, neither they nor their agents act on an ask, and both carry on where
 * they left off at the pause's end or the host's word. Every test holds its own workspace's clock a
 * day ahead, so an alarm runs only when the test runs it.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "paused",
};

const push: PermissionInput = {
	tool: "Bash",
	input: JSON.stringify({ command: "pnpm test" }),
	session: "session-1",
	cwd: "/Users/ada/projects/loopback",
};

const red: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: ["Red"] }],
};

const askedBack: Reply = { outcome: "follow_up", question: "Which red do you mean?" };

const SAID = "Acme is out of free asks until Monday 00:00 UTC.";

const iso = (ms: number) => new Date(ms).toISOString();

/** The host's word that the asks are paused until `until` (ms). */
const pausedUntil = (until: number): Pause => ({
	until,
	status: 402,
	code: "plan.subscribe",
	message: SAID,
});

/** The host's word that the owner's asks are paused until `until` (ms). */
const ownerPaused = (until: number) => [{ person: "owner", pause: pausedUntil(until) }];

/** A wait as a blocking edge passes it. */
const waiting = (budgetMs = 5000): Wait => ({
	budgetMs,
	keepAliveMs: 100,
	progress: async () => {},
});

/** A workspace of its own, its clock held a day ahead, with its owner's calls. */
const fresh = () => {
	const start = Date.now() + DAY;
	const caller = callerFor("owner");
	holdWorkspace(caller.space, start);

	return {
		caller,
		start,
		stub: personStub(caller.space, "owner"),
		at: (moment: number) => holdWorkspace(caller.space, moment),
		pause: (until: number, revision = 1, person = "owner") =>
			core().pause(caller.space, [{ person, pause: pausedUntil(until) }], revision),
		resume: (revision = 2) =>
			core().pause(caller.space, [{ person: "owner", pause: null }], revision),
	};
};

/** Opens a question as a task, and answers its ask's id and its task's. */
const opens = async (caller: Caller, input: QuestionInput = colour) => {
	const outcome: AskOutcome = await core().askQuestion(caller, input, "test", undefined, undefined);

	if (outcome.outcome !== "started") {
		throw new Error(`Not started: ${JSON.stringify(outcome)}`);
	}

	return { askId: outcome.askId, taskId: outcome.taskId };
};

const reads = async (caller: Caller, id: string) =>
	ok(await core().Asks_read(caller, { id, owner: "owner" })).body;

const replies = (caller: Caller, id: string, reply: Reply) =>
	core().Asks_reply(caller, { id, owner: "owner", reply });

const REFUSED = { status: 403, body: { code: "ask.paused", message: SAID } };

describe("a paused person's asks", () => {
	it("refuse the person every move, and stay readable", async () => {
		const space = fresh();
		const { askId } = await opens(space.caller);
		const closed = await opens(space.caller, { ...colour, project: "closed" });
		ok(await replies(space.caller, closed.askId, { outcome: "dismissed" }));
		const before = await reads(space.caller, askId);
		await space.pause(space.start + 5 * DAY);
		const { caller } = space;
		const on = { id: askId, owner: "owner" };

		const moves = {
			answer: await replies(caller, askId, red),
			askBack: await replies(caller, askId, askedBack),
			dismiss: await replies(caller, askId, { outcome: "dismissed" }),
			snooze: await core().Asks_snooze(caller, { ...on, until: iso(space.start + HOUR) }),
			wake: await core().Asks_wake(caller, on),
			archive: await core().Asks_archive(caller, { ...on, id: closed.askId }),
			unarchive: await core().Asks_unarchive(caller, { ...on, id: closed.askId }),
			share: await core().Asks_setAudience(caller, {
				...on,
				workspace: true,
				groups: [],
				canDecide: false,
			}),
		};

		for (const [move, answer] of Object.entries(moves)) {
			expect(answer, move).toEqual(REFUSED);
		}

		expect(await reads(caller, askId)).toEqual(before);
		expect(ok(await core().Snapshots_read(caller, {})).body.open).toHaveLength(1);
		expect(ok(await core().Asks_list(caller, { query: "colour" })).body.items).toHaveLength(2);
	});

	it("refuse their agents every call, the reads too, and open nothing", async () => {
		const space = fresh();
		const { caller } = space;
		const { askId } = await opens(caller);
		await space.pause(space.start + 5 * DAY);

		const calls = {
			ask_question: await core().askQuestion(
				caller,
				{ ...colour, project: "another" },
				"test",
				undefined,
				undefined,
			),
			rejoin: await core().askQuestion(caller, colour, "test", waiting(), undefined),
			continues: await core().askQuestion(caller, colour, "test", waiting(), "continue"),
			request_review: await core().requestReview(
				caller,
				{ title: "T", content: [{ type: "markdown", text: "x" }], project: "p" },
				"test",
				undefined,
				undefined,
			),
			request_action: await core().requestAction(
				caller,
				{ title: "T", project: "p" },
				"test",
				undefined,
				undefined,
			),
			send_update: await core().sendUpdate(
				caller,
				{ title: "T", project: "p" },
				"test",
				undefined,
				undefined,
			),
			update_ask: await core().updateAsk(caller, { askId, context: "More." }, undefined),
			close_ask: await core().closeAsk(caller, { askId, reason: "Done." }),
			search_asks: await core().searchAsks(caller, { query: "colour" }),
			read_ask: await core().readAsk(caller, { askId }, undefined),
			create_upload: await core().createUpload(caller, "image/png"),
			ask_permission: await core().askPermission(caller, push, "test", waiting(), undefined),
			review_plan: await core().reviewPlan(
				caller,
				{ plan: "# Plan", planFile: "/p.md", session: "session-1", cwd: push.cwd },
				"test",
				waiting(),
				undefined,
			),
		};

		for (const [call, outcome] of Object.entries(calls)) {
			expect(outcome, call).toMatchObject({
				outcome: "paused",
				pause: { status: 402, code: "plan.subscribe", message: SAID },
			});
		}

		expect(await core().pausedNow(caller)).toMatchObject({ code: "plan.subscribe" });
		const open = ok(await core().Snapshots_read(caller, {})).body.open;
		expect(open.map((ask) => ask.id)).toEqual([askId]);
		expect(open[0]?.status).toBe("awaiting_human");
	});

	it("tell the person of a call auto mode blocked all the same: its update opens, marked blocked, the same block rejoins it, and it can't be dismissed until the pause ends", async () => {
		const space = fresh();
		const { caller } = space;
		await space.pause(space.start + 5 * DAY);
		const blocked = { ...push, reason: "[Destructive or Unwanted Actions]" };

		const told = await core().permissionDenied(caller, blocked, "test", undefined);
		expect(told).toMatchObject({ outcome: "done" });
		const askId = told.outcome === "done" ? told.askId : "";

		expect(await core().permissionDenied(caller, blocked, "test", undefined)).toMatchObject({
			outcome: "done",
			askId,
		});
		expect(
			await core().askQuestion(
				caller,
				{ ...colour, project: "another" },
				"test",
				undefined,
				undefined,
			),
		).toMatchObject({ outcome: "paused", pause: { code: "plan.subscribe" } });

		const open = ok(await core().Snapshots_read(caller, {})).body.open;
		expect(open.map((ask) => [ask.id, ask.kind])).toEqual([[askId, "update"]]);
		expect(open[0]).toMatchObject({ kind: "update", blocked: true });
		expect(await replies(caller, askId, { outcome: "dismissed" })).toEqual(REFUSED);

		await space.resume();
		ok(await replies(caller, askId, { outcome: "dismissed" }));
		expect(ok(await core().Snapshots_read(caller, {})).body.open).toEqual([]);
	});

	it("end a call already waiting on one, whose same call made again after gets the reply", async () => {
		const space = fresh();
		const { caller } = space;
		const held = core().askQuestion(caller, colour, "test", waiting(20_000), undefined);

		await expect
			.poll(async () => ok(await core().Snapshots_read(caller, {})).body.open[0]?.waiting)
			.toBe(true);
		await space.pause(space.start + 5 * DAY);
		expect(await held).toMatchObject({ outcome: "paused", pause: { code: "plan.subscribe" } });

		space.at(space.start + 5 * DAY + MINUTE);
		const [open] = ok(await core().Snapshots_read(caller, {})).body.open;
		const askId = open?.id ?? "";
		ok(await replies(caller, askId, red));

		expect(await core().askQuestion(caller, colour, "test", waiting(), undefined)).toMatchObject({
			outcome: "replied",
			askId,
			reply: red,
		});
	});

	it("keep a reply no agent took, and hand it over once they carry on", async () => {
		const space = fresh();
		const { caller } = space;
		const { askId, taskId } = await opens(caller);
		ok(await replies(caller, askId, red));
		await space.pause(space.start + 5 * DAY);

		for (const day of [1, 2, 3, 4]) {
			space.at(space.start + day * DAY);
			// oxlint-disable-next-line no-await-in-loop -- one poll after another, as its client makes them
			expect(await core().followTask(caller, taskId)).toMatchObject({
				status: "working",
				message: SAID,
			});
		}

		await space.resume();
		expect(await core().followTask(caller, taskId)).toMatchObject({
			status: "completed",
			reply: red,
		});
	});

	it("are closed by no clock while paused, and by each with the time it had left after", async () => {
		const space = fresh();
		const { caller, stub, start } = space;
		const { askId, taskId } = await opens(caller);
		await core().cancelTask(caller, taskId);
		ok(await replies(caller, askId, askedBack));
		// The question back leaves the ask on its agent's move: an hour and ten minutes to come back.
		space.at(start + 30 * MINUTE);
		await space.pause(start + 5 * DAY);

		for (const moment of [start + 71 * MINUTE, start + 3 * DAY, start + 5 * DAY - 1]) {
			space.at(moment);
			// oxlint-disable-next-line no-await-in-loop -- one moment after another
			await runDurableObjectAlarm(stub);
			// oxlint-disable-next-line no-await-in-loop -- one moment after another
			expect((await reads(caller, askId)).status).toBe("awaiting_agent");
		}

		// Forty minutes of its hour and ten were left.
		space.at(start + 5 * DAY + 39 * MINUTE);
		await runDurableObjectAlarm(stub);
		expect((await reads(caller, askId)).status).toBe("awaiting_agent");
		space.at(start + 5 * DAY + 41 * MINUTE);
		await runDurableObjectAlarm(stub);
		expect(await reads(caller, askId)).toMatchObject({ status: "closed" });
	});

	it("stay open through a pause that lands as one comes due, before the alarm ran", async () => {
		const space = fresh();
		const { caller, stub, start } = space;
		const { askId, taskId } = await opens(caller);
		await core().cancelTask(caller, taskId);
		ok(await replies(caller, askId, askedBack));
		space.at(start + 75 * MINUTE);
		await space.pause(start + 5 * DAY);
		await runDurableObjectAlarm(stub);
		expect((await reads(caller, askId)).status).toBe("awaiting_agent");
		space.at(start + 5 * DAY);
		await runDurableObjectAlarm(stub);
		expect((await reads(caller, askId)).status).toBe("closed");
	});

	it("keep a hook's ask open too, its hour counted without the pause", async () => {
		const space = fresh();
		const { caller, stub, start } = space;
		await core().askPermission(caller, push, "test", waiting(100), undefined);
		const [asked] = ok(await core().Snapshots_read(caller, {})).body.open;
		const askId = asked?.id ?? "";
		space.at(start + 20 * MINUTE);
		await space.pause(start + 5 * DAY);

		for (const [moment, status] of [
			[start + 2 * HOUR, "awaiting_human"],
			[start + 5 * DAY + 39 * MINUTE, "awaiting_human"],
			[start + 5 * DAY + 41 * MINUTE, "closed"],
		] as const) {
			space.at(moment);
			// oxlint-disable-next-line no-await-in-loop -- one moment after another
			await runDurableObjectAlarm(stub);
			// oxlint-disable-next-line no-await-in-loop -- one moment after another
			expect((await reads(caller, askId)).status).toBe(status);
		}
	});

	it("are rejoined after by the same call, however long the pause was", async () => {
		const space = fresh();
		const { caller, start } = space;
		const { askId } = await opens(caller);
		space.at(start + 30 * MINUTE);
		await space.pause(start + 5 * DAY);
		space.at(start + 5 * DAY + 20 * MINUTE);

		expect((await opens(caller)).askId).toBe(askId);
		expect(ok(await core().Snapshots_read(caller, {})).body.open).toHaveLength(1);
	});

	it("carry on at the host's word before the pause's end, or at its end with no word", async () => {
		const space = fresh();
		const { caller, start } = space;
		const { askId } = await opens(caller);
		await space.pause(start + 5 * DAY);
		space.at(start + DAY);
		expect(await replies(caller, askId, red)).toEqual(REFUSED);
		await space.resume();
		expect(await core().pausedNow(caller)).toBeNull();
		ok(await replies(caller, askId, askedBack));

		await space.pause(start + 5 * DAY, 3);
		expect(await core().updateAsk(caller, { askId, message: "Crimson." }, undefined)).toMatchObject(
			{
				outcome: "paused",
				pause: { code: "plan.subscribe" },
			},
		);
		space.at(start + 5 * DAY);
		expect(await core().pausedNow(caller)).toBeNull();
		expect(await core().updateAsk(caller, { askId, message: "Crimson." }, undefined)).toMatchObject(
			{
				outcome: "started",
			},
		);
	});

	it("pause no one else: a colleague's ask is acted on, and theirs by no one", async () => {
		const space = fresh();
		const { start } = space;
		const owner = space.caller;
		const priya = callerFor("priya", owner.space);
		const { askId } = await opens(owner);
		const theirs = await opens(priya);

		for (const [caller, id] of [
			[owner, askId],
			[priya, theirs.askId],
		] as const) {
			ok(
				// oxlint-disable-next-line no-await-in-loop -- one share after another
				await core().Asks_setAudience(caller, {
					id,
					owner: caller.actor.id,
					workspace: true,
					groups: [],
					canDecide: false,
				}),
			);
			// oxlint-disable-next-line no-await-in-loop -- one relay after another
			await drain(personStub(owner.space, caller.actor.id), "relay");
		}

		await space.pause(start + 5 * DAY, 1, "priya");
		// Priya, paused, still makes their own marks on the owner's ask, whose asks aren't, and the owner answers it.
		const shared = { id: askId, owner: "owner" };
		ok(await core().Asks_snooze(priya, { ...shared, until: iso(start + 6 * DAY) }));
		ok(await core().Asks_wake(priya, shared));
		ok(await core().Asks_reply(owner, { ...shared, reply: red }));
		// And no one moves on Priya's: told that it's paused, and nothing of why.
		const on = { id: theirs.askId, owner: "priya" };

		const quiet = {
			status: 403,
			body: { code: "ask.paused", message: "This thread is paused for now." },
		};

		expect(await core().Asks_reply(owner, { ...on, reply: red })).toEqual(quiet);
		expect(await core().Asks_snooze(owner, { ...on, until: iso(start + HOUR) })).toEqual(quiet);
		expect(await core().Asks_wake(owner, on)).toEqual(quiet);
		expect(await core().Asks_archive(owner, on)).toEqual(quiet);
		expect(await core().Asks_unarchive(owner, on)).toEqual(quiet);
	});

	it("say nothing of the pause to someone an ask isn't shared with, who finds no ask, as before", async () => {
		const space = fresh();
		const owner = space.caller;
		const priya = callerFor("priya", owner.space);
		const stranger = callerFor("stranger", owner.space);
		const { askId } = await opens(priya);
		const on = { id: askId, owner: "priya" };
		const before = await core().Asks_reply(stranger, { ...on, reply: red });
		expect(before).toMatchObject({ status: 404 });
		await space.pause(space.start + 5 * DAY, 1, "priya");
		expect(await core().Asks_reply(stranger, { ...on, reply: red })).toEqual(before);
		expect(await core().Asks_reply(stranger, { ...on, id: "none", reply: red })).toMatchObject({
			status: 404,
		});
		expect(await core().Asks_wake(stranger, on)).toMatchObject({ status: 404 });

		// Nor from the store itself, asked as them.
		const asked = personClientFor(owner.space, "priya", { id: "stranger", groups: [] });
		expect(await Effect.runPromise(Effect.flip(asked.pausedOn(askId)))).toBeInstanceOf(AskNotFound);
	});

	it("keep a prompt open as a turn the pause ended ends, and never run by an Allow that turn didn't take", async () => {
		const space = fresh();
		const { caller, start } = space;
		await core().askPermission(caller, push, "test", waiting(100), undefined);

		const other: PermissionInput = { ...push, input: JSON.stringify({ command: "pnpm build" }) };
		await core().askPermission(caller, other, "test", waiting(100), undefined);
		const open = ok(await core().Snapshots_read(caller, {})).body.open;
		expect(open).toHaveLength(2);
		// Opened at one held moment, so told apart by what each would run, not by their order.
		const allowed = open.find((ask) => JSON.stringify(ask).includes("pnpm build"))?.id ?? "";

		ok(
			await replies(caller, allowed, {
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["Allow"] }],
			}),
		);
		await space.pause(start + 5 * DAY);

		for (const ended of [
			{ event: "subagent_turn", session: "session-1", agent: "sub" },
			{ event: "turn", session: "session-1" },
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one end after another
			expect(await core().terminalAnswered(caller, ended)).toMatchObject({
				outcome: "closed",
				closed: 0,
				pause: { code: "plan.subscribe" },
			});
		}

		await space.resume();
		const left = ok(await core().Snapshots_read(caller, {})).body.open;
		expect(left.map((ask) => ask.status)).toEqual(["awaiting_human"]);
		expect(left[0]?.id).not.toBe(allowed);
		// What they said stays on the closed ask, and the same command is asked about again.
		const said = (await reads(caller, allowed)).thread.map((entry) => entry.author);
		expect(said).toEqual(["human"]);
		const again = await core().askPermission(caller, other, "test", waiting(100), undefined);
		expect(again).toMatchObject({ outcome: "waiting" });
		expect(JSON.stringify(again)).not.toContain("allow");
		// The next turn's end, unpaused, closes what is left, as ever.
		expect(
			await core().terminalAnswered(caller, { event: "turn", session: "session-1" }),
		).toMatchObject({ closed: 2 });
	});

	it("hand an Allow the turn is still waiting on to its call within its ten minutes, the pause's among them, and not after", async () => {
		for (const [minutes, outcome] of [
			[9, "replied"],
			[11, "waiting"],
		] as const) {
			const space = fresh();
			const { caller, start } = space;
			// oxlint-disable-next-line no-await-in-loop -- one case after another
			await core().askPermission(caller, push, "test", waiting(100), undefined);
			// oxlint-disable-next-line no-await-in-loop -- one case after another
			const [asked] = ok(await core().Snapshots_read(caller, {})).body.open;

			ok(
				// oxlint-disable-next-line no-await-in-loop -- one case after another
				await replies(caller, asked?.id ?? "", {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: ["Allow"] }],
				}),
			);
			// oxlint-disable-next-line no-await-in-loop -- one case after another
			await space.pause(start + 5 * DAY);
			space.at(start + minutes * MINUTE);
			// oxlint-disable-next-line no-await-in-loop -- one case after another
			await space.resume();
			// oxlint-disable-next-line no-await-in-loop -- one case after another
			const taken = await core().askPermission(caller, push, "test", waiting(200), undefined);
			expect(taken, `${minutes} minutes`).toMatchObject({ outcome });
		}
	});

	it("have a plan that went ahead in the terminal taken, as it happened there", async () => {
		const space = fresh();
		const { caller } = space;
		const plan = { plan: "# Plan", planFile: "/p.md", session: "session-1", cwd: push.cwd };
		await core().reviewPlan(caller, plan, "test", waiting(100), undefined);
		await space.pause(space.start + 5 * DAY);

		expect(
			await core().terminalAnswered(caller, {
				event: "plan",
				session: "session-1",
				plan: "# Plan",
			}),
		).toMatchObject({ outcome: "closed", closed: 1 });
	});

	it("have a session's project named all the same, as it opens nothing, and a block's update filed under it", async () => {
		const space = fresh();
		const { caller } = space;
		await space.pause(space.start + 5 * DAY);

		expect(
			await core().sessionProject(caller, { v: 1, session: "session-1", project: "named" }),
		).toEqual({ outcome: "named" });

		const blocked = { ...push, cwd: `${push.cwd}/packages/server`, reason: "[No]" };
		const told = await core().permissionDenied(caller, blocked, "test", undefined);
		const askId = told.outcome === "done" ? told.askId : "";
		expect((await reads(caller, askId)).project).toBe("named");
	});

	it("end a wait that opens just after the pause, as one open under it", async () => {
		const space = fresh();
		const { caller, stub } = space;
		const { askId } = await opens(caller);
		await space.pause(space.start + 5 * DAY);

		const waited = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: {
				Upgrade: "websocket",
				"Loopback-Store": JSON.stringify({ space: caller.space, person: "owner" }),
			},
		});

		const socket = waited.webSocket;

		const said = new Promise((resolve) => {
			socket?.addEventListener("message", (event) => resolve(event.data));
		});

		socket?.accept();
		expect(await said).toBe("reply");
		socket?.close();
	});

	it("keep every row: a pause and its end write nothing of any ask", async () => {
		const space = fresh();
		const { caller, stub } = space;
		const { askId } = await opens(caller);
		ok(await replies(caller, askId, askedBack));

		const rows = () =>
			runInDurableObject(stub, (_object, state) => ({
				asks: state.storage.sql.exec("SELECT * FROM asks ORDER BY id").toArray(),
				entries: state.storage.sql.exec("SELECT * FROM entries ORDER BY ask_id, seq").toArray(),
			}));

		const before = await rows();
		await space.pause(space.start + 5 * DAY);
		space.at(space.start + 4 * DAY);
		await runDurableObjectAlarm(stub);
		await space.resume();
		expect(await rows()).toEqual(before);
	});
});

/** One word on both of the people a test asks with. */
const everyone = (pause: Pause | null) => ["owner", "priya"].map((person) => ({ person, pause }));

/** The ids of the people's stores there are, whoever made them. */
const storesMade = async () =>
	new Set((await listDurableObjectIds(personStores())).map((id) => id.toString()));

describe("a resume is not lost", () => {
	it("when a pause said before it comes late, or again", async () => {
		const space = fresh();
		const { caller, start } = space;
		await opens(caller);
		expect(await space.pause(start + 5 * DAY, 1)).toEqual({ older: [] });
		expect(await space.resume(2)).toEqual({ older: [] });
		expect(await core().pausedNow(caller)).toBeNull();

		expect(await space.pause(start + 5 * DAY, 1)).toEqual({ older: ["owner"] });
		expect(await core().pausedNow(caller)).toBeNull();
		// Nor when the store itself hears them the wrong way round, as two calls of the core's may be.
		await Effect.runPromise(
			personClientFor(caller.space, "owner").setPause(pausedUntil(start + 5 * DAY), 1),
		);
		expect(await core().pausedNow(caller)).toBeNull();
	});

	it("when it comes twice, or before the pause it ends, or after one that ended by itself", async () => {
		const space = fresh();
		const { caller, start } = space;
		await opens(caller);
		await space.resume(10);
		await space.resume(10);
		expect(await space.pause(start + 5 * DAY, 9)).toEqual({ older: ["owner"] });
		expect(await core().pausedNow(caller)).toBeNull();

		await space.pause(start + DAY, 11);
		expect(await core().pausedNow(caller)).not.toBeNull();
		await space.resume(12);
		await space.resume(12);
		expect(await core().pausedNow(caller)).toBeNull();

		await space.pause(start + DAY, 13);
		space.at(start + 2 * DAY);
		expect(await core().pausedNow(caller)).toBeNull();
		// The pause that ended, said again, and the resume after it.
		await space.pause(start + DAY, 13);
		expect(await core().pausedNow(caller)).toBeNull();
		await space.resume(14);
		expect(await core().pausedNow(caller)).toBeNull();
	});

	it("when the store is made between the two, or after both, and no store is made to be told", async () => {
		const space = fresh();
		const { caller, start } = space;
		const before = await storesMade();
		await space.pause(start + 5 * DAY, 1);
		await space.resume(2);
		await space.pause(start + 5 * DAY, 3);
		expect(await storesMade()).toEqual(before);

		// Its first call makes it, paused already.
		expect(await core().askQuestion(caller, colour, "test", waiting(100), undefined)).toMatchObject(
			{
				outcome: "paused",
				pause: { code: "plan.subscribe", message: SAID },
			},
		);
		expect(ok(await core().Snapshots_read(caller, {})).body.open).toEqual([]);
		await space.resume(4);
		await opens(caller);

		// Made after both, it takes the last, and the pause before that, come late, lands on nothing.
		const late = fresh();
		await late.pause(late.start + 5 * DAY, 1);
		await late.resume(2);
		await opens(late.caller);
		expect(await late.pause(late.start + 5 * DAY, 1)).toEqual({ older: ["owner"] });
		await opens(late.caller, { ...colour, project: "late" });
	});

	it("when the two come together as the store is made", async () => {
		for (let run = 0; run < 5; run += 1) {
			const space = fresh();
			const { caller, start } = space;

			// oxlint-disable-next-line no-await-in-loop -- one workspace after another
			const [opened] = await Promise.all([
				core().askQuestion(caller, colour, "test", undefined, undefined),
				space.pause(start + 5 * DAY, 1),
				space.resume(2),
			]);

			expect(["started", "paused"]).toContain(opened.outcome);
			// oxlint-disable-next-line no-await-in-loop -- one workspace after another
			expect(await core().pausedNow(caller)).toBeNull();
			// oxlint-disable-next-line no-await-in-loop -- one workspace after another
			await opens(caller);
		}
	});

	it("when its store can't be told: the call fails, everyone else is told, and said again it resumes", async () => {
		const space = fresh();
		const { caller, start } = space;
		const priya = callerFor("priya", caller.space);
		await opens(caller);
		await opens(priya);

		await core().pause(caller.space, everyone(pausedUntil(start + 5 * DAY)), 1);
		expect(await core().pausedNow(priya)).not.toBeNull();

		// Its storage fails as it takes the word.
		const broken = (sql: string) =>
			runInDurableObject(space.stub, (_, state) => {
				state.storage.sql.exec(sql);
			});

		await broken(
			"CREATE TRIGGER unwritable BEFORE UPDATE ON pause_revision BEGIN SELECT RAISE(ABORT, 'no'); END",
		);

		const said = await core()
			.pause(caller.space, everyone(null), 2)
			.then(
				() => "said",
				() => "failed",
			);

		expect(said).toBe("failed");
		expect(await core().pausedNow(priya)).toBeNull();
		expect(await core().pausedNow(caller)).not.toBeNull();

		await broken("DROP TRIGGER unwritable");
		expect(await core().pause(caller.space, everyone(null), 2)).toEqual({ older: [] });
		expect(await core().pausedNow(caller)).toBeNull();
	});

	it("when its person is removed and joins again: nothing said of them before holds", async () => {
		const space = fresh();
		const { caller, start } = space;
		await opens(caller);
		await space.pause(start + 5 * DAY, 7);
		await core().removePerson(caller.space, "owner");
		await opens(caller);
		expect(await core().pausedNow(caller)).toBeNull();
		// And what is said after does, from the first revision on.
		await space.pause(start + 5 * DAY, 1);
		expect(await core().pausedNow(caller)).not.toBeNull();
	});

	it("when its store is evicted while paused, which is paused still and then resumes", async () => {
		const space = fresh();
		const { caller, start } = space;
		const { askId } = await opens(caller);
		await space.pause(start + 5 * DAY);
		await evictDurableObject(space.stub);
		expect(await replies(caller, askId, red)).toEqual(REFUSED);
		await space.resume();
		await evictDurableObject(space.stub);
		ok(await replies(caller, askId, red));
	});

	it("when its store stops between taking its word and knowing whose it is: it takes the last as it starts again", async () => {
		const space = fresh();
		const { caller, start } = space;
		await space.pause(start + 5 * DAY, 1);

		// It stops as it records whose it is, having registered and taken its word.
		await runInDurableObject(space.stub, (_, state) => {
			state.storage.sql.exec(
				"CREATE TRIGGER stops BEFORE INSERT ON identity BEGIN SELECT RAISE(ABORT, 'no'); END",
			);
		});

		const first = await core()
			.askQuestion(caller, colour, "test", undefined, undefined)
			.then(
				({ outcome }) => outcome,
				() => "failed",
			);

		expect(first).toBe("failed");
		// Said while it knows not whose it is: kept in the workspace's store, and told nothing yet.
		expect(await space.resume(2)).toEqual({ older: [] });

		await runInDurableObject(space.stub, (_, state) => {
			state.storage.sql.exec("DROP TRIGGER stops");
		});

		await opens(caller);
		expect(await core().pausedNow(caller)).toBeNull();
	});

	it("among more people than are told at once", async () => {
		const space = fresh();
		const { caller, start } = space;
		const people = Array.from({ length: 40 }, (_, at) => `person-${at}`);
		const callers = people.map((person) => callerFor(person, caller.space));
		await Promise.all(callers.map((one) => opens(one)));
		const said = (pause: Pause | null) => people.map((person) => ({ person, pause }));
		await core().pause(caller.space, said(pausedUntil(start + 5 * DAY)), 1);
		const paused = await Promise.all(callers.map((one) => core().pausedNow(one)));
		expect(paused.every((one) => one !== null)).toBe(true);
		await core().pause(caller.space, said(null), 2);
		const resumed = await Promise.all(callers.map((one) => core().pausedNow(one)));
		expect(resumed).toEqual(people.map(() => null));
	});

	it("as the migration it needs runs again, on a store that holds a pause", async () => {
		const space = fresh();
		const { caller, start } = space;
		await opens(caller);
		await space.pause(start + 5 * DAY);

		for (const stub of [space.stub, workspaceStub(caller.space)]) {
			// oxlint-disable-next-line no-await-in-loop -- one store after another
			await runInDurableObject(stub, (_, state) => {
				state.storage.sql.exec(
					"DELETE FROM effect_sql_migrations WHERE migration_id >= (SELECT migration_id FROM effect_sql_migrations WHERE name = 'pauses')",
				);
			});
			// oxlint-disable-next-line no-await-in-loop -- one store after another
			await evictDurableObject(stub);
		}

		expect(await core().pausedNow(caller)).not.toBeNull();
		expect(await space.pause(start + 5 * DAY, 0)).toEqual({ older: ["owner"] });
		await space.resume();
		expect(await core().pausedNow(caller)).toBeNull();
	});

	it("to a pause no date or answer can name, which is refused whole", async () => {
		const space = fresh();
		const { caller, start } = space;
		await opens(caller);

		const word = pausedUntil(start + 5 * DAY);

		for (const pause of [
			{ ...word, until: Number.NaN },
			{ ...word, until: Number.POSITIVE_INFINITY },
			{ ...word, until: start + 0.5 },
			{ ...word, until: Number.MAX_SAFE_INTEGER },
			// A date, but past what a Durable Object's alarm takes.
			{ ...word, until: Date.UTC(2190, 0, 1) },
			{ ...word, until: -1 },
			{ ...word, status: 200 },
			{ ...word, status: 1000 },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const said = await core()
				.pause(
					caller.space,
					[
						{ person: "priya", pause: word },
						{ person: "owner", pause },
					],
					1,
				)
				.then(
					() => "said",
					() => "refused",
				);

			expect(said, JSON.stringify(pause)).toBe("refused");
		}

		// Nothing of the call was kept, the word it could have been among it.
		expect(await core().pausedNow(callerFor("priya", caller.space))).toBeNull();
		// The last moment one may end at sets the alarm it needs, with an ask on its agent's move.
		ok(await replies(caller, (await opens(caller)).askId, askedBack));
		expect(await space.pause(Date.UTC(2100, 0, 1), 1)).toEqual({ older: [] });
		await evictDurableObject(space.stub);
		expect(await space.resume(2)).toEqual({ older: [] });

		expect(await core().pausedNow(caller)).toBeNull();
	});
});

describe("a deployment that hears the pauses its core takes", () => {
	it("hears them once the stores took the words, the same words at the same revision", async () => {
		const { caller, start } = fresh();
		const heard: Array<object> = [];

		hearPauses(caller.space, (words, revision) =>
			Effect.promise(async () => {
				heard.push({ words, revision, taken: await core().pausedNow(caller) });
			}),
		);

		const words = ownerPaused(start + HOUR);

		expect(await hookedCore().pause(caller.space, words, 7, 2)).toEqual({
			rpc: 2,
			ok: true,
			data: { older: [] },
		});
		expect(heard).toEqual([{ words, revision: 7, taken: pausedUntil(start + HOUR) }]);
	});

	it("fails the call as its readiness fails ready when it dies, and what the stores took stands", async () => {
		const { caller, start } = fresh();

		hearPauses(caller.space, () =>
			Effect.die(
				new CallFailed({
					error: { code: "StoreUnreachable", message: CODE_TEXT.StoreUnreachable },
					call: "pause",
					space: caller.space,
				}),
			),
		);

		expect(await hookedCore().pause(caller.space, ownerPaused(start + HOUR), 1, 2)).toMatchObject({
			rpc: 2,
			ok: false,
			error: { code: "StoreUnreachable" },
		});
		expect(await core().pausedNow(caller)).toEqual(pausedUntil(start + HOUR));
	});

	it("hears a word on a kind of work beside those on people, which the inbox passes over", async () => {
		const { caller, start } = fresh();
		const heard: Array<object> = [];

		hearPauses(caller.space, (words, revision) =>
			Effect.sync(() => {
				heard.push({ words, revision });
			}),
		);

		const stop: PauseWord = {
			stops: "adding",
			pause: { until: null, status: 402, code: "plan.subscribe", message: SAID },
		};

		const both = [stop, ...ownerPaused(start + HOUR)];
		const taken = { rpc: 2, ok: true, data: { older: [] } };

		// Alone it is no word on anybody, and with one it takes nothing from it.
		expect(await hookedCore().pause(caller.space, [stop], 6, 2)).toEqual(taken);
		expect(await core().pausedNow(caller)).toBeNull();
		expect(await hookedCore().pause(caller.space, both, 7, 2)).toEqual(taken);
		expect(await core().pausedNow(caller)).toEqual(pausedUntil(start + HOUR));

		expect(heard).toEqual([
			{ words: [stop], revision: 6 },
			{ words: both, revision: 7 },
		]);
	});

	it("refuse a word on neither a person nor a kind of work, and take none of those beside it", async () => {
		const { caller, start } = fresh();
		// SAFETY: a host in plain JavaScript may misspell a word's key, which no type of ours stops.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- what the test is of is a word the type refuses
		const misspelt = { persons: "ada", pause: null } as unknown as PauseWord;

		await expect(
			core().pause(caller.space, [misspelt, ...ownerPaused(start + HOUR)], 6),
		).rejects.toMatchObject({ call: "pause" });
		expect(await core().pausedNow(caller)).toBeNull();
	});

	it("changes nothing of what pause answers, nor does a core with no hook", async () => {
		const { caller, start } = fresh();

		// A word older than the one kept, which the answer names.
		await core().pause(caller.space, ownerPaused(start + HOUR), 5);

		const answer = await rawCore().pause(caller.space, ownerPaused(start + DAY), 4, 2);

		expect(answer).toMatchObject({ ok: true, data: { older: ["owner"] } });
		expect(await hookedCore().pause(caller.space, ownerPaused(start + DAY), 4, 2)).toEqual(answer);
	});
});

describe("a clock that stands still while paused", () => {
	const pauses = [
		{ from: 100, to: 200 },
		{ from: 300, to: 350 },
	];

	it.each([
		["before any pause", 0, 50, 50],
		["running into one", 80, 40, 220],
		["starting in one", 150, 10, 210],
		["over both", 90, 120, 360],
		["after both", 400, 10, 410],
		["ending as one begins", 90, 10, 100],
	])("puts off what comes %s", (_case, from, ms, due) => {
		expect(unpausedAfter(from, ms, pauses)).toBe(due);
	});

	it.each([
		["before any pause", 50, 50, 0],
		["reaching back into one", 220, 40, 80],
		["from within one", 150, 10, 90],
		["over both", 360, 120, 90],
		["after both", 410, 10, 400],
		["reaching back to where one ended", 210, 10, 200],
	])("reaches back %s", (_case, at, ms, since) => {
		expect(unpausedBefore(at, ms, pauses)).toBe(since);
	});
});
