import type {
	Ask,
	BriefingAnswerInput,
	BriefingAsk,
	BriefingInput,
	FollowUpInput,
	ImageType,
	QuestionInput,
	ReviewInput,
	ToolReply,
} from "@loopbacktools/contract";
import { Data, Effect, Option } from "effect";
import { type OpenMode, sha256 } from "./domain/ask.ts";
import type { AskNotFound, ContentInvalid, NotOpened } from "./domain/errors.ts";
import { POLL_INTERVALS, type PollIntervals, pollEvery } from "./domain/polling.ts";
import type {
	AskNamed,
	AskOutcome,
	Caller,
	IssuedUpload,
	Replied,
	TaskView,
	Wait,
} from "../rpc.ts";
import type { Delivery, TaskState } from "./space/operations.ts";
import type { PersonClient } from "./space/rpc.ts";
import { Spaces } from "./spaces.ts";
import { describe, noReplyYet, type Tool, WAITING_FOR_THE_PERSON } from "./words.ts";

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
	if (split <= 0 || !Number.isSafeInteger(turn) || turn < 0) return Option.none();
	return Option.some({ askId: taskId.slice(0, split), turn });
};

/** The refusals an agent's move can meet, each with the status and code the contract declares. */
const refused = (
	status: 404 | 409 | 422,
	code: "not_found" | "ask.closed" | "ask.human_turn" | "content.invalid",
	message: string,
): AskOutcome => ({ outcome: "refused", status, code, message });

const invalid = (error: ContentInvalid) =>
	Effect.succeed(refused(422, "content.invalid", error.reason));

/** The ask an outcome is about: its id, its kind, and the client that opened it, when it said. */
const aboutOf = (ask: Ask): AskNamed =>
	ask.client === undefined
		? { askId: ask.id, kind: ask.kind }
		: { askId: ask.id, kind: ask.kind, client: ask.client };

const notYet = (tool: Tool, about: AskNamed): AskOutcome => ({
	outcome: "waiting",
	...about,
	message: noReplyYet(tool),
});

/** A reply as the agent receives it: the contract's reply, and what it means in words. */
const replied = (delivery: Delivery, briefing?: BriefingAsk): Replied => {
	const reply: ToolReply = { askId: delivery.askId, reply: delivery.reply };
	return {
		askId: reply.askId,
		reply: reply.reply,
		message: describe(reply, briefing === undefined ? undefined : { briefing, seq: delivery.seq }),
	};
};

/** The briefing a reply was given on, read only when the reply is one, to name its points. */
const briefingFor = (
	space: PersonClient,
	reply: ToolReply | null,
): Effect.Effect<BriefingAsk | undefined, AskNotFound> =>
	reply?.reply.outcome === "responded"
		? Effect.map(space.get(reply.askId), (ask: Ask) => (ask.kind === "briefing" ? ask : undefined))
		: Effect.succeed(undefined);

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

/** What a callback said as it rejected, for a log line: its message, at most 300 characters. */
const saidBy = (cause: unknown): string =>
	(cause instanceof Error ? cause.message : String(cause)).slice(0, 300);

/**
 * Notes that the caller of a wait left, once, as INFO: a departure, not a fault. It names the ask,
 * the lap, whether a reply was about to be handed over, and what the caller's callback said, which
 * on Loopback's edge is what told it the client had gone. Nothing of the person or their words.
 */
const noteLeft = (askId: string, left: CallerLeft) =>
	Effect.logInfo(
		`The caller left ask ${askId} at lap ${left.lap}, ${
			left.handingOver ? "as its reply was about to be handed over" : "while it waited"
		}: ${saidBy(left.cause)}`,
	);

/** What a caller that cancelled its call on another request said, for the core's note. */
const CANCELLED = "The caller cancelled the call on another request.";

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
 */
const replyTo = (
	caller: Caller,
	space: PersonClient,
	about: AskNamed,
	turn: number,
	tool: Tool,
	wait: Wait,
	until: number,
): Effect.Effect<AskOutcome, never, Spaces> =>
	Effect.gen(function* () {
		const { askId } = about;
		const spaces = yield* Spaces;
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
						if (left <= 0) return notYet(tool, about);
						yield* stillThere(false);
						const said = yield* Effect.timeoutOption(waiter.next, Math.min(wait.keepAliveMs, left));
						if (Option.isNone(said)) {
							// A lap with the socket alive: the drops before it are behind us.
							drops = 0;
							yield* waiter.ping;
							continue;
						}
						if (said.value === "closed") return null;
						if (said.value === "left") {
							return yield* new CallerLeft({ cause: CANCELLED, lap: step, handingOver: false });
						}
						const delivery = yield* space.takeReply(askId, turn);
						if (delivery !== null) {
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
							const outcome: AskOutcome = {
								outcome: "replied",
								...about,
								...replied(delivery, yield* briefingFor(space, delivery)),
							};
							return outcome;
						}
					}
				}),
			).pipe(Effect.catchTag("SpaceUnavailable", () => Effect.succeed(null)));
			if (taken !== null) return taken;
			drops += 1;
			if (drops > RECONNECTS) {
				return yield* Effect.die(new Error(`The wait on ask ${askId} kept dropping.`));
			}
			yield* Effect.sleep(Math.min(100 * 2 ** (drops - 1), 5_000) * (0.5 + Math.random()));
		}
	}).pipe(
		Effect.catchTag("CallerLeft", (left) =>
			noteLeft(about.askId, left).pipe(Effect.as(notYet(tool, about))),
		),
		Effect.catchTag("AskNotFound", Effect.die),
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
	space: PersonClient,
	ask: Ask,
	turn: number,
	at: string,
	wait: Wait | undefined,
): Effect.Effect<AskOutcome, never, Spaces> =>
	wait === undefined
		? Effect.succeed(started(ask, turn, at))
		: replyTo(caller, space, aboutOf(ask), turn, tool, wait, deadlineOf(wait));

/**
 * Names the ask a call opened or rejoined to its caller, through the wait's `opened`, when it gave
 * one. The ask is open whatever the caller makes of it, so a callback that throws or rejects is
 * logged, and the call carries on. So is one still running after a lap, or once the budget that
 * runs out at `until` has: the caller hears the first lap in time, and a callback that hangs can't
 * hold the call, or every retry of it, from the reply. Its own work runs on where it runs.
 */
const tellOpened = (wait: Wait, named: AskNamed, until: number): Effect.Effect<void> => {
	const opened = wait.opened;
	if (opened === undefined) return Effect.void;
	return Effect.suspend(() => {
		// Called now, however short the bound: only the core's waiting on it is cut short.
		const telling = (async () => opened(named))();
		// What it comes to after the core stopped waiting is no one's to hear.
		telling.catch(() => {});
		const bound = Math.max(0, Math.min(wait.keepAliveMs, until - Date.now()));
		return Effect.timeoutOption(
			Effect.tryPromise(() => telling),
			bound,
		).pipe(
			Effect.flatMap((told) =>
				Option.isSome(told)
					? Effect.void
					: Effect.logWarning(
							`The caller's opened callback on ask ${named.askId} took longer than ${bound} ms; the call waits without it.`,
						),
			),
			Effect.ignore({
				log: "Warn",
				message: `The caller's opened callback failed on ask ${named.askId}; the call carries on.`,
			}),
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
	open: (space: PersonClient) => Effect.Effect<Ask, ContentInvalid | NotOpened>,
	wait: Wait | undefined,
) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const ask = yield* open(space);
		const [turn, at] = latestTurn(ask);
		if (wait === undefined) return started(ask, turn, at);
		const until = deadlineOf(wait);
		yield* tellOpened(wait, aboutOf(ask), until);
		return yield* replyTo(caller, space, aboutOf(ask), turn, tool, wait, until);
	}).pipe(
		Effect.catchTags({
			ContentInvalid: invalid,
			NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		}),
	);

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

export const sendBriefing = (
	caller: Caller,
	input: BriefingInput,
	client: string | undefined,
	wait: Wait | undefined,
	mode?: OpenMode,
) =>
	opening(
		"send_briefing",
		caller,
		(space) =>
			space.open({
				kind: "briefing",
				input,
				...raisedBy(caller, client),
				...(mode === undefined ? {} : { mode }),
			}),
		wait,
	);

export const answerFollowUp = (caller: Caller, input: FollowUpInput, wait: Wait | undefined) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		// A retried answer rejoins the move it repeats, which a reply since may have followed.
		const ask = yield* space.answerFollowUp(input);
		const [turn, at] = latestTurn(ask);
		return yield* settle("answer_follow_up", caller, space, ask, turn, at, wait);
	}).pipe(
		Effect.catchTags({
			AskNotFound: () => Effect.succeed(refused(404, "not_found", `No ask "${input.askId}".`)),
			AskClosed: () =>
				Effect.succeed(
					refused(409, "ask.closed", "That ask is closed; the person has already decided."),
				),
			NotYourTurn: () =>
				Effect.succeed(
					refused(
						409,
						"ask.human_turn",
						"The person has not asked anything back on that ask, so there is nothing to answer.",
					),
				),
			ContentInvalid: invalid,
		}),
	);

export const answerBriefing = (
	caller: Caller,
	input: BriefingAnswerInput,
	wait: Wait | undefined,
) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		// A retried move rejoins the turn it first took, which may no longer be the last.
		const { ask, turn } = yield* space.answerBriefing(input);
		const answer = ask.thread[turn - 1];
		return yield* settle(
			"answer_briefing",
			caller,
			space,
			ask,
			turn,
			answer?.at ?? ask.updatedAt,
			wait,
		);
	}).pipe(
		Effect.catchTags({
			AskNotFound: () => Effect.succeed(refused(404, "not_found", `No briefing "${input.askId}".`)),
			AskClosed: () =>
				Effect.succeed(
					refused(
						409,
						"ask.closed",
						"The person closed that briefing. Act on what they said, or ask a new question if something is still unclear.",
					),
				),
			NotYourTurn: () =>
				Effect.succeed(
					refused(
						409,
						"ask.human_turn",
						"The person has not replied on that briefing since your last answers, so there is nothing to answer yet.",
					),
				),
			ContentInvalid: invalid,
		}),
	);

/** A task as its agent polls it. */
const taskView = (
	taskId: string,
	state: TaskState,
	pollMs: PollIntervals,
	briefing: BriefingAsk | undefined,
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
			return state.reply === null
				? Effect.die(new Error(`Task ${taskId} completed with no reply.`))
				: Effect.succeed({ ...times, status: "completed", ...replied(state.reply, briefing) });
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
	) => Effect.Effect<TaskState, AskNotFound>,
): Effect.Effect<TaskView | null, never, Spaces> =>
	Option.match(taskOf(taskId), {
		onNone: () => Effect.succeed(null),
		onSome: ({ askId, turn }) =>
			Effect.gen(function* () {
				const space = yield* spaceOf(caller);
				const state = yield* program(space, askId, turn);
				return yield* taskView(taskId, state, pollMs, yield* briefingFor(space, state.reply));
			}).pipe(Effect.catchTag("AskNotFound", () => Effect.succeed(null))),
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
	});

export const createUpload = (caller: Caller, contentType: ImageType) =>
	Effect.gen(function* () {
		const space = yield* spaceOf(caller);
		const issued: IssuedUpload = { outcome: "issued", ...(yield* space.createUpload(contentType)) };
		return issued;
	});
