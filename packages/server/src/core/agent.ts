import type {
	ActionInput,
	Ask,
	CloseAskInput,
	PermissionInput,
	PlanReviewInput,
	TerminalAnsweredInput,
	UploadType,
	QuestionInput,
	ReviewInput,
	UpdateAskInput,
	UpdateInput,
} from "@loopbacktools/contract";
import { Clock, Data, Effect, Option } from "effect";
import { EVENTS } from "../log/events.ts";
import { MAX_ASK_BYTES, sha256 } from "./domain/ask.ts";
import type { OpenMode } from "./domain/ask.ts";
import { bytesOf } from "./domain/batches.ts";
import { ERASING_MESSAGE } from "./domain/errors.ts";
import type {
	AskClosed,
	AskNotFound,
	ContentInvalid,
	NotOpened,
	SpaceErasing,
} from "./domain/errors.ts";
import { terminalProblem } from "./domain/hooks.ts";
import type { Hook } from "./domain/hooks.ts";
import { answerSent, hookAnswer } from "./hooks.ts";
import { POLL_INTERVALS, pollEvery } from "./domain/polling.ts";
import type { PollIntervals } from "./domain/polling.ts";
import { DEPARTURES } from "../rpc.ts";
import type {
	AgentUnauthorized,
	AskNamed,
	AskOutcome,
	AskRead,
	AskSearch,
	Caller,
	Departed,
	Found,
	IssuedUpload,
	Replied,
	TaskView,
	TerminalOutcome,
	Wait,
} from "../rpc.ts";
import type { Delivery, TaskState } from "./space/operations.ts";
import type { PersonClient } from "./space/rpc.ts";
import {
	describeChange,
	describeClose,
	describeReply,
	describeSent,
	noReplyYet,
	renderAsk,
	renderSearch,
	WAITING_FOR_THE_PERSON,
} from "./replies.ts";
import type { Tool } from "./replies.ts";
import { Spaces } from "./spaces.ts";

/**
 * A task follows the reply to one of the agent's turns on an ask: `<askId>:<turn>`, where the turn
 * is the thread entry the agent's move ended with, 0 for opening the ask. Ask ids are random, and
 * a task is only ever looked for in its caller's own store.
 */
const taskIdOf = (askId: string, turn: number) => `${askId}:${turn}`;

const taskOf = (
	taskId: string,
): Option.Option<{ readonly askId: string; readonly turn: number }> => {
	const split = taskId.lastIndexOf(":");
	const turn = Number(taskId.slice(split + 1));

	if (split <= 0 || !Number.isSafeInteger(turn) || turn < 0) {
		return Option.none();
	}

	return Option.some({ askId: taskId.slice(0, split), turn });
};

/** The refusals an agent's move can meet, each with the status and code the contract declares. */
const refused = (
	status: 404 | 409 | 422,
	code: "not_found" | "ask.closed" | "content.invalid",
	message: string,
): AskOutcome => ({ outcome: "refused", status, code, message });

/**
 * An agent's call whose person's store refused it as `SpaceErasing`: it can no longer be reached,
 * as their removal from the workspace, or its erasure, is under way. Answered 401, as a credential
 * that no longer lets them in is.
 */
const UNAUTHORIZED: AgentUnauthorized = {
	outcome: "refused",
	status: 401,
	code: "auth.unauthorized",
	message: ERASING_MESSAGE,
};

const unauthorized = () => Effect.succeed(UNAUTHORIZED);

const invalid = (error: ContentInvalid) =>
	Effect.succeed(refused(422, "content.invalid", error.reason));

/** The ask an outcome is about: its id, its kind, and the client that opened it, when it said. */
const aboutOf = (ask: Ask): AskNamed =>
	ask.client === undefined
		? { askId: ask.id, kind: ask.kind }
		: { askId: ask.id, kind: ask.kind, client: ask.client };

/**
 * What a call is told of what ended its wait on an ask: the person's reply, or the agent's own close
 * (`reply`), or no reply within the wait (`none`).
 */
interface Telling {
	readonly reply: (ask: Ask, delivery: Delivery) => string;
	readonly none: (ask: Ask) => string;
}

/** What an agent's tool is told: its reply in words, or to call the tool again to keep waiting. */
const toolTells = (tool: Tool): Telling => ({
	reply: (ask, delivery) => describeReply(ask, delivery.seq),
	none: (ask) => noReplyYet(tool, ask),
});

/** What a hook's tool is told, either way: the hook's decision, as Claude Code reads it. */
const hookTells = (hook: Hook): Telling => {
	const answer = hookAnswer(hook);

	return { reply: answer, none: (ask) => answer(ask, null) };
};

const notYet = (tell: Telling, ask: Ask): AskOutcome => ({
	outcome: "waiting",
	...aboutOf(ask),
	message: tell.none(ask),
});

/**
 * A reply as the agent receives it: the contract's reply, and what it says for the agent, read from
 * the ask as it stands now, which holds the reply. A close of the agent's own, which ended its wait
 * before any reply came, is no reply, and says so.
 */
const replied = (
	space: PersonClient,
	delivery: Delivery,
	tell: Telling["reply"] = (ask, { seq }) => describeReply(ask, seq),
): Effect.Effect<Replied, AskNotFound | SpaceErasing> =>
	Effect.map(space.get(delivery.askId), (ask) => ({
		askId: delivery.askId,
		reply: delivery.reply,
		message: tell(ask, delivery),
	}));

/**
 * The turn an opened ask is followed from: its opening for a new ask, and the agent's latest move
 * for one a retried call rejoined, so its task completes with the reply still to come, not the first.
 */
const latestTurn = (ask: Ask): readonly [turn: number, at: string] => {
	const last = ask.thread.findLastIndex((entry) => entry.author === "agent");
	const entry = ask.thread[last];

	return entry === undefined ? [0, ask.createdAt] : [last + 1, entry.at];
};

/**
 * The caller's progress callback rejected: its client has gone, and no one is waiting any more. It
 * says at which lap, whether a reply was about to be handed over, and what the callback said.
 */
class CallerLeft extends Data.TaggedError("CallerLeft")<{
	readonly cause: unknown;
	readonly lap: number;
	readonly handingOver: boolean;
}> {}

/** What a caller that cancelled its call on another request said, for the core's note. */
const CANCELLED = "The caller cancelled the call on another request.";

/**
 * What told the core its caller had gone: the call cancelled on another request, or the edge's
 * departure that its callback's rejection names (`DEPARTURES`), or else a callback that refused for
 * some other reason. A rejection's message is compared with the departures' fixed texts, and never
 * written.
 */
const departureOf = (cause: unknown): Departed | "cancelled" | "refused" => {
	if (cause === CANCELLED) {
		return "cancelled";
	}

	const said = cause instanceof Error ? cause.message : undefined;

	const named = (Object.keys(DEPARTURES) as Array<Departed>).find(
		(key) => DEPARTURES[key] === said,
	);

	return named ?? "refused";
};

/**
 * Notes that the caller of a wait left, once, as a fact: a departure, not a fault. It names the ask,
 * the lap, whether a reply was about to be handed over, and what told the core the caller had gone,
 * which says all the callback's rejection would: it holds no failure. Nothing of the person or their
 * words, nor what the callback said.
 */
const noteLeft = (askId: string, left: CallerLeft) =>
	Effect.logInfo("A caller left its wait").pipe(
		Effect.annotateLogs({
			event: EVENTS.callerLeft,
			"loopback.ask.id": askId,
			"loopback.lap": left.lap,
			"loopback.handing_over": left.handingOver,
			"loopback.departure": departureOf(left.cause),
		}),
	);

/**
 * The key a named blocking call is kept under in its space: a hash of who called and the name the
 * edge gave the call, so one person's cancel never reaches another's call of the same name.
 */
const callKeyOf = (caller: Caller, call: string) => sha256(JSON.stringify([caller.actor.id, call]));

/** How many times a wait reconnects in a row, its socket dropping each time, before it gives up. */
const RECONNECTS = 8;

/** When a wait given now answers that there is no reply yet: its budget from this moment. */
const deadlineOf = (wait: Wait) => Date.now() + wait.budgetMs;

/**
 * Waits until the person replies to the ask, and takes the reply. The wait is a socket to the space,
 * which can sleep meanwhile: it wakes the socket when a reply lands. Every lap the wait pings the
 * socket and tells the caller it is alive. A socket dropped under the wait, by a restart or by the
 * space moving onto new code, is opened again, after a backoff that grows while it keeps dropping.
 * When a reply lands, the caller is asked once more whether it is still there before the reply is
 * marked delivered, and a caller that has gone, at that or at any lap, stops the wait and leaves the
 * reply for the retry, noted in one INFO line. A call still waiting at `until` answers that there is
 * no reply yet, and the agent's next call rejoins the ask. The ask was just opened or answered, so
 * one that has vanished is a broken invariant, not an error to report.
 *
 * A wait whose edge named its call (`Wait.call`) also stops as soon as its caller cancels the call
 * on another request (`cancelCall`), and the space hands the reply over only to a call that hasn't
 * been cancelled. A cancel that lands soon after the reply was handed over takes it back, in the space
 * (`TAKE_BACK_WINDOW_MS`).
 *
 * What the call is told of the reply, or of none, is `tell`'s: words for an agent's tool, and the
 * hook's decision for a hook's.
 *
 * Everything it asks the store, the wait and the calls after a reply frame alike, carries on with an
 * ask the store holds, so none may make the store learn whose it is (`learns: false`): a store that
 * no longer knows, erased with its person or its workspace meanwhile, refuses it, registering no one,
 * and the call is answered 401.
 */
const replyTo = (
	caller: Caller,
	ask: Ask,
	turn: number,
	tell: Telling,
	wait: Wait,
	until: number,
): Effect.Effect<AskOutcome, never, Spaces> =>
	Effect.gen(function* () {
		const askId = ask.id;
		const spaces = yield* Spaces;

		const space = spaces.person(
			caller.space,
			caller.actor.id,
			{ id: caller.actor.id, groups: [] },
			false,
		);

		const call = wait.call === undefined ? undefined : yield* callKeyOf(caller, wait.call);
		let step = 0;
		let drops = 0;

		/**
		 * Tells the caller the call is alive, which fails `CallerLeft` once it has gone: as a lap, or
		 * as the check before a reply is handed over.
		 */
		const stillThere = (handingOver: boolean) => {
			const lap = step;
			step += 1;

			return Effect.tryPromise({
				try: () => wait.progress(lap),
				catch: (cause) => new CallerLeft({ cause, lap, handingOver }),
			});
		};

		for (;;) {
			const taken = yield* Effect.scoped(
				Effect.gen(function* () {
					const waiter = yield* spaces.wait(caller.space, caller.actor.id, askId, turn, call);

					for (;;) {
						const left = until - Date.now();

						if (left <= 0) {
							return notYet(tell, ask);
						}

						yield* stillThere(false);
						const said = yield* Effect.timeoutOption(waiter.next, Math.min(wait.keepAliveMs, left));

						if (Option.isNone(said)) {
							// A lap with the socket alive: the drops before it are behind us.
							drops = 0;
							yield* waiter.ping;
							continue;
						}

						if (said.value === "closed") {
							return null;
						}

						if (said.value === "left") {
							return yield* new CallerLeft({ cause: CANCELLED, lap: step, handingOver: false });
						}

						const delivery = yield* space.takeReply(askId, turn);

						if (delivery !== null) {
							// What the reply says is read before it is handed over: a call that fails reading
							// it leaves the reply undelivered, for its retry.
							const told = yield* replied(space, delivery, tell.reply);
							// A caller can leave in the middle of a lap. Only one still there is handed the
							// reply: the reply of one that has gone stays undelivered, for its retry.
							yield* stillThere(true);

							// The space hands it over only if the caller hasn't cancelled the call meanwhile.
							if (!(yield* space.markDelivered(askId, delivery.seq, call))) {
								return yield* new CallerLeft({
									cause: CANCELLED,
									lap: step - 1,
									handingOver: true,
								});
							}

							const outcome: AskOutcome = { outcome: "replied", ...aboutOf(ask), ...told };

							return outcome;
						}
					}
				}),
			).pipe(Effect.catchTag("SpaceUnavailable", () => Effect.succeed(null)));

			if (taken !== null) {
				return taken;
			}

			drops += 1;

			if (drops > RECONNECTS) {
				return yield* Effect.die(new Error(`The wait on ask ${askId} kept dropping.`));
			}

			yield* Effect.sleep(Math.min(100 * 2 ** (drops - 1), 5_000) * (0.5 + Math.random()));
		}
	}).pipe(
		Effect.catchTag("CallerLeft", (left) =>
			noteLeft(ask.id, left).pipe(Effect.as(notYet(tell, ask))),
		),
		Effect.catchTag("AskNotFound", Effect.die),
		// The store erased while the call waited, and unable to learn whose it is again.
		Effect.catchTag("SpaceErasing", unauthorized),
	);

/** A move on an ask that its caller, having given no wait, follows as a task. */
const started = (ask: Ask, turn: number, at: string): AskOutcome => ({
	outcome: "started",
	taskId: taskIdOf(ask.id, turn),
	...aboutOf(ask),
	turn,
	at,
});

/** A move on an ask, waited on when the caller gave a wait, and otherwise started as a task. */
const settle = (
	tool: Tool,
	caller: Caller,
	ask: Ask,
	turn: number,
	at: string,
	wait: Wait | undefined,
): Effect.Effect<AskOutcome, never, Spaces> =>
	wait === undefined
		? Effect.succeed(started(ask, turn, at))
		: replyTo(caller, ask, turn, toolTells(tool), wait, deadlineOf(wait));

/**
 * Names the ask a call opened or rejoined to its caller, through the wait's `opened`, when it gave
 * one. The ask is open whatever the caller makes of it, so a callback that throws or rejects is
 * logged, and the call carries on. So is one still running after a lap, or once the budget that
 * runs out at `until` has: the caller hears the first lap in time, and a callback that hangs can't
 * hold the call, or every retry of it, from the reply. Its own work runs on where it runs.
 */
const tellOpened = (wait: Wait, named: AskNamed, until: number): Effect.Effect<void> => {
	const opened = wait.opened;

	if (opened === undefined) {
		return Effect.void;
	}

	return Effect.suspend(() => {
		// Called now, however short the bound: only the core's waiting on it is cut short.
		const telling = (async () => opened(named))();
		// What it comes to after the core stopped waiting is no one's to hear.
		telling.catch(() => {});
		const bound = Math.max(0, Math.min(wait.keepAliveMs, until - Date.now()));
		const ids = { "loopback.ask.id": named.askId };

		return Effect.timeoutOption(
			Effect.tryPromise(() => telling),
			bound,
		).pipe(
			Effect.flatMap((told) =>
				Option.isSome(told)
					? Effect.void
					: Effect.logWarning(
							"The caller's opened callback took too long, so the call waits without it",
						).pipe(
							Effect.annotateLogs({
								event: EVENTS.openedCallbackSlow,
								...ids,
								"loopback.waited_ms": bound,
							}),
						),
			),
			// A warning holds the failure's type alone: never what the caller's callback said.
			Effect.ignore({
				log: "Warn",
				message: "The caller's opened callback failed, so the call carries on",
			}),
			Effect.annotateLogs({ event: EVENTS.openedCallbackFailed, ...ids }),
		);
	});
};

/**
 * The store an agent's call reaches: its person's own, as its credential names them. An agent's
 * actor is its person, and everything it opens or moves on lives there.
 */
const spaceOf = (caller: Caller) =>
	Effect.gen(function* () {
		const spaces = yield* Spaces;

		return spaces.person(caller.space, caller.actor.id, { id: caller.actor.id, groups: [] });
	});

/** Who opened an ask, and with what client, as the space records it. */
const raisedBy = (caller: Caller, client: string | undefined) => ({
	actor: caller.actor,
	...(client === undefined ? {} : { client }),
});

/**
 * Opens an ask, or rejoins the one a retried call opened, then settles it. A caller that waits is
 * told which ask it is before the wait begins, and its wait's budget runs from before it is told. A
 * call that may only continue, and would have opened a new ask, answers that it opened nothing.
 */
const opening = (
	tool: Tool,
	caller: Caller,
	open: (space: PersonClient) => Effect.Effect<Ask, ContentInvalid | NotOpened | SpaceErasing>,
	wait: Wait | undefined,
) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const ask = yield* open(space);
		const [turn, at] = latestTurn(ask);

		if (wait === undefined) {
			return started(ask, turn, at);
		}

		const until = deadlineOf(wait);
		yield* tellOpened(wait, aboutOf(ask), until);

		return yield* replyTo(caller, ask, turn, toolTells(tool), wait, until);
	}).pipe(
		Effect.catchTags({
			ContentInvalid: invalid,
			NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
			SpaceErasing: unauthorized,
		}),
	);

/**
 * A hook's call: opens its ask, rejoins it, or sends its next round, as the space decides, and waits
 * for the person, always, as a blocking call: it never starts a task. Its caller is told which ask it
 * is before the wait begins, as an opening's is, and is answered the hook's decision
 * (`hookAnswer`), as `message`, however the wait ends. A call that may only continue, and would have
 * opened a new ask, answers that it opened nothing, which its edge answers as no decision.
 */
const hooked = (
	hook: Hook,
	caller: Caller,
	open: (space: PersonClient) => Effect.Effect<Ask, ContentInvalid | NotOpened | SpaceErasing>,
	wait: Wait,
) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const ask = yield* open(space);
		const [turn] = latestTurn(ask);
		const until = deadlineOf(wait);
		yield* tellOpened(wait, aboutOf(ask), until);

		return yield* replyTo(caller, ask, turn, hookTells(hook), wait, until);
	}).pipe(
		Effect.catchTags({
			ContentInvalid: invalid,
			NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
			SpaceErasing: unauthorized,
		}),
	);

/**
 * Plan mode's hook: the plan Claude Code would leave plan mode with, put to the person as a review,
 * round after round. It is answered the hook's decision (`planAnswer`).
 */
export const reviewPlan = (
	caller: Caller,
	input: PlanReviewInput,
	client: string | undefined,
	wait: Wait,
	mode?: OpenMode,
) =>
	hooked(
		"plan",
		caller,
		(space) =>
			space
				.plan({
					input,
					actor: caller.actor,
					...(client === undefined ? {} : { client }),
					...(mode === undefined ? {} : { mode }),
				})
				// The review it moves on was found a moment before: one erased since is a broken race. One
				// the person decided since is a new review's plan, which the space opens.
				.pipe(Effect.catchTag("AskNotFound", Effect.die)),
		wait,
	);

/**
 * The permission hook: a tool call Claude Code asks permission for, put to the person as a question
 * offering Allow and Deny. It is answered the hook's decision (`permissionAnswer`).
 */
export const askPermission = (
	caller: Caller,
	input: PermissionInput,
	client: string | undefined,
	wait: Wait,
	mode?: OpenMode,
) =>
	hooked(
		"permission",
		caller,
		(space) =>
			space.permission({
				input,
				actor: caller.actor,
				...(client === undefined ? {} : { client }),
				...(mode === undefined ? {} : { mode }),
			}),
		wait,
	);

/** Closing nothing: what `terminalAnswered` answers for what can't match any ask. */
const NONE_CLOSED: TerminalOutcome = { outcome: "closed", closed: 0 };

/**
 * The plugin's hooks, when Claude Code's own prompt answered first: closes the hook's asks it
 * answered, in the caller's own store, at once. An input that doesn't fit its event is refused, and
 * two that can match no ask close nothing, each reaching no store: a subagent's turn naming no agent,
 * and a plan larger than any review can show, which never opened one.
 */
export const terminalAnswered = (caller: Caller, input: TerminalAnsweredInput) =>
	Effect.gen(function* () {
		const problem = terminalProblem(input);

		if (problem !== undefined) {
			const unsaid: TerminalOutcome = {
				outcome: "refused",
				status: 422,
				code: "content.invalid",
				message: problem,
			};

			return unsaid;
		}

		if (input.event === "subagent_turn" && (input.agent ?? "") === "") {
			return NONE_CLOSED;
		}

		if (input.plan !== undefined && bytesOf(input.plan) > MAX_ASK_BYTES) {
			return NONE_CLOSED;
		}

		const space = yield* spaceOf(caller);

		const closed: TerminalOutcome = {
			outcome: "closed",
			closed: yield* space.terminal({ input, actor: caller.actor }),
		};

		return closed;
	}).pipe(Effect.catchTag("SpaceErasing", unauthorized));

export const askQuestion = (
	caller: Caller,
	input: QuestionInput,
	client: string | undefined,
	wait: Wait | undefined,
	mode?: OpenMode,
) =>
	opening(
		"ask_question",
		caller,
		(space) =>
			space.open({
				kind: "question",
				input,
				...raisedBy(caller, client),
				...(mode === undefined ? {} : { mode }),
			}),
		wait,
	);

export const requestReview = (
	caller: Caller,
	input: ReviewInput,
	client: string | undefined,
	wait: Wait | undefined,
	mode?: OpenMode,
) =>
	opening(
		"request_review",
		caller,
		(space) =>
			space.open({
				kind: "review",
				input,
				...raisedBy(caller, client),
				...(mode === undefined ? {} : { mode }),
			}),
		wait,
	);

export const requestAction = (
	caller: Caller,
	input: ActionInput,
	client: string | undefined,
	wait: Wait | undefined,
	mode?: OpenMode,
) =>
	opening(
		"request_action",
		caller,
		(space) =>
			space.open({
				kind: "action",
				input,
				...raisedBy(caller, client),
				...(mode === undefined ? {} : { mode }),
			}),
		wait,
	);

/**
 * Tells the person something that needs no answer: opens an update, or rejoins the one a retried call
 * sent while it's unread. Nothing comes back unless they ask something about it, so a caller that
 * gave a wait, a client without Tasks, is answered at once, saying it was sent, once it is told which
 * update it is, through the wait's `opened`, as an opening's caller is: it waits for nothing. A
 * caller that gave none, a client with Tasks, is answered with a task that follows the update from
 * the agent's latest move on it, as an opening's is, and completes with the person's first reply:
 * read, a question back, a dismissal, or the agent's own close. Such a caller also rejoins an update
 * read since while its reading has reached no call, as when the first answer was lost. A call that
 * may only continue, and would have sent a new update, answers that it opened nothing.
 */
export const sendUpdate = (
	caller: Caller,
	input: UpdateInput,
	client: string | undefined,
	wait: Wait | undefined,
	mode?: OpenMode,
) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);

		const ask = yield* space.open({
			kind: "update",
			input,
			...raisedBy(caller, client),
			...(mode === undefined ? {} : { mode }),
			// Only a task takes the reading, so only a task rejoins an update read since.
			asTask: wait === undefined,
		});

		if (wait === undefined) {
			const [turn, at] = latestTurn(ask);

			return started(ask, turn, at);
		}

		yield* tellOpened(wait, aboutOf(ask), deadlineOf(wait));
		const sent: AskOutcome = { outcome: "done", ...aboutOf(ask), message: describeSent(ask) };

		return sent;
	}).pipe(
		Effect.catchTags({
			ContentInvalid: invalid,
			NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
			SpaceErasing: unauthorized,
		}),
	);

/** The refusal of a move on an ask that is closed: what's left to settle needs a new ask. */
const closedAsk = () =>
	Effect.succeed(
		refused(409, "ask.closed", "That ask is closed. Open a new ask for anything still to settle."),
	);

/**
 * The refusal of a change to an ask that is closed. An update the person has read, or dismissed, is
 * closed, and news goes in a new one; one the agent closed itself is refused as any closed ask is.
 */
const closedForChange = (closed: AskClosed) =>
	closed.kind === "update" && closed.closedBy === "human"
		? Effect.succeed(
				refused(409, "ask.closed", "They've read that update. Send news in a new send_update."),
			)
		: closedAsk();

/** The refusal of a move on an ask the caller's space doesn't hold. */
const noAsk = (askId: string) => Effect.succeed(refused(404, "not_found", `No ask "${askId}".`));

/**
 * The agent's next move on an ask it opened. One on its own move hands the move back, and is
 * settled as an opening is: waited on, or started as a task. One on the person's move is done at
 * once, saying what changed, since their reply still reaches the task or call waiting on the ask,
 * or a blocking call whose wait ran out once it is made again.
 *
 * On a hook's ask, a move that hands it back is done at once too: the person's decision is the
 * hook's, and reaches Claude Code only through the hook's call, which the agent makes again.
 */
export const updateAsk = (caller: Caller, input: UpdateAskInput, wait: Wait | undefined) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		// A retried move rejoins the move it repeats, which a reply since may have followed.
		const { ask, turn, handsBack, hook } = yield* space.update(input);

		if (!handsBack) {
			const done: AskOutcome = {
				outcome: "done",
				...aboutOf(ask),
				message: describeChange(ask, turn, hook),
			};

			return done;
		}

		if (hook !== null) {
			const sent: AskOutcome = { outcome: "done", ...aboutOf(ask), message: answerSent(ask, hook) };

			return sent;
		}

		const move = ask.thread[turn - 1];

		return yield* settle("update_ask", caller, ask, turn, move?.at ?? ask.updatedAt, wait);
	}).pipe(
		Effect.catchTags({
			AskNotFound: () => noAsk(input.askId),
			AskClosed: closedForChange,
			ContentInvalid: invalid,
			SpaceErasing: unauthorized,
		}),
	);

/** Closes an ask the agent opened, at once: whatever follows it hears the agent closed it. */
export const closeAsk = (caller: Caller, input: CloseAskInput) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const ask = yield* space.close(input.askId, input.reason);
		const done: AskOutcome = { outcome: "done", ...aboutOf(ask), message: describeClose(ask) };

		return done;
	}).pipe(
		Effect.catchTags({
			AskNotFound: () => noAsk(input.askId),
			AskClosed: closedAsk,
			SpaceErasing: unauthorized,
		}),
	);

/** How many asks an agent's search finds when it doesn't say. */
const SEARCH_LIMIT = 10;

/** The time now, as the renderings date asks against it. */
const today = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/**
 * Finds asks in the caller's space, as no one in particular reads them, and says what each is in one
 * line: what the person already decided, and what is still open.
 */
export const searchAsks = (caller: Caller, input: AskSearch & { readonly limit?: number }) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const { query, project, open, limit } = input;

		const { items } = yield* space.search({
			query,
			project,
			open,
			limit: limit ?? SEARCH_LIMIT,
		});

		const found: Found = {
			outcome: "found",
			asks: items,
			message: renderSearch(items, yield* today),
		};

		return found;
	}).pipe(Effect.catchTag("SpaceErasing", unauthorized));

/** One ask in the caller's space, in full: what it shows, its thread, its notes, whose move. */
export const readAsk = (caller: Caller, input: { readonly askId: string }) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const ask = yield* space.get(input.askId);
		const read: AskRead = { outcome: "read", ask, message: renderAsk(ask, yield* today) };

		return read;
	}).pipe(
		Effect.catchTags({
			AskNotFound: () =>
				Effect.succeed<AskRead>({
					outcome: "refused",
					status: 404,
					code: "not_found",
					message: `No ask "${input.askId}".`,
				}),
			SpaceErasing: unauthorized,
		}),
	);

/** A task as its agent polls it, with the reply it completed with, as the agent receives it. */
const taskView = (
	taskId: string,
	state: TaskState,
	pollMs: PollIntervals,
	reply: Replied | null,
): Effect.Effect<TaskView> => {
	const times = {
		taskId,
		createdAt: state.createdAt,
		lastUpdatedAt: state.lastUpdatedAt,
		pollIntervalMs: pollEvery(state.createdAt, Date.now(), pollMs),
	};

	switch (state.status) {
		case "working":
			return Effect.succeed({ ...times, status: "working", message: WAITING_FOR_THE_PERSON });
		case "cancelled":
			return Effect.succeed({ ...times, status: "cancelled" });
		case "completed":
			return reply === null
				? Effect.die(new Error(`Task ${taskId} completed with no reply.`))
				: Effect.succeed({ ...times, status: "completed", ...reply });
	}
};

/** Runs a task request against the task's ask; an ask or turn the space does not hold is no task. */
const task = (
	caller: Caller,
	taskId: string,
	pollMs: PollIntervals,
	program: (
		space: PersonClient,
		askId: string,
		turn: number,
	) => Effect.Effect<TaskState, AskNotFound | SpaceErasing>,
): Effect.Effect<TaskView | null, never, Spaces> =>
	Option.match(taskOf(taskId), {
		onNone: () => Effect.succeed(null),
		onSome: ({ askId, turn }) =>
			Effect.gen(function* () {
				const space = yield* spaceOf(caller);
				const state = yield* program(space, askId, turn);
				const reply = state.reply === null ? null : yield* replied(space, state.reply);

				return yield* taskView(taskId, state, pollMs, reply);
			}).pipe(
				Effect.catchTags({
					AskNotFound: () => Effect.succeed(null),
					// A task's methods answer no refusal but "no such task", which is what a task in a store
					// that can no longer be reached, its person's removal or the workspace's erasure under
					// way, now is to its caller.
					SpaceErasing: () => Effect.succeed(null),
				}),
			),
	});

export const followTask = (
	caller: Caller,
	taskId: string,
	pollMs: PollIntervals = POLL_INTERVALS,
) => task(caller, taskId, pollMs, (space, askId, turn) => space.followTask(askId, turn, pollMs));

export const cancelTask = (
	caller: Caller,
	taskId: string,
	pollMs: PollIntervals = POLL_INTERVALS,
) => task(caller, taskId, pollMs, (space, askId, turn) => space.cancelTask(askId, turn));

/**
 * The caller cancelled its blocking call `call` on another request, naming it as its edge named the
 * call's wait. Its wait stops, and a reply already handed to it goes back for the retry.
 */
export const cancelCall = (caller: Caller, call: string) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		yield* space.cancelCall(yield* callKeyOf(caller, call));
	}).pipe(
		// A cancel is a notification, answered by no one: in a store that can no longer be reached,
		// no call of theirs runs to stop, and there is nothing to do.
		Effect.catchTag("SpaceErasing", () => Effect.void),
	);

export const createUpload = (caller: Caller, contentType: UploadType) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const issued: IssuedUpload = { outcome: "issued", ...(yield* space.createUpload(contentType)) };

		return issued;
	}).pipe(Effect.catchTag("SpaceErasing", unauthorized));
