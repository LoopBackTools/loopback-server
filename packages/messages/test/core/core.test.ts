import { describe, expect, it } from "@effect/vitest";
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Option, Predicate, Schema } from "effect";
import { vi } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import { Boards, Claimed, Posted, ThreadClaimed } from "../../src/contract/schema.ts";
import { leaseOf } from "../../src/core/board/object.ts";
import { BoardInvalid, NameNotHeld } from "../../src/domain/errors.ts";
import { refusalOf as refusalAnswer } from "../../src/domain/refusals.ts";
import { NAME_LEASE_MS, RECEIPT_KEEP_MS, sweptAt } from "../../src/domain/limits.ts";
import { claimedText } from "../../src/domain/text.ts";
import { MessagesCore } from "../../src/core/core.ts";
import { liveUpgrade } from "../../src/rpc/index.ts";
import { boardName, decodeExit, RESTART_REASON } from "../../src/core/rpc.ts";
import type { ExitJson } from "../../src/core/rpc.ts";
import { BO, rowsOf, stubOf } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { hangAt, silence } from "./landing.ts";
import { refusing, reset, unanswering } from "./worker.ts";
import type { UnansweredCore } from "./worker.ts";
import {
	callerIn,
	answered,
	boardIn,
	boardsVia,
	claimVia,
	core,
	directoryRows,
	followVia,
	freshSpace,
	postVia,
	readVia,
	releaseVia,
	startWaitVia,
	tokenVia,
	until,
} from "./messages.ts";

/**
 * Messages' core as an edge and a host reach it: each call routed to the board it names, by its
 * input or by the token it presents, a workspace's boards listed by its directory once each has
 * opened, and a workspace erased whole (docs/messages.md, "The history").
 */

const DAY = 86_400_000;

/**
 * A workspace no test has touched, its clock held a day ahead, so the alarm a claim sets is a day out
 * in real time, and runs only when a test runs it. Answers the workspace and the moment held.
 */
const heldSpace = () => {
	const space = freshSpace();
	const start = Date.now() + DAY;
	holdWorkspace(space, start);

	return { space, start };
};

/** A moment as the contract writes it. */
const iso = (at: number) => new Date(at).toISOString();

describe("the core", () => {
	it.live(
		"answers a read on a board while a claim's or a first post's call to the directory hangs",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = callerIn(space);
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");

				/** Whether a read of the board, made now, answers within two seconds. */
				const answers = Effect.suspend(() =>
					Effect.map(
						Effect.timeoutOption(readVia(ada, { board: "alpha" }), "2 seconds"),
						Option.isSome,
					),
				);

				// A claim waits on the directory: the board takes reads meanwhile.
				const claiming = hangAt(space, "after reached");
				const claim = core().claim(ada, { board: "alpha", name: "planner" });
				yield* until(claiming.held, "held the claim's call to the directory");
				expect(yield* answers).toBe(true);
				claiming.letGo();
				expect((yield* answered(claim, Claimed)).name).toBe("planner");

				// So does the board's first post, which tells the directory the board opened.
				const opening = hangAt(space, "before opened");
				const posting = core().post(ada, { as: reviewer, text: "The first post" });
				yield* until(opening.held, "held the first post's call to the directory");
				expect(yield* answers).toBe(true);
				opening.letGo();
				expect((yield* answered(posting, Posted)).thread).toMatch(/^t\d+$/);
			}),
		30_000,
	);

	it.effect("lists a workspace's boards once each has opened", () =>
		Effect.gen(function* () {
			const { space, start } = heldSpace();
			const ada = callerIn(space);

			// A name taken opens nothing.
			const alpha = yield* tokenVia(ada, "alpha", "reviewer");
			expect(yield* boardsVia(ada)).toEqual({ boards: [] });

			holdWorkspace(space, start + 1000);
			yield* postVia(ada, { as: alpha, text: "The first post opens alpha" });

			const beta = yield* tokenVia(ada, "beta", "reviewer");
			holdWorkspace(space, start + 2000);
			yield* postVia(ada, { as: beta, text: "And beta" });

			// A later post moves no board's opening.
			holdWorkspace(space, start + 3000);
			yield* postVia(ada, { as: alpha, text: "Again on alpha" });

			// A token that holds no name on a board opens nothing there.
			const forged = yield* Effect.flip(
				postVia(ada, { as: `gamma.${"x".repeat(43)}`, text: "Nobody's" }),
			);

			expect(forged).toEqual(refusalAnswer(new NameNotHeld()));

			const listed = {
				boards: [
					{ name: "alpha", openedAt: iso(start + 1000) },
					{ name: "beta", openedAt: iso(start + 2000) },
				],
			};

			expect(yield* boardsVia(ada)).toEqual(listed);
			// The person watching sees the same, and so does a read with no board and no token.
			expect(yield* boardsVia(callerIn(space, BO))).toEqual(listed);
			expect(yield* answered(core().read(ada, {}), Boards)).toEqual(listed);
			// Another workspace lists none of them.
			expect(yield* boardsVia(callerIn(freshSpace()))).toEqual({ boards: [] });
		}),
	);

	it.effect("routes every call to the board its envelope names, and only there", () =>
		Effect.gen(function* () {
			const { space } = heldSpace();
			const ada = callerIn(space);
			const alpha = yield* tokenVia(ada, "alpha", "reviewer");
			const beta = yield* tokenVia(ada, "beta", "reviewer");

			expect(alpha).toMatch(/^alpha\.[A-Za-z0-9_-]{43}$/);
			expect(beta).toMatch(/^beta\.[A-Za-z0-9_-]{43}$/);

			// A post goes to the board its token names.
			const posted = yield* postVia(ada, { as: alpha, text: "Only on alpha" });
			const onAlpha = yield* rowsOf(boardIn(space, "alpha"), "entries");
			const onBeta = yield* rowsOf(boardIn(space, "beta"), "entries");

			expect(onAlpha.map(({ kind }) => kind)).toEqual(["claimed", "opened", "post"]);
			expect(onBeta.map(({ kind }) => kind)).toEqual(["claimed"]);

			// A read goes to the board it names, or with a token alone, to the token's.
			const read = yield* readVia(ada, { board: "alpha" });
			expect(read.entries.map(({ kind }) => kind)).toEqual(["claimed", "opened", "post"]);
			expect((yield* readVia(ada, { for: beta, after: 0 })).head).toBe(1);
			expect((yield* readVia(ada, { board: "beta" })).head).toBe(1);

			// So does a thread's claim, and a release.
			expect(
				yield* answered(core().claim(ada, { as: alpha, thread: posted.thread }), ThreadClaimed),
			).toEqual({ thread: posted.thread, epoch: 1 });
			expect(yield* releaseVia(ada, { as: beta })).toEqual({ released: "name" });
			expect((yield* rowsOf(boardIn(space, "beta"), "entries")).map(({ kind }) => kind)).toEqual([
				"claimed",
				"released",
			]);
			expect((yield* rowsOf(boardIn(space, "alpha"), "threads"))[0]?.["held_by"]).toBe("reviewer");

			// The same board's name in another workspace is another board.
			const elsewhere = yield* readVia(callerIn(freshSpace()), { board: "alpha" });
			expect(elsewhere).toEqual({ entries: [], threads: [], head: 0, more: false });

			// A token that names no board holds no name; a board's name that isn't one is refused.
			for (const token of ["no-dot-at-all", ".nothing-before", "Not A Board.abc"]) {
				expect(yield* Effect.flip(postVia(ada, { as: token, text: "Lost" }))).toEqual(
					refusalAnswer(new NameNotHeld()),
				);
			}

			expect(yield* Effect.flip(readVia(ada, { board: "Not A Board" }))).toEqual(
				refusalAnswer(new BoardInvalid()),
			);
			expect(yield* Effect.flip(claimVia(ada, { name: "reviewer" }))).toEqual(
				refusalAnswer(new BoardInvalid()),
			);
		}),
	);

	it.effect("erases every board and the directory", () =>
		Effect.gen(function* () {
			const { space } = heldSpace();
			const ada = callerIn(space);
			const alpha = yield* tokenVia(ada, "alpha", "reviewer");
			const beta = yield* tokenVia(ada, "beta", "reviewer");
			yield* postVia(ada, { as: alpha, text: "On alpha", labels: { state: "open" } });
			yield* postVia(ada, { as: beta, text: "On beta" });
			// A board with only a name taken, which the directory knows and doesn't list.
			yield* tokenVia(ada, "gamma", "scout");
			// And one with only a wait task as no name, which it knows as well.
			yield* startWaitVia(callerIn(space), { board: "delta", everything: true });

			yield* Effect.promise(() => core().erase(space));

			// Afterwards a read finds an unopened board, and the workspace lists none.
			for (const board of ["alpha", "beta", "gamma", "delta"]) {
				expect(yield* readVia(ada, { board })).toEqual({
					entries: [],
					threads: [],
					head: 0,
					more: false,
				});

				for (const table of [
					"entries",
					"threads",
					"thread_labels",
					"names",
					"holders",
					"wait_tasks",
					"person_keys",
					"board_keys",
				]) {
					expect(yield* rowsOf(boardIn(space, board), table)).toEqual([]);
				}

				const alarm = yield* Effect.promise(() =>
					runInDurableObject(stubOf(boardIn(space, board)), (_board, state) =>
						state.storage.getAlarm(),
					),
				);

				expect(alarm).toBeNull();
			}

			expect(yield* boardsVia(ada)).toEqual({ boards: [] });
			expect(yield* directoryRows(space, "boards")).toEqual([]);

			// Its tokens hold nothing, and erasing it again is safe.
			expect(yield* Effect.flip(postVia(ada, { as: alpha, text: "Late" }))).toEqual(
				refusalAnswer(new NameNotHeld()),
			);

			yield* Effect.promise(() => core().erase(space));
			expect(yield* boardsVia(ada)).toEqual({ boards: [] });
		}),
	);

	it.effect("follows a board from its head, moving no name's cursor and keeping no name live", () =>
		Effect.gen(function* () {
			const { space, start } = heldSpace();
			const ada = callerIn(space);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const planner = yield* tokenVia(bo, "alpha", "planner");

			// With no cursor, a follower starts at the head, from now.
			expect(yield* followVia(callerIn(space), { board: "alpha" })).toEqual({
				entries: [],
				threads: [],
				head: 2,
				more: false,
			});

			const { seq } = yield* postVia(bo, { as: planner, text: "For you", to: ["reviewer"] });

			/** The reviewer's name as the board keeps it: when it was last heard from, and its cursor. */
			const reviewerRow = () =>
				Effect.map(rowsOf(alpha, "names"), (rows) => {
					const row = rows.find(({ name }) => name === "reviewer");

					return { heardAt: row?.["heard_at"], cursor: row?.["cursor"] };
				});

			// Late enough in its lease that anything that hears from the name renews it.
			holdWorkspace(space, start + NAME_LEASE_MS - 1000);

			const followed = yield* followVia(ada, { for: reviewer, after: 0 });
			expect(followed.entries.map((entry) => entry.seq)).toEqual([seq]);
			expect(followed.head).toBe(seq);
			expect(yield* reviewerRow()).toEqual({ heardAt: start, cursor: 1 });

			// Following the board itself hears from no name.
			const watched = yield* followVia(callerIn(space), { board: "alpha", after: 0 });
			expect(watched.entries.length).toBeGreaterThan(0);
			expect(yield* reviewerRow()).toEqual({ heardAt: start, cursor: 1 });

			// A read for the name, by contrast, is heard from and moves the cursor.
			yield* readVia(ada, { for: reviewer });
			expect(yield* reviewerRow()).toEqual({ heardAt: start + NAME_LEASE_MS - 1000, cursor: seq });
		}),
	);

	it.effect(
		"says the lease the board runs in its claim, which the claim's text tells the agent",
		() =>
			Effect.gen(function* () {
				const { space } = heldSpace();
				const envelope = boardIn(space, "auth-migration");
				const board = exports.ShortLeaseBoard.getByName(boardName(space, "auth-migration"));

				const claimed = yield* Effect.promise(() =>
					runInDurableObject(board, (short) =>
						short.call("claimName", { name: "reviewer" }, envelope),
					),
				).pipe(
					Effect.flatMap((json) => decodeExit(json)),
					Effect.flatMap((value) => Schema.decodeUnknownEffect(Claimed)(value).pipe(Effect.orDie)),
				);

				expect(claimed.leaseMs).toBe(2000);
				expect(claimedText(claimed).split("\n")[0]).toMatch(/at least every 2 seconds\.$/u);
			}),
	);

	it.effect("leases names for the deployment's MESSAGES_NAME_LEASE_MS, never under a second", () =>
		Effect.gen(function* () {
			expect(leaseOf({})).toBe(NAME_LEASE_MS);
			expect(leaseOf({ MESSAGES_NAME_LEASE_MS: "" })).toBe(NAME_LEASE_MS);
			expect(leaseOf({ MESSAGES_NAME_LEASE_MS: "1000" })).toBe(1000);

			for (const refused of ["999", "0", "-5000", "1.5e3", "2000ms", " 2000", 2000]) {
				expect(() => leaseOf({ MESSAGES_NAME_LEASE_MS: refused })).toThrow(
					"MESSAGES_NAME_LEASE_MS must be a whole number of milliseconds, at least 1000, not",
				);
			}

			// A board given two seconds lapses a name two seconds after its agent was last heard from.
			const { space, start } = heldSpace();
			const envelope = boardIn(space, "auth-migration");
			const board = exports.ShortLeaseBoard.getByName(boardName(space, "auth-migration"));

			yield* Effect.promise(() =>
				runInDurableObject(board, (short) =>
					short.call("claimName", { name: "reviewer" }, envelope),
				),
			);

			/** When the board's alarm is set for, and the kinds of its entries, read inside its object. */
			const kinds = () =>
				Effect.promise(() =>
					runInDurableObject(board, async (_short, state) => ({
						alarm: await state.storage.getAlarm(),
						kinds: state.storage.sql
							.exec<{ kind: string }>("SELECT kind FROM entries ORDER BY seq")
							.toArray()
							.map(({ kind }) => kind),
					})),
				);

			expect(yield* kinds()).toEqual({ alarm: start + 2000, kinds: ["claimed"] });

			holdWorkspace(space, start + 2000);
			expect(yield* Effect.promise(() => runDurableObjectAlarm(board))).toBe(true);
			// Set for nothing but the claim's receipt, kept two days.
			expect(yield* kinds()).toEqual({
				alarm: sweptAt(start + RECEIPT_KEEP_MS),
				kinds: ["claimed", "lapsed"],
			});
		}),
	);

	it.effect("refuses to start a board whose deployment leases names for less than a second", () =>
		Effect.gen(function* () {
			const space = freshSpace();

			/**
			 * What the board named `board` answers a claim of "reviewer" with, its Exit as it crossed,
			 * copied off the RPC result, as the core takes a board's answer.
			 */
			const claimOn = (board: string) =>
				Effect.tryPromise(async (): Promise<ExitJson> => {
					const stub = exports.LeasedBoard.getByName(boardName(space, board));

					return structuredClone(
						await stub.call("claimName", { name: "reviewer" }, boardIn(space, board)),
					);
				});

			// Given 999 ms, the board throws as the platform starts it, and takes no call.
			const refused = yield* Effect.flip(claimOn("lease-999"));
			const said = Predicate.isError(refused.cause) ? refused.cause.message : "";

			expect(said).toBe(
				'MESSAGES_NAME_LEASE_MS must be a whole number of milliseconds, at least 1000, not "999".',
			);

			// Given a second, the shortest it takes, the same board starts, and leases for that.
			const claimed = yield* claimOn("lease-1000").pipe(
				Effect.flatMap((json) => decodeExit(json)),
				Effect.flatMap((value) => Schema.decodeUnknownEffect(Claimed)(value).pipe(Effect.orDie)),
			);

			expect(claimed).toMatchObject({ name: "reviewer", leaseMs: 1000 });
		}),
	);
});

/** The core's lines among the calls a spy on a console method caught that name `event`. */
const linesOf = (calls: ReadonlyArray<ReadonlyArray<unknown>>, event: string) =>
	calls.flatMap(([line]) =>
		Predicate.hasProperty(line, "event") && line.event === event ? [line] : [],
	);

/**
 * Runs `call`, catching the lines the core writes meanwhile as warnings and as errors, which are the
 * test's to read: what `call` settled with, and the lines.
 */
const logging = async <A>(call: () => Promise<A> | A) => {
	const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	const errored = vi.spyOn(console, "error").mockImplementation(() => undefined);

	try {
		const [settled] = await Promise.allSettled([(async () => call())()]);

		return { settled, warnings: [...warned.mock.calls], errors: [...errored.mock.calls] };
	} finally {
		warned.mockRestore();
		errored.mockRestore();
	}
};

/**
 * The core's entrypoint as a test makes it, over stores that reject every call with what `rejecting`
 * makes, or that aren't bound yet (`unanswering`).
 */
const coreOver = (rejecting?: () => Error) =>
	new MessagesCore(unanswering(createExecutionContext(), rejecting), env);

/** A caller of the core naming revision 2 of the answer, as its adapter names it. */
const atTwo = <Caller extends object>(caller: Caller) => ({ ...caller, rpc: 2 });

/** What the core answers a call whose store never answered: a value, never a throw. */
const UNANSWERED = {
	rpc: 2,
	ok: false,
	error: { code: "StoreUnreachable", message: "A store didn't answer. The callee logged why." },
};

/** The platform's rejection of a call to a store, with its marks. */
const marked = (marks: Readonly<Record<string, boolean>>) => () =>
	Object.assign(new Error("The store couldn't be reached."), marks);

describe("a store that didn't answer", () => {
	it("answers the call StoreUnreachable across the binding, a value, logged once as a warning and never as an error", async () => {
		const space = freshSpace();
		// SAFETY: the test project binds UNANSWERED_CORE to this Worker's own UnansweredCore entrypoint.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher
		const unanswered = env.UNANSWERED_CORE as Service<UnansweredCore>;

		const { settled, warnings, errors } = await logging(async () =>
			unanswered.post(atTwo(callerIn(space)), { as: "alpha.token", text: "Hello." }),
		);

		// Told by its code, across RPC, as the server's is, with its fixed text alone.
		expect(settled).toEqual({ status: "fulfilled", value: UNANSWERED });

		// Written by the core's service, naming the release it ships in, as the server's lines do.
		expect(linesOf(warnings, "messages.store_unreachable")).toEqual([
			expect.objectContaining({
				"service.name": "loopback-messages-core",
				"service.version": manifest.version,
				"loopback.call": "post",
				"loopback.space.id": space,
			}),
		]);

		expect(linesOf(errors, "boundary.call_failed")).toEqual([]);
		expect(JSON.stringify(settled)).not.toContain(reset().message);
	});

	it("answers a call StoreUnreachable whatever the platform marked its store's rejection with, as the store restarts, or while its class isn't bound yet", async () => {
		const space = freshSpace();

		for (const [what, unanswered] of [
			["retryable", coreOver(marked({ retryable: true }))],
			["reset", coreOver(marked({ durableObjectReset: true }))],
			["overloaded", coreOver(marked({ overloaded: true }))],
			// A board restarting onto newer code, which it rejects a call with, unmarked.
			["restarting", coreOver(() => new Error(RESTART_REASON))],
			["unbound", coreOver()],
		] as const) {
			// A post, which is never made twice, so each core is called once.
			// oxlint-disable-next-line no-await-in-loop -- one core after another, so each one's lines are its own
			const { settled, warnings, errors } = await logging(async () =>
				unanswered.post(atTwo(callerIn(space)), { as: "alpha.token", text: "Hello." }),
			);

			expect(settled, what).toEqual({ status: "fulfilled", value: UNANSWERED });
			expect(linesOf(warnings, "messages.store_unreachable"), what).toHaveLength(1);
			expect(linesOf(errors, "boundary.call_failed"), what).toEqual([]);
		}

		// A host's call answers the same, and a live socket's opening is 503 `core.retry_later`, once
		// their tries are spent, as each is safe to make twice.
		const reached = coreOver(marked({ durableObjectReset: true }));

		/** A call, and what it answers: a host's call's result, or a live socket's refusal, read. */
		type Answered = object;

		const calls: ReadonlyArray<readonly [string, () => Promise<Answered>, Answered]> = [
			["erase", async () => reached.erase(space), UNANSWERED],
			[
				"fetch",
				async () => {
					const opened = await reached.fetch(
						liveUpgrade(
							{ caller: callerIn(space), input: { board: "alpha" }, until: Infinity },
							{ Upgrade: "websocket" },
						),
					);

					return {
						status: opened.status,
						retryAfter: opened.headers.get("Retry-After"),
						body: await opened.json(),
					};
				},
				{
					status: 503,
					retryAfter: "5",
					body: { code: "core.retry_later", message: "A store didn't answer. Try again." },
				},
			],
		];

		for (const [what, call, answer] of calls) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another, so each one's lines are its own
			const { settled, warnings } = await logging(call);

			expect(settled, what).toEqual({ status: "fulfilled", value: answer });
			expect(linesOf(warnings, "messages.store_unreachable"), what).toHaveLength(1);
		}
	}, 30_000);

	it("answers a call StoreUnreachable when its board's call to the directory was never answered, logged once as a warning", async () => {
		const space = freshSpace();
		silence(space);

		const { settled, warnings, errors } = await logging(async () =>
			core().claim(callerIn(space), { board: "alpha", name: "planner" }),
		);

		// The board tells its directory of itself before it takes a first name, and the directory never
		// answered it: what the board's call died of crossed the board's RPC as itself, a store that
		// never answered, one hop away.
		expect(settled).toMatchObject({ status: "rejected" });
		expect(settled.status === "rejected" ? settled.reason : undefined).toMatchObject({
			error: { code: "StoreUnreachable", message: "A store didn't answer. The callee logged why." },
		});

		expect(linesOf(warnings, "messages.store_unreachable")).toEqual([
			expect.objectContaining({ "loopback.call": "claim", "loopback.space.id": space }),
		]);

		expect(linesOf(errors, "boundary.call_failed")).toEqual([]);
	}, 30_000);

	it("answers a call whose store rejected with no mark of the platform's StoreUnreachable, logged once as a warning, as the server's core does", async () => {
		const space = freshSpace();
		const words = `unmarked-${crypto.randomUUID()}`;

		// As the platform rejects a call to an object it can't reach: an error quoting what it likes,
		// marked as nothing it may try again (`unreached` in packages/server/test/edge/worker.ts).
		const { settled, warnings, errors } = await logging(async () =>
			coreOver(() => new Error(`internal error; reference = ${words}`)).boards(
				atTwo(callerIn(space)),
			),
		);

		expect(settled).toEqual({ status: "fulfilled", value: UNANSWERED });

		expect(linesOf(warnings, "messages.store_unreachable")).toEqual([
			expect.objectContaining({
				"exception.type": "StoreUnanswered",
				"loopback.call": "boards",
				"loopback.space.id": space,
			}),
		]);

		expect(errors).toEqual([]);
		expect(JSON.stringify(warnings)).not.toContain(words);
	});
});

describe("a store reset as a call reached it", () => {
	it("is called again, on a fresh stub, where the call is safe to run twice, and never otherwise", async () => {
		const space = freshSpace();
		const ada = callerIn(space);
		const writer = await Effect.runPromise(tokenVia(ada, "alpha", "writer"));
		await Effect.runPromise(postVia(ada, { as: writer, text: "Opens alpha" }));
		const refusals: Array<Error> = [];
		const { ctx, stubs } = refusing(createExecutionContext(), refusals);
		const refused = new MessagesCore(ctx, env);

		// A follower's read moves nothing, so a board reset as it reached it is called again.
		refusals.push(reset());
		expect(await refused.follow(ada, { board: "alpha", after: 0 })).toMatchObject({
			data: { status: 200 },
		});
		expect(stubs()).toBe(2);

		// So is one that met the board's own restart onto newer code, which the platform doesn't mark.
		refusals.push(new Error(RESTART_REASON));
		expect(await refused.follow(ada, { board: "alpha", after: 0 })).toMatchObject({
			data: { status: 200 },
		});
		expect(stubs()).toBe(4);

		// And the workspace's boards, from its directory.
		refusals.push(reset());

		expect(await refused.boards(ada)).toMatchObject({
			data: { status: 200, body: { boards: [expect.objectContaining({ name: "alpha" })] } },
		});

		expect(stubs()).toBe(6);

		// A post is not: the board may have taken it before its answer was lost, so making it again
		// could post it twice. It is the caller's to make again.
		refusals.push(reset());

		const posted = await logging(async () =>
			refused.post(atTwo(ada), { as: writer, text: "Twice?" }),
		);

		expect(posted.settled).toEqual({ status: "fulfilled", value: UNANSWERED });
		expect(linesOf(posted.warnings, "messages.store_unreachable")).toHaveLength(1);
		expect(stubs()).toBe(7);

		// Nor is any call to an object overloaded.
		refusals.push(Object.assign(reset(), { overloaded: true }));

		const overloaded = await logging(async () =>
			refused.follow(atTwo(ada), { board: "alpha", after: 0 }),
		);

		expect(overloaded.settled).toEqual({ status: "fulfilled", value: UNANSWERED });
		expect(stubs()).toBe(8);
		expect(refusals).toEqual([]);
	}, 30_000);
});
