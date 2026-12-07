import { afterEach, describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Effect, Predicate, Schema } from "effect";
import { vi } from "vitest";
import { Page } from "../../src/contract/schema.ts";
import { ClaimLost, RateLimited } from "../../src/domain/errors.ts";
import { refusalOf as refusalAnswer } from "../../src/domain/refusals.ts";
import { CANCEL_KEEP_MS, NAME_LEASE_MS, WAIT_TASK_KEEP_MS } from "../../src/domain/limits.ts";
import { WaitFor } from "../../src/core/waiting.ts";
import { EVENTS } from "../../src/log/index.ts";
import { WaitTaskState } from "../../src/rpc.ts";
import type { Wait } from "../../src/rpc.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import {
	ADA,
	agent,
	BO,
	call,
	claim,
	claimThread,
	freshBoard,
	head,
	post,
	rowsOf,
	stubOf,
} from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { landAt } from "./landing.ts";
import {
	callerIn,
	answered,
	boardIn,
	cancelVia,
	checkWaitVia,
	claimVia,
	core,
	freshSpace,
	holding,
	postVia,
	recording,
	releaseVia,
	startedVia,
	startWaitVia,
	stateVia,
	tokenVia,
	until,
	waited,
	waitResultVia,
	waitVia,
} from "./messages.ts";

/**
 * An agent waits for what reaches its name on a hibernating socket to its board, which the board
 * wakes as each entry that matches is added: as a blocking call the core holds, or as a task whose
 * checks the core holds. An open wait keeps its name live, and ends with its holder's claim
 * (docs/messages.md, "Waking"). A test that waits on the core, which waits in real time, runs live.
 */

const DAY = 86_400_000;

/** A moment as the contract writes it. */
const iso = (at: number) => new Date(at).toISOString();

/** A wait that holds a moment only. */
const briefly = (): Wait => ({ budgetMs: 300, keepAliveMs: 100, progress: async () => {} });

/**
 * A workspace no test has touched, its clock held a day ahead, so the alarm a claim sets is a day out
 * in real time, and runs only when a test runs it, with one of Ada's agents and one of Bo's in it.
 */
const heldSpace = () => {
	const space = freshSpace();
	const start = Date.now() + DAY;
	holdWorkspace(space, start);

	return { space, start, ada: callerIn(space, ADA), bo: callerIn(space, BO) };
};

/** A name as the board keeps it, read inside its object. */
const nameRow = (board: BoardEnvelope, name: string) =>
	Effect.map(rowsOf(board, "names"), (rows) => rows.find((row) => row["name"] === name));

/** How many wait sockets are open on the board for the name `name`, read inside its object. */
const openWaits = (board: BoardEnvelope, name: string) =>
	Effect.promise(() =>
		runInDurableObject(
			stubOf(board),
			(_board, state) =>
				state
					.getWebSockets(`wait:${name}`)
					.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN).length,
		),
	);

/** When the board's alarm is set for, read inside its object; none while it isn't set. */
const alarmOf = (board: BoardEnvelope) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => state.storage.getAlarm()),
	);

/** Runs the board's alarm now, if it is set, and answers whether it ran. */
const runAlarm = (board: BoardEnvelope) =>
	Effect.promise(() => runDurableObjectAlarm(stubOf(board)));

/** The sockets the tests opened on boards, each closed once its test is over. */
const opened: Array<WebSocket> = [];

afterEach(() => {
	vi.restoreAllMocks();

	for (const socket of opened.splice(0)) {
		try {
			socket.close(1000, "The test is over.");
		} catch {
			// Closed already.
		}
	}
});

/** What a wait socket waits for, as a board's `fetch` reads it from its query. */
interface Query {
	readonly name?: string;
	readonly epoch?: number;
	readonly person?: string;
	readonly after: number;
	readonly everything?: boolean;
	readonly label?: string;
}

/** What a board answers a look for a held wait with (`waited`). */
const Waited = Schema.Struct({ waitFor: WaitFor, page: Page });

/**
 * The label filter `label` as a wait keeps it, its value by the value's index, as the board answers
 * a look for a wait on it, and the core names it in the socket's query.
 */
const keptLabel = (board: BoardEnvelope, label: string) =>
	Effect.map(
		call(board, "waited", { everything: true, label }, Waited),
		({ waitFor }) => waitFor.label ?? "",
	);

/** A wait socket a test opened on a board, and every frame it has heard. */
interface Opened {
	readonly socket: WebSocket;
	readonly heard: Array<string>;
}

/**
 * Opens a wait socket on the board, as the core opens one for a waiting agent, and listens to it.
 * One the board refuses fails the test with the board's status and words, read in full.
 */
const openSocket = (board: BoardEnvelope, query: Query) =>
	Effect.promise(async (): Promise<Opened> => {
		const url = new URL("http://board/wait");
		url.searchParams.set("person", query.person ?? ADA.id);
		url.searchParams.set("after", String(query.after));
		url.searchParams.set("everything", query.everything === true ? "1" : "0");

		if (query.name !== undefined) {
			url.searchParams.set("name", query.name);
			url.searchParams.set("epoch", String(query.epoch ?? 1));
		}

		if (query.label !== undefined) {
			url.searchParams.set("label", query.label);
		}

		const response = await stubOf(board).fetch(
			new Request(url, { headers: { Upgrade: "websocket" } }),
		);

		const socket = response.webSocket;

		if (response.status !== 101 || socket === null) {
			throw new Error(`The board refused the wait: ${response.status} ${await response.text()}`);
		}

		const heard: Array<string> = [];
		socket.addEventListener("message", (event) => {
			heard.push(String(event.data));
		});
		socket.accept();
		opened.push(socket);

		return { socket, heard };
	});

/**
 * Every frame a test's wait socket heard, but the auto-response's pongs, once a ping is answered:
 * the board answers a ping after every frame it sent before it, so nothing sent before the ping is
 * still to come.
 */
const heardBy = ({ socket, heard }: Opened) =>
	Effect.promise(
		() =>
			new Promise<Array<string>>((resolve) => {
				const pongs = heard.filter((frame) => frame === "pong").length + 1;

				const onPong = () => {
					if (heard.filter((frame) => frame === "pong").length >= pongs) {
						socket.removeEventListener("message", onPong);
						resolve(heard.filter((frame) => frame !== "pong"));
					}
				};

				socket.addEventListener("message", onPong);
				socket.send("ping");
			}),
	);

/** The posts and replies of a page, as who wrote what. */
const said = (page: Page) =>
	page.entries.flatMap((entry) =>
		entry.kind === "post" || entry.kind === "reply" ? [`${entry.author}: ${entry.text}`] : [],
	);

/** The core's lines among the calls a spy on a console method caught that name `event`. */
const linesOf = (calls: ReadonlyArray<ReadonlyArray<unknown>>, event: string) =>
	calls.flatMap(([line]) =>
		Predicate.hasProperty(line, "event") && line.event === event ? [line] : [],
	);

describe("waiting", () => {
	it.live("wakes a waiting name when a thread is addressed to it", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const held = holding(ada, { as: reviewer });

			// The wait's socket is open once its caller is told the first lap.
			yield* held.open;
			yield* postVia(bo, { as: planner, text: "For the builder", to: ["builder"] });
			const { seq } = yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

			const page = yield* waited(held.call);

			expect(said(page)).toEqual(["planner: For you"]);
			expect(page).toMatchObject({ head: seq, more: false });
			expect(page.threads.map(({ id }) => id)).toEqual([`t${seq}`]);
			// What it answered is delivered: the name's cursor moves on to it.
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });
		}),
	);

	it.effect("wakes the holder and the starter on a reply, and nobody on a label change", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const starter = yield* claim(board, "starter");
			const holder = yield* claim(board, "holder");
			const bystander = yield* claim(board, "bystander");
			const replier = yield* claim(board, "replier");
			const { thread } = yield* post(board, { as: starter.token, text: "A thread for everyone" });
			yield* claimThread(board, holder.token, thread);

			/** Opens a wait for each of the three names, after the board's head now. */
			const waits = () =>
				Effect.gen(function* () {
					const after = yield* head(board);

					return yield* Effect.forEach([starter, holder, bystander], ({ name, epoch }) =>
						openSocket(board, { name, epoch, after }),
					);
				});

			const [forStarter, forHolder, forBystander] = yield* waits();

			if (forStarter === undefined || forHolder === undefined || forBystander === undefined) {
				return yield* Effect.die(new Error("Three waits were opened."));
			}

			yield* post(board, { as: replier.token, thread, text: "A reply" });

			expect(yield* heardBy(forStarter)).toEqual(["wake"]);
			expect(yield* heardBy(forHolder)).toEqual(["wake"]);
			expect(yield* heardBy(forBystander)).toEqual([]);

			const [again, ...others] = yield* waits();
			yield* post(board, { as: replier.token, thread, labels: { state: "done" } });

			for (const each of [again, ...others]) {
				if (each !== undefined) {
					expect(yield* heardBy(each)).toEqual([]);
				}
			}
		}),
	);

	it.effect("wakes a wait on everything at any entry, and one on a label only in its threads", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const writer = yield* claim(board, "writer");
			const reader = yield* claim(board, "reader");
			const after = yield* head(board);
			const everything = yield* openSocket(board, { after, everything: true });

			const open = yield* openSocket(board, {
				after,
				everything: true,
				label: yield* keptLabel(board, "state=open"),
			});

			const forReader = yield* openSocket(board, {
				name: reader.name,
				epoch: reader.epoch,
				after,
				label: "state",
			});

			// A post for the reader in a thread carrying no label wakes the wait on everything alone.
			const { thread } = yield* post(board, {
				as: writer.token,
				text: "Unlabelled",
				to: ["reader"],
			});

			expect(yield* heardBy(everything)).toEqual(["wake"]);
			expect(yield* heardBy(open)).toEqual([]);
			expect(yield* heardBy(forReader)).toEqual([]);

			// Labelled, the thread wakes the wait on everything in it, the label change itself included,
			// and a reply in it that reaches the reader wakes the reader's wait on its label too.
			yield* post(board, { as: writer.token, thread, labels: { state: "open" } });
			expect(yield* heardBy(open)).toEqual(["wake"]);
			expect(yield* heardBy(forReader)).toEqual([]);
			yield* post(board, { as: writer.token, thread, text: "Now labelled" });
			expect(yield* heardBy(forReader)).toEqual(["wake"]);
		}),
	);

	it.effect("answers at once when something already waits after the cursor", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "Waiting for you", to: ["reviewer"] });
			const began = Date.now();

			// Its keep-alive is 20 s, so only the board's wake answers it sooner.
			const page = yield* waitVia(ada, { as: reviewer }, recording().wait);

			expect(Date.now() - began).toBeLessThan(10_000);
			expect(said(page)).toEqual(["planner: Waiting for you"]);
		}),
	);

	it.effect("answers nothing once the budget has passed, with the head", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(ada, "alpha", "planner");
			// Nothing of these reaches the reviewer.
			yield* postVia(ada, { as: reviewer, text: "For the planner", to: ["planner"] });
			const { seq } = yield* postVia(ada, { as: planner, text: "For everyone" });

			expect(yield* waitVia(ada, { as: reviewer }, briefly())).toEqual({
				entries: [],
				threads: [],
				head: seq,
				more: false,
			});
			// Nothing up to the head reaches the name, so the cursor moves on to it.
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });

			// A wait after that head, as the answer says, is handed what comes, and moves the cursor on.
			const { seq: next } = yield* postVia(ada, {
				as: planner,
				text: "Now for you",
				to: ["reviewer"],
			});

			const page = yield* waitVia(ada, { as: reviewer, after: seq }, briefly());
			expect(said(page)).toEqual(["planner: Now for you"]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: next });
		}),
	);

	it.live(
		"moves the name's cursor on to the head each wait answers, so its next holder is handed nothing again",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = callerIn(space, ADA);
				const bo = callerIn(space, BO);
				const alpha = boardIn(space, "alpha");
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
				const planner = yield* tokenVia(bo, "alpha", "planner");

				// Something for the reviewer, then something that doesn't reach it: the wait answers the
				// first, its head past it.
				yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

				const { seq: elsewhere } = yield* postVia(bo, {
					as: planner,
					text: "For the builder",
					to: ["builder"],
				});

				const answer = yield* waitVia(ada, { as: reviewer }, recording().wait);
				expect(said(answer)).toEqual(["planner: For you"]);
				expect(answer).toMatchObject({ head: elsewhere, more: false });

				// Waiting again after that head, as the answer says, it is handed what comes next.
				const held = holding(ada, { as: reviewer, after: answer.head });
				yield* held.open;

				const { seq: next } = yield* postVia(bo, {
					as: planner,
					text: "And this",
					to: ["reviewer"],
				});

				expect(said(yield* waited(held.call))).toEqual(["planner: And this"]);
				expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: next });

				// Released and taken again: nothing waits for the name, and its first wait is handed nothing.
				yield* releaseVia(ada, { as: reviewer });
				const taken = yield* claimVia(ada, { board: "alpha", name: "reviewer" });
				expect(taken.waiting).toBe(0);
				expect((yield* waitVia(ada, { as: taken.token }, briefly())).entries).toEqual([]);
			}),
	);

	it.live("delivers a wait task's page up to the head it completed at", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const taskId = yield* startWaitVia(ada, { as: reviewer });

			// Something for the reviewer, then something that doesn't reach it, before the task's check.
			yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

			const { seq: elsewhere } = yield* postVia(bo, {
				as: planner,
				text: "For the builder",
				to: ["builder"],
			});

			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");

			const page = yield* waitResultVia(ada, taskId);
			expect(page === null ? [] : said(page)).toEqual(["planner: For you"]);
			expect(page).toMatchObject({ head: elsewhere, more: false });
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: elsewhere });
		}),
	);

	it.live("stops waiting when progress rejects, leaving the cursor where it was", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const looked = yield* head(alpha);
			const held = holding(ada, { as: reviewer });
			yield* held.open;

			// The caller goes, and then something reaches the name: it isn't handed over.
			held.leave();
			const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);
			const { seq } = yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });
			const answer = yield* waited(held.call);
			const left = linesOf(logged.mock.calls, EVENTS.callerLeft);
			logged.mockRestore();

			expect(answer.entries).toEqual([]);
			expect(held.laps()).toEqual([0, 1]);
			expect(left).toEqual([
				expect.objectContaining({
					"loopback.lap": 1,
					"loopback.handing_over": true,
					"loopback.departure": "refused",
				}),
			]);
			// The cursor stays at the head the wait's first look found, before what came: nothing up to
			// it reached the name.
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: looked });

			// The name's next wait is handed it.
			const page = yield* waitVia(ada, { as: reviewer }, recording().wait);
			expect(said(page)).toEqual(["planner: For you"]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });
		}),
	);

	it.live("completes a wait task once, and answers the same page every time it is read", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const taskId = yield* startWaitVia(ada, { as: reviewer });

			expect(taskId).toMatch(/^alpha\.[\w-]{43}$/);
			// A check with nothing come holds its budget, and the task works on.
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("working");
			expect(yield* waitResultVia(ada, taskId)).toBeNull();

			// A held check is woken by what reaches the name, and completes the task: the post comes once
			// the check is held on its socket, as its first lap says, which a keep-alive of 100 ms brings
			// soon after it opens, so only the wake can complete it.
			const held = recording(30_000, 100);
			const check = core().checkWait(ada, taskId, held.wait);
			yield* until(() => held.laps().length > 0, "told the check the first lap");
			const { seq } = yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

			expect(yield* answered(check, Schema.NullOr(WaitTaskState))).toMatchObject({
				status: "completed",
			});

			const [task] = yield* rowsOf(alpha, "wait_tasks");
			expect(task).toMatchObject({ id: taskId, person: ADA.id, name: "reviewer", up_to: seq });

			const page = yield* waitResultVia(ada, taskId);
			expect(page === null ? [] : said(page)).toEqual(["planner: For you"]);
			expect(page).toMatchObject({ head: seq, more: false });
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });

			// What comes after it completed is no part of it, however often it is read.
			yield* postVia(bo, { as: planner, text: "And this", to: ["reviewer"] });
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");
			expect(yield* waitResultVia(ada, taskId)).toEqual(page);
			expect(yield* waitResultVia(ada, taskId)).toEqual(page);
			expect(yield* rowsOf(alpha, "wait_tasks")).toEqual([task]);
		}),
	);

	it.effect(
		"says when a wait task was started, and when it completed, and that it is kept a day",
		() =>
			Effect.gen(function* () {
				const { space, start, ada, bo } = heldSpace();
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
				const planner = yield* tokenVia(bo, "alpha", "planner");
				const started = yield* startedVia(ada, { as: reviewer });

				expect(started).toEqual({
					taskId: expect.stringMatching(/^alpha\.[\w-]{43}$/),
					createdAt: iso(start),
					ttlMs: WAIT_TASK_KEEP_MS,
				});

				// While it works on, it last changed as it was started.
				holdWorkspace(space, start + 1000);

				const working = {
					status: "working",
					createdAt: iso(start),
					lastUpdatedAt: iso(start),
					ttlMs: WAIT_TASK_KEEP_MS,
				};

				expect(yield* stateVia(ada, started.taskId, { ...briefly(), budgetMs: 0 })).toEqual(
					working,
				);

				// It completes as it is checked after what reaches its name came, and says so ever after.
				yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });
				holdWorkspace(space, start + 5000);
				const completed = { ...working, status: "completed", lastUpdatedAt: iso(start + 5000) };
				expect(yield* stateVia(ada, started.taskId, briefly())).toEqual(completed);
				holdWorkspace(space, start + 9000);
				expect(yield* stateVia(ada, started.taskId, briefly())).toEqual(completed);

				// One whose claim ends completes as the first check after finds it ended, and says when
				// ever after.
				const ending = yield* startedVia(ada, { as: reviewer });
				yield* releaseVia(ada, { as: reviewer });
				holdWorkspace(space, start + 11_000);

				const ended = {
					...working,
					status: "completed",
					createdAt: iso(start + 9000),
					lastUpdatedAt: iso(start + 11_000),
				};

				expect(yield* stateVia(ada, ending.taskId, briefly())).toEqual(ended);
				holdWorkspace(space, start + 13_000);
				expect(yield* stateVia(ada, ending.taskId, briefly())).toEqual(ended);
			}),
	);

	it.effect("refuses another person's wait task", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const taskId = yield* startWaitVia(ada, { as: reviewer });
			yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

			// Bo's agent is told of no such task, and its check completes nothing.
			expect(yield* checkWaitVia(bo, taskId, briefly())).toBeNull();
			expect(yield* waitResultVia(bo, taskId)).toBeNull();
			expect(yield* checkWaitVia(bo, "alpha.unknown", briefly())).toBeNull();
			expect(yield* checkWaitVia(bo, "no board", briefly())).toBeNull();

			// Ada's is hers.
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");
			const page = yield* waitResultVia(ada, taskId);
			expect(page === null ? [] : said(page)).toEqual(["planner: For you"]);
			expect(yield* waitResultVia(bo, taskId)).toBeNull();
		}),
	);

	it.live("keeps the name live while its wait is open", () =>
		Effect.gen(function* () {
			const { space, start, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const held = holding(ada, { as: reviewer });
			yield* held.open;

			// The lease runs out with the wait open: the alarm hears from the name, which stays live.
			holdWorkspace(space, start + NAME_LEASE_MS);
			expect(yield* runAlarm(alpha)).toBe(true);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({
				holder_person: ADA.id,
				heard_at: start + NAME_LEASE_MS,
			});
			expect(yield* alarmOf(alpha)).toBe(start + 2 * NAME_LEASE_MS);
			expect((yield* rowsOf(alpha, "entries")).map(({ kind }) => kind)).toEqual(["claimed"]);

			// And it is still the reviewer's wait, woken by what reaches it.
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "Still there?", to: ["reviewer"] });
			expect(said(yield* waited(held.call))).toEqual(["planner: Still there?"]);
		}),
	);

	it.live("survives the Board hibernating while a socket waits", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const held = holding(ada, { as: reviewer });
			yield* held.open;

			// Nothing the board holds in memory keeps it from hibernating at once.
			const began = Date.now();
			yield* Effect.promise(() => evictDurableObject(stubOf(alpha)));
			expect(Date.now() - began).toBeLessThan(1000);

			yield* postVia(bo, { as: planner, text: "After the nap", to: ["reviewer"] });
			expect(said(yield* waited(held.call))).toEqual(["planner: After the nap"]);
		}),
	);

	it.live("ends a holder's waits with its claim, as the name is taken over or released", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const alpha = boardIn(space, "alpha");
			const first = yield* tokenVia(ada, "alpha", "reviewer");
			const taskId = yield* startWaitVia(ada, { as: first });
			const held = holding(ada, { as: first });
			yield* held.open;
			expect(yield* openWaits(alpha, "reviewer")).toBe(1);

			// Another of Ada's agents takes the name over: the first's wait ends at once, told why.
			const { token: second } = yield* claimVia(ada, {
				board: "alpha",
				name: "reviewer",
				take: true,
			});

			expect(yield* Effect.flip(waited(held.call))).toEqual(
				refusalAnswer(new ClaimLost({ name: "reviewer" })),
			);
			expect(yield* openWaits(alpha, "reviewer")).toBe(0);

			// Its task completes, its result the claim it lost; the new holder's own waits as it did.
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");
			expect(yield* Effect.flip(waitResultVia(ada, taskId))).toEqual(
				refusalAnswer(new ClaimLost({ name: "reviewer" })),
			);

			const next = holding(ada, { as: second });
			yield* next.open;

			// Released, the name's wait ends too.
			yield* releaseVia(ada, { as: second });
			expect(yield* Effect.flip(waited(next.call))).toEqual(
				refusalAnswer(new ClaimLost({ name: "reviewer" })),
			);
			expect(yield* openWaits(alpha, "reviewer")).toBe(0);
		}),
	);

	it.effect("deletes a wait task a day on from the board's alarm, keeping each lease's time", () =>
		Effect.gen(function* () {
			const { space, start, ada } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const taskId = yield* startWaitVia(ada, { as: reviewer });

			// The lease's end comes first; the task's day is kept for after it.
			expect(yield* alarmOf(alpha)).toBe(start + NAME_LEASE_MS);
			holdWorkspace(space, start + NAME_LEASE_MS);
			expect(yield* runAlarm(alpha)).toBe(true);
			expect((yield* rowsOf(alpha, "entries")).map(({ kind }) => kind)).toEqual([
				"claimed",
				"lapsed",
			]);
			expect(yield* alarmOf(alpha)).toBe(start + WAIT_TASK_KEEP_MS);
			expect(yield* rowsOf(alpha, "wait_tasks")).toHaveLength(1);

			// A day on, it is no task, and the alarm deletes it, set for nothing after.
			holdWorkspace(space, start + WAIT_TASK_KEEP_MS - 1);
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");
			holdWorkspace(space, start + WAIT_TASK_KEEP_MS);
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBeNull();
			expect(yield* runAlarm(alpha)).toBe(true);
			expect(yield* rowsOf(alpha, "wait_tasks")).toEqual([]);
			expect(yield* alarmOf(alpha)).toBeNull();
		}),
	);
});

/** Starts a wait task on `board` for `input`, answering its id. */
const startOn = (
	board: BoardEnvelope,
	input: { readonly as?: string; readonly everything?: boolean },
) => call(board, "startWait", input, Schema.Struct({ taskId: Schema.String }));

/** `count` starts of the wait task `input` asks for, one after another. */
const starts = (
	board: BoardEnvelope,
	input: { readonly as?: string; readonly everything?: boolean },
	count: number,
) => Effect.forEach(Array.from({ length: count }), () => startOn(board, input), { discard: true });

describe("starting wait tasks", () => {
	it.effect("counts each start as a write of its name's, refusing the 61st in a minute", () =>
		Effect.gen(function* () {
			const board = freshBoard();

			// Its claim is its first write, and each start one more: 60 in all.
			const reviewer = yield* agent(board, "reviewer");
			yield* starts(board, { as: reviewer }, 59);

			// The 61st is refused, saying how many seconds until the oldest leaves the minute, and the
			// name can't post either: a start is one of its writes.
			const refused = yield* Effect.flip(startOn(board, { as: reviewer }));

			const retryAfter = Predicate.isTagged(refused, "RateLimited")
				? refused.retryAfterSeconds
				: undefined;

			expect(refused).toBeInstanceOf(RateLimited);
			expect(retryAfter).toBeGreaterThanOrEqual(1);
			expect(retryAfter).toBeLessThanOrEqual(60);
			expect(
				yield* Effect.flip(post(board, { as: reviewer, text: "One too many" })),
			).toBeInstanceOf(RateLimited);
			expect((yield* rowsOf(board, "wait_tasks")).length).toBe(59);

			// A wait as no name is counted as its person's, apart from any name: 60 start, the 61st is
			// refused.
			yield* starts(board, { everything: true }, 60);
			expect(yield* Effect.flip(startOn(board, { everything: true }))).toBeInstanceOf(RateLimited);
			expect((yield* rowsOf(board, "wait_tasks")).length).toBe(119);
		}),
	);
});

describe("a call its caller cancels on another request, as a 2025-era MCP client does", () => {
	it.live("stops the held wait, and leaves what comes for the name's next wait", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const held = holding(ada, { as: reviewer }, "session-1:7");
			yield* held.open;

			// The client cancels the call and stays: neither of its signals aborts, so the wait's laps
			// would say it is still there. Then something reaches the name: it isn't handed over.
			expect(yield* cancelVia(ada, "session-1:7")).toBeNull();
			const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);
			const { seq } = yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });
			const answer = yield* waited(held.call);
			const left = linesOf(logged.mock.calls, EVENTS.callerLeft);
			logged.mockRestore();

			expect(answer.entries).toEqual([]);
			expect(left).toEqual([
				expect.objectContaining({
					"loopback.handing_over": true,
					"loopback.departure": "cancelled",
				}),
			]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: 0 });

			// The name's next wait is handed it.
			const page = yield* waitVia(ada, { as: reviewer }, recording().wait);
			expect(said(page)).toEqual(["planner: For you"]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });
		}),
	);

	it.live("takes back what it handed a call cancelled within 30 s, for the name's next wait", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const start = Date.now();
			holdWorkspace(space, start);
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const { seq } = yield* postVia(bo, { as: planner, text: "Handed over", to: ["reviewer"] });

			// The call is handed what waits at once, and its cursor moves on.
			const handed = yield* waitVia(
				ada,
				{ as: reviewer },
				recording(30_000, 20_000, "session-4:2").wait,
			);

			expect(said(handed)).toEqual(["planner: Handed over"]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });

			// Its client cancels it 29 s later, dropping what it answered: the cursor goes back.
			holdWorkspace(space, start + 29_000);
			expect(yield* cancelVia(ada, "session-4:2")).toBeNull();
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: 0 });

			// The name's next wait is handed it again.
			expect(said(yield* waitVia(ada, { as: reviewer }, briefly()))).toEqual([
				"planner: Handed over",
			]);
		}),
	);

	it.live("leaves what it handed a call cancelled more than 30 s later", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const start = Date.now();
			holdWorkspace(space, start);
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const { seq } = yield* postVia(bo, { as: planner, text: "Long read", to: ["reviewer"] });
			yield* waitVia(ada, { as: reviewer }, recording(30_000, 20_000, "session-5:2").wait);

			// A cancel 31 s on is of an answer the client may well have used: it isn't taken back.
			holdWorkspace(space, start + 31_000);
			yield* cancelVia(ada, "session-5:2");
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: seq });
			expect((yield* waitVia(ada, { as: reviewer }, briefly())).entries).toEqual([]);
		}),
	);

	it.live("answers a wait whose call was cancelled before it began with nothing, at once", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "Waiting already", to: ["reviewer"] });

			// The cancel overtakes its call, which then finds something already waiting.
			yield* cancelVia(ada, "session-2:3");

			const answer = yield* waitVia(
				ada,
				{ as: reviewer },
				recording(30_000, 20_000, "session-2:3").wait,
			);

			expect(answer.entries).toEqual([]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: 0 });
		}),
	);

	it.live("hears a cancel that lands before the wait says which board it waits on", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "Not for that call", to: ["reviewer"] });

			// The cancel reaches the directory before the board is named to it, so no board hears it:
			// only the directory, which the wait asks after naming its board.
			landAt(space, "before waitingOn", () =>
				Effect.runPromise(Effect.asVoid(cancelVia(ada, "session-7:2"))),
			);

			const answer = yield* waitVia(
				ada,
				{ as: reviewer },
				recording(30_000, 20_000, "session-7:2").wait,
			);

			expect(answer.entries).toEqual([]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: 0 });
			expect(said(yield* waitVia(ada, { as: reviewer }, briefly()))).toEqual([
				"planner: Not for that call",
			]);
		}),
	);

	it.live("takes nothing for a call cancelled between its check and its look", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "Still not for it", to: ["reviewer"] });
			vi.spyOn(console, "info").mockImplementation(() => undefined);

			// The directory has said the call isn't cancelled; the cancel lands before the board looks,
			// with nothing handed over yet to take back: the board's look must take nothing.
			landAt(space, "after cancelled", () =>
				Effect.runPromise(Effect.asVoid(cancelVia(ada, "session-8:2"))),
			);

			const answer = yield* waitVia(
				ada,
				{ as: reviewer },
				recording(30_000, 20_000, "session-8:2").wait,
			);

			expect(answer.entries).toEqual([]);
			expect(yield* nameRow(alpha, "reviewer")).toMatchObject({ cursor: 0 });
			expect(said(yield* waitVia(ada, { as: reviewer }, briefly()))).toEqual([
				"planner: Still not for it",
			]);
		}),
	);

	it.live("lets go of what it handed a call an hour on, as it hands the next call something", () =>
		Effect.gen(function* () {
			const { space, start, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "First", to: ["reviewer"] });
			yield* waitVia(ada, { as: reviewer }, recording(30_000, 20_000, "session-9:1").wait);
			expect(yield* rowsOf(alpha, "call_handovers")).toHaveLength(1);

			// An hour on, both names claimed afresh, another call is handed what came.
			holdWorkspace(space, start + CANCEL_KEEP_MS);
			const again = yield* tokenVia(ada, "alpha", "reviewer");
			const planning = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planning, text: "Second", to: ["reviewer"] });
			yield* waitVia(ada, { as: again }, recording(30_000, 20_000, "session-9:2").wait);

			expect(yield* rowsOf(alpha, "call_handovers")).toEqual([
				expect.objectContaining({ handed_at: start + CANCEL_KEEP_MS }),
			]);
		}),
	);

	it.live("lets go of what it handed a call an hour on from the alarm, on a board gone quiet", () =>
		Effect.gen(function* () {
			const { space, start, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			yield* postVia(bo, { as: planner, text: "Handed", to: ["reviewer"] });
			yield* waitVia(ada, { as: reviewer }, recording(30_000, 20_000, "session-10:1").wait);
			expect(yield* rowsOf(alpha, "call_handovers")).toHaveLength(1);

			// The leases' end comes first; the call's hour is kept for after it.
			expect(yield* alarmOf(alpha)).toBe(start + NAME_LEASE_MS);
			holdWorkspace(space, start + NAME_LEASE_MS);
			expect(yield* runAlarm(alpha)).toBe(true);
			expect(yield* alarmOf(alpha)).toBe(start + CANCEL_KEEP_MS);

			// An hour on, the alarm lets it go, set for nothing after.
			holdWorkspace(space, start + CANCEL_KEEP_MS);
			expect(yield* runAlarm(alpha)).toBe(true);
			expect(yield* rowsOf(alpha, "call_handovers")).toEqual([]);
			expect(yield* alarmOf(alpha)).toBeNull();
		}),
	);

	it.live("reaches only the caller's own call of that name", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");
			const held = holding(ada, { as: reviewer }, "session-3:1");
			yield* held.open;

			// Another person's agent cancels a call of the same name: Ada's goes on waiting.
			yield* cancelVia(bo, "session-3:1");
			yield* postVia(bo, { as: planner, text: "Still for you", to: ["reviewer"] });

			expect(said(yield* waited(held.call))).toEqual(["planner: Still for you"]);
		}),
	);
});
