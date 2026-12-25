import { bytesOf, MAX_ASK_BYTES, terminalProblem } from "@loopbacktools/contract";
import type { ElicitationEnd } from "./domain/hooks.ts";
import type {
	ActionInput,
	Ask,
	CloseAskInput,
	PermissionDeniedInput,
	PermissionInput,
	PlanReviewInput,
	SessionProjectInput,
	TerminalAnsweredInput,
	UploadType,
	QuestionInput,
	ReviewInput,
	UpdateAskInput,
	UpdateInput,
} from "@loopbacktools/contract";
import { Clock, Data, Effect, Exit, Option, Scope } from "effect";
import { EVENTS } from "../log/events.ts";
import { askForAgents, sha256, taskCall } from "./domain/ask.ts";
import { ASK_UNAVAILABLE, ERASING_MESSAGE } from "./domain/errors.ts";
import type {
	AskClosed,
	AskNotFound,
	ContentInvalid,
	NotOpened,
	SpaceErasing,
	SpacePaused,
} from "./domain/errors.ts";
import {
	answerSent,
	handOff,
	permissionAnswer,
	terminalAnswer,
	planAnswer,
	STILL_WAITING,
	tryOf,
} from "./hooks.ts";
import { POLL_INTERVALS, pollEvery } from "./domain/polling.ts";
import { DEPARTURES } from "../rpc/types.ts";
import type {
	AgentPaused,
	AgentUnauthorized,
	AskNamed,
	AskOutcome,
	AskRead,
	AskSearch,
	Caller,
	Departed,
	Found,
	IssuedUpload,
	OpenMode,
	Pause,
	PollIntervals,
	Replied,
	SessionProjectOutcome,
	TaskView,
	TerminalOutcome,
	Wait,
} from "../rpc/types.ts";
import type { Delivery, TaskState } from "./space/operations.ts";
import type { PersonClient } from "./space/rpc.ts";
import { SpaceUnreachable } from "./space/services.ts";
import {
	describeChange,
	describeClose,
	describeReply,
	describeSent,
	HELD_BACK_NEXT,
	heldBackAsk,
	noReplyYet,
	renderAsk,
	renderSearch,
	WAITING_FOR_THE_PERSON,
} from "./replies.ts";
import type { Tool } from "./replies.ts";
import { Spaces, SpaceUnavailable } from "./spaces.ts";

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

/** What an agent's call is answered while its person's asks are paused: it did nothing. */
const heldBy = (pause: Pause): AgentPaused => ({ outcome: "paused", pause });

/** An agent acts in its own person's store alone, which says why. */
const paused = ({ pause }: SpacePaused) =>
	pause === null
		? Effect.die(new Error("A store told its own person's agent nothing of why it is paused."))
		: Effect.succeed(heldBy(pause));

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

/**
 * What a hook's tool is told, either way: the hook's decision, as the harness reads it, as `answer`
 * words it for the call; and, while there is none, to a call that names its prompt, to try again.
 */
const hookTells = (
	answer: (ask: Ask, delivery: Delivery | null) => string,
	promptId: string | undefined,
): Telling => ({
	reply: answer,
	none: promptId === undefined ? (ask) => answer(ask, null) : () => STILL_WAITING,
});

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
/** Whether a key is one of the departures' own. */
const isDeparted = (key: string): key is Departed => Object.hasOwn(DEPARTURES, key);

const departureOf = (cause: unknown): Departed | "cancelled" | "refused" => {
	if (cause === CANCELLED) {
		return "cancelled";
	}

	const said = cause instanceof Error ? cause.message : undefined;

	const named = Object.keys(DEPARTURES).find(
		(key): key is Departed => isDeparted(key) && DEPARTURES[key] === said,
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

/**
 * How long a wait goes on opening its socket again, in ms, while it keeps dropping or can't be opened:
 * its pauses in a row, added up. An agent whose wait ends may never hear the reply, so it outlasts a
 * store that is away for a minute and a half, and not one that is broken.
 */
const AWAY_MS = 120_000;

/**
 * The longest pause between two of those tries, in ms, before its jitter makes it up to half as long
 * again. The caller is told before each that the call is alive, and a client gives up after 60 s of
 * silence.
 */
const PAUSE_AT_MOST_MS = 5000;

/** Notes that a wait's store didn't come back while the wait went on, which its call is then told. */
const noteAway = (askId: string, cause: unknown) =>
	Effect.logWarning("A wait's store didn't come back", new SpaceUnreachable({ cause })).pipe(
		Effect.annotateLogs({ event: EVENTS.storeUnreachable, "loopback.ask.id": askId }),
	);

/** When a wait given now answers that there is no reply yet: its budget from this moment. */
const deadlineOf = (wait: Wait) => Date.now() + wait.budgetMs;

/**
 * Waits until the person replies to the ask, and takes the reply. The wait is a socket to the space,
 * which can sleep meanwhile: it wakes the socket when a reply lands. Every lap the wait pings the
 * socket and tells the caller it is alive. A socket dropped under the wait, by a restart or by the
 * space moving onto new code, is opened again, after a backoff that grows while it keeps dropping, and
 * so is one whose space went away as the reply was taken. Before each try the caller is told that the
 * call is alive, so one that has gone, or a budget that has run out, ends it there too. A space that
 * hasn't come back after two minutes (`AWAY_MS`) ends the wait as its budget does, noted in one warning:
 * the ask is kept, and the agent's next call rejoins it.
 * When a reply lands, the caller is asked once more whether it is still there before the reply is
 * marked delivered, and a caller that has gone, at that or at any lap, stops the wait and leaves the
 * reply for the retry, noted in one INFO line. A call still waiting once its budget, from when the
 * wait began, has run out answers that there is no reply yet, and the agent's next call rejoins the
 * ask. The ask was just opened or answered, so one that has vanished is a broken invariant, not an
 * error to report. One a later release wrote on while the call waited, as this server was taken back
 * from it, is kept, and the call is told that it can't be shown now (`noAsk`).
 *
 * A wait whose edge named its call (`Wait.call`) also stops as soon as its caller cancels the call
 * on another request (`cancelCall`), and the space hands the reply over only to a call that hasn't
 * been cancelled. A cancel that lands soon after the reply was handed over takes it back, in the space
 * (`TAKE_BACK_WINDOW_MS`).
 *
 * What the call is told of the reply, or of none, is `tell`'s: words for an agent's tool, and the
 * hook's decision for a hook's.
 *
 * A wait that only watches (`takes: false`), as `read_ask`'s on a permission prompt a hook put to the
 * person, takes nothing: a reply or a close landing ends it, as the budget running out or the caller
 * leaving does, and it answers `notYet` whichever ended it. The reply stays for the call that takes it.
 *
 * Everything it asks the store, the wait and the calls after a reply frame alike, carries on with an
 * ask the store holds, so none may make the store learn whose it is (`learns: false`): a store that
 * no longer knows, erased with its person or its workspace meanwhile, refuses it, registering no one,
 * and the call is answered 401.
 */
const replyTo = Effect.fnUntraced(
	function* (
		caller: Caller,
		ask: Ask,
		turn: number,
		tell: Telling,
		wait: Wait,
		takes = true,
		promptId?: string,
	) {
		const until = deadlineOf(wait);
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
		// Since the socket was last alive for a lap: how often it dropped, how long the wait has paused
		// for that, and what it dropped of last.
		let drops = 0;
		let away = 0;
		let dropped: unknown;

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
					const waiter = yield* Effect.catchTag(
						spaces.wait(caller.space, caller.actor.id, askId, turn, call, until - Date.now()),
						"AskNotFound",
						// An upgrade's refusal is its status alone: the store's own read says whether it keeps
						// the ask and can't show it now.
						(missing) => Effect.andThen(space.get(askId), Effect.fail(missing)),
					);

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
							away = 0;
							yield* waiter.ping;
							continue;
						}

						if (said.value === "closed") {
							return yield* new SpaceUnavailable({ cause: "The wait's socket closed." });
						}

						if (said.value === "left") {
							return yield* new CallerLeft({ cause: CANCELLED, lap: step, handingOver: false });
						}

						// A reply or a close landed: a wait that only watches is over, and takes nothing.
						if (!takes) {
							return notYet(tell, ask);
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
							const handed = yield* space.markDelivered(askId, delivery.seq, call, promptId);

							// Another call's decision: this one is told there is none yet, and its next asks afresh.
							if (handed === "spent") {
								return notYet(tell, ask);
							}

							if (!handed) {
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
			).pipe(
				// A space that went away as the reply was taken: its calls are safe to run twice, and the
				// socket, opened again, says at once that a reply is there.
				Effect.catchDefect((defect) =>
					// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
					defect instanceof SpaceUnreachable
						? new SpaceUnavailable({ cause: defect.cause })
						: Effect.die(defect),
				),
				Effect.catchTag("SpaceUnavailable", ({ cause }) => {
					dropped = cause;

					return Effect.succeed(null);
				}),
			);

			if (taken !== null) {
				return taken;
			}

			if (away >= AWAY_MS) {
				yield* noteAway(askId, dropped);

				return notYet(tell, ask);
			}

			const pause = Math.min(100 * 2 ** drops, PAUSE_AT_MOST_MS) * (0.5 + Math.random());
			drops += 1;
			away += pause;
			yield* Effect.sleep(Math.max(0, Math.min(pause, until - Date.now())));

			if (until - Date.now() <= 0) {
				return notYet(tell, ask);
			}

			yield* stillThere(false);
		}
	},
	(effect, _caller, ask, _turn, tell) =>
		Effect.catchTag(effect, "CallerLeft", (left) =>
			noteLeft(ask.id, left).pipe(Effect.as(notYet(tell, ask))),
		),
	// One a later release wrote on while the call waited, as this one was taken back.
	Effect.catchTag("AskNotFound", (missing) =>
		missing.heldBack === undefined ? Effect.die(missing) : noAsk(missing),
	),
	// The store erased while the call waited, and unable to learn whose it is again.
	Effect.catchTag("SpaceErasing", unauthorized),
	// Paused while the call waited: a reply that came is kept for the same call made again.
	Effect.catchTag("SpacePaused", paused),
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
		: replyTo(caller, ask, turn, toolTells(tool), wait);

/**
 * The store an agent's call reaches: its person's own, as its credential names them. An agent's
 * actor is its person, and everything it opens or moves on lives there.
 */
const spaceOf = Effect.fnUntraced(function* (caller: Caller) {
	const spaces = yield* Spaces;

	return spaces.person(caller.space, caller.actor.id, { id: caller.actor.id, groups: [] });
});

/** Who opened or moved an ask, with what client, and how, as the space records it. */
const raisedBy = (caller: Caller, client: string | undefined, mode: OpenMode | undefined) => {
	const by = client === undefined ? { actor: caller.actor } : { actor: caller.actor, client };

	return mode === undefined ? by : { ...by, mode };
};

/**
 * Opens an ask, or rejoins the one a retried call opened, then settles it: waited on, when its
 * caller gave a wait, and otherwise started as a task. A call that may only continue, and would
 * have opened a new ask, answers that it opened nothing.
 */
const opening = Effect.fnUntraced(
	function* (
		tool: Tool,
		caller: Caller,
		open: (
			space: PersonClient,
		) => Effect.Effect<Ask, ContentInvalid | NotOpened | SpaceErasing | SpacePaused>,
		wait: Wait | undefined,
	) {
		const space = yield* spaceOf(caller);
		const ask = yield* open(space);
		const [turn, at] = latestTurn(ask);

		return yield* settle(tool, caller, ask, turn, at, wait);
	},
	Effect.catchTags({
		ContentInvalid: invalid,
		NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * A hook's call: opens its ask, rejoins it, or sends its next round, as the space decides, and waits
 * for the person, always, as a blocking call: it never starts a task. It is answered the hook's
 * decision, as `answer` words it for this call (`planAnswer`, `permissionAnswer`), as `message`,
 * however the wait ends. A call that may only continue, and would have opened a new ask, answers
 * that it opened nothing, which its edge answers as no decision.
 */
const hooked = Effect.fnUntraced(
	function* (
		answer: (ask: Ask, delivery: Delivery | null) => string,
		caller: Caller,
		open: (
			space: PersonClient,
		) => Effect.Effect<Ask, ContentInvalid | NotOpened | SpaceErasing | SpacePaused>,
		wait: Wait,
		promptId?: string,
	) {
		const space = yield* spaceOf(caller);
		const ask = yield* open(space);
		const [turn] = latestTurn(ask);
		const tells = hookTells(answer, promptId);

		return yield* replyTo(caller, ask, turn, tells, tryOf(wait, promptId), true, promptId);
	},
	Effect.catchTags({
		ContentInvalid: invalid,
		NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * Plan mode's hook: the plan the harness would leave plan mode with, put to the person as a review,
 * round after round. It is answered the hook's decision (`planAnswer`), an approval naming the plan
 * file this call names.
 */
export const reviewPlan = Effect.fn("Agent.reviewPlan")(
	(
		caller: Caller,
		input: PlanReviewInput,
		client: string | undefined,
		wait: Wait,
		mode?: OpenMode,
	) =>
		hooked(
			(ask, delivery) => planAnswer(ask, delivery, input),
			caller,
			(space) =>
				space
					.plan({
						input,
						...raisedBy(caller, client, mode),
					})
					// The review it moves on was found a moment before: one erased since is a broken race.
					// One the person decided since is a new review's plan, which the space opens.
					.pipe(Effect.catchTag("AskNotFound", Effect.die)),
			wait,
			input.promptId,
		),
);

/**
 * The hook on PreToolUse's call, answered at once: the harness gives the hook a few seconds, so the
 * call never waits for the person. It opens the prompt, or rejoins it, and takes the person's decision
 * when there is one (`Space.decision`): their Allow once, answered allow; their Deny, with their
 * words, the same to every identical call after it; and no decision, answered `ask`. Before they
 * decide, it hands the wait to the agent (`handOff`): deny, naming the prompt to wait on with
 * `read_ask`, then to make the same call again. A call that finds the Allow taken by an identical
 * call a moment before is a new call, and is put to the person afresh. One that may only continue,
 * and would have opened a new prompt, answers that it opened nothing.
 */
const atOnce = Effect.fnUntraced(
	function* (
		caller: Caller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	) {
		const space = yield* spaceOf(caller);
		const call = wait.call === undefined ? undefined : yield* callKeyOf(caller, wait.call);

		for (let tries = 0; ; tries += 1) {
			const ask = yield* space.permission({ input, ...raisedBy(caller, client, mode) });
			const [turn] = latestTurn(ask);
			const taken = yield* space.decision(ask.id, turn, call);

			if (taken === "spent" && tries === 0) {
				continue;
			}

			if (taken === null || taken === "spent") {
				const handing: AskOutcome = { outcome: "waiting", ...aboutOf(ask), message: handOff(ask) };

				return handing;
			}

			const told = yield* replied(space, taken, (asked, delivery) =>
				permissionAnswer(asked, delivery, "PreToolUse", wait.harness),
			);

			const outcome: AskOutcome = { outcome: "replied", ...aboutOf(ask), ...told };

			return outcome;
		}
	},
	Effect.catchTags({
		ContentInvalid: invalid,
		NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		// The prompt was found a moment before: one erased since is a broken race.
		AskNotFound: Effect.die,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * The hook on PermissionRequest's call, which waits for the person, as the harness's own prompt does
 * beside it. A prompt it rejoins already decided, as one handed back after PreToolUse's Allow, or one
 * a call dropped before it took the decision, is answered from that decision, taken in one
 * transaction (`Space.decision`), as PreToolUse's call takes it: of two identical calls made at the
 * same moment, only one is handed one Allow, and the other finds it `"spent"`, a new call, which is
 * put to the person afresh and waits for them.
 */
const onRequest = Effect.fnUntraced(
	function* (
		caller: Caller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	) {
		const space = yield* spaceOf(caller);
		const { elicit } = wait;

		const tell = (ask: Ask, delivery: Delivery | null) =>
			permissionAnswer(ask, delivery, input.event, wait.harness);

		const open = () => space.permission({ input, ...raisedBy(caller, client, mode) });
		let ask = yield* open();
		let [turn] = latestTurn(ask);

		if (ask.status === "closed") {
			const call = wait.call === undefined ? undefined : yield* callKeyOf(caller, wait.call);
			const taken = yield* space.decision(ask.id, turn, call, input.promptId);

			if (taken !== null && taken !== "spent") {
				const told = yield* replied(space, taken, tell);
				const outcome: AskOutcome = { outcome: "replied", ...aboutOf(ask), ...told };

				return outcome;
			}

			if (taken === "spent") {
				ask = yield* open();
				[turn] = latestTurn(ask);
			}
		}

		const tells = hookTells(tell, input.promptId);

		const held = tryOf(wait, input.promptId);

		// The box the edge puts in the client's own terminal beside this call: written down before the
		// call waits, so its answer, which may reach another of the store's calls first, finds it.
		if (elicit !== undefined) {
			yield* space.elicit(elicit, ask.id, caller.actor.id);
		}

		const outcome = yield* replyTo(caller, ask, turn, tells, held, true, input.promptId);

		// The ask closed with no reply: if the terminal answered this call's box, that is its decision.
		if (elicit !== undefined && outcome.outcome === "replied" && outcome.reply === null) {
			const decided = yield* space.elicited(elicit);

			if (decided === "allow" || decided === "deny" || decided === "cancel") {
				return { ...outcome, message: terminalAnswer(decided, input.event) };
			}
		}

		return outcome;
	},
	Effect.catchTags({
		ContentInvalid: invalid,
		NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		// The prompt was found a moment before: one erased since is a broken race.
		AskNotFound: Effect.die,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * The permission hook: a tool call the harness asks permission for, put to the person as a question
 * offering Allow and Deny. It is answered the hook's decision (`permissionAnswer`), in the shape of
 * the event the hook runs on, PermissionRequest's when it names none. On PermissionRequest the call
 * waits for the person, as the harness's own prompt does beside it (`onRequest`); on PreToolUse it
 * answers at once (`atOnce`).
 */
export const askPermission = Effect.fn("Agent.askPermission")(
	(
		caller: Caller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode?: OpenMode,
	) =>
		input.event === "PreToolUse"
			? atOnce(caller, input, client, wait, mode)
			: onRequest(caller, input, client, wait, mode),
);

/**
 * The auto-mode hook: a tool call auto mode blocked, told to the person as an update,
 * or the unread one the same block sent rejoined. Nothing waits on it, so it is answered at once,
 * saying it was sent, never with a task, and never with anything that asks the agent to try again.
 * A pause doesn't stop it: the person hears of every block, their asks paused or not. A call that
 * may only continue, and would have sent a new update, answers that it opened nothing.
 */
export const permissionDenied = Effect.fn("Agent.permissionDenied")(
	function* (
		caller: Caller,
		input: PermissionDeniedInput,
		client: string | undefined,
		mode?: OpenMode,
	) {
		const space = yield* spaceOf(caller);
		const ask = yield* space.denied({ input, ...raisedBy(caller, client, mode) });
		const sent: AskOutcome = { outcome: "done", ...aboutOf(ask), message: describeSent(ask) };

		return sent;
	},
	Effect.catchTags({
		ContentInvalid: invalid,
		NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		SpaceErasing: unauthorized,
	}),
);

/** Closing nothing: what `terminalAnswered` answers for what can't match any ask. */
const NONE_CLOSED: TerminalOutcome = { outcome: "closed", closed: 0 };

/**
 * The plugin's hooks, when the harness's own prompt answered first: closes the hook's asks it
 * answered, in the caller's own store, at once. An input that doesn't fit its event is refused, and
 * two that can match no ask close nothing, each reaching no store: a subagent's turn naming no agent,
 * and a plan larger than any review can show, which never opened one.
 */
export const terminalAnswered = Effect.fn("Agent.terminalAnswered")(
	function* (caller: Caller, input: TerminalAnsweredInput) {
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

		const pause = yield* space.pausedNow();

		return pause === null ? closed : { ...closed, pause };
	},
	Effect.catchTag("SpaceErasing", unauthorized),
);

/**
 * The terminal's answer to the box beside a held permission call (`Wait.elicit`), from the caller's
 * own client: it decides that call alone, for the caller's own person (`Space.elicitationAnswered`).
 */
export const elicitationAnswered = Effect.fn("Agent.elicitationAnswered")(
	function* (caller: Caller, id: string, decision: ElicitationEnd) {
		const space = yield* spaceOf(caller);

		return yield* space.elicitationAnswered(id, caller.actor.id, decision);
	},
	Effect.catchTag("SpaceErasing", () => Effect.succeed(false)),
);

/** A session's project kept: what `sessionProject` answers. */
const NAMED: SessionProjectOutcome = { outcome: "named" };

/**
 * The plugin's mod, naming the project of a session's hook asks from where the session started:
 * kept in the caller's own store, at once, for the caller's actor, so every hook's ask of the session
 * opened after it is in that project. It opens nothing, so neither a refusal of new asks nor a pause
 * stops it.
 */
export const sessionProject = Effect.fn("Agent.sessionProject")(
	function* (caller: Caller, input: SessionProjectInput) {
		const space = yield* spaceOf(caller);
		yield* space.sessionProject({ input, actor: caller.actor });

		return NAMED;
	},
	Effect.catchTag("SpaceErasing", unauthorized),
);

export const askQuestion = Effect.fn("Agent.askQuestion")(
	(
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
					...raisedBy(caller, client, mode),
				}),
			wait,
		),
);

export const requestReview = Effect.fn("Agent.requestReview")(
	(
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
					...raisedBy(caller, client, mode),
				}),
			wait,
		),
);

export const requestAction = Effect.fn("Agent.requestAction")(
	(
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
					...raisedBy(caller, client, mode),
				}),
			wait,
		),
);

/**
 * Tells the person something that needs no answer: opens an update, or rejoins the one a retried call
 * sent while it's unread. Nothing comes back unless they ask something about it, so a caller that
 * gave a wait, a client without Tasks, is answered at once, saying it was sent: it waits for
 * nothing. A caller that gave none, a client with Tasks, is answered with a task that follows the
 * update from the agent's latest move on it, as an opening's is, and completes with the person's
 * first reply: read, a question back, a dismissal, or the agent's own close. Such a caller also
 * rejoins an update read since while its reading has reached no call, as when the first answer was
 * lost. A call that may only continue, and would have sent a new update, answers that it opened
 * nothing.
 */
export const sendUpdate = Effect.fn("Agent.sendUpdate")(
	function* (
		caller: Caller,
		input: UpdateInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode?: OpenMode,
	) {
		const space = yield* spaceOf(caller);

		const ask = yield* space.open({
			kind: "update",
			input,
			...raisedBy(caller, client, mode),
			// Only a task takes the reading, so only a task rejoins an update read since.
			asTask: wait === undefined,
		});

		if (wait === undefined) {
			const [turn, at] = latestTurn(ask);

			return started(ask, turn, at);
		}

		const sent: AskOutcome = { outcome: "done", ...aboutOf(ask), message: describeSent(ask) };

		return sent;
	},
	Effect.catchTags({
		ContentInvalid: invalid,
		NotOpened: () => Effect.succeed<AskOutcome>({ outcome: "not_opened" }),
		SpaceErasing: unauthorized,
		SpacePaused: paused,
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

/**
 * An ask that isn't there, as an agent's call on it is refused; or one that is kept and can't be shown
 * it now (`AskNotFound.heldBack`), which it is told, never that there is none, with its next move.
 */
const noAsk = (missing: AskNotFound): Effect.Effect<Missing> =>
	Effect.succeed(
		missing.heldBack === undefined
			? {
					outcome: "refused",
					status: 404,
					code: "not_found",
					message: `No ask "${missing.askId}".`,
				}
			: {
					outcome: "refused",
					status: 404,
					code: ASK_UNAVAILABLE,
					message: heldBackAsk(missing.askId),
					next: HELD_BACK_NEXT,
				},
	);

/** A call refused for an ask it named that isn't there, or can't be shown now (`noAsk`). */
export interface Missing {
	readonly outcome: "refused";
	readonly status: 404;
	readonly code: "not_found" | "ask.unavailable";
	readonly message: string;
	readonly next?: string;
}

/**
 * The agent's next move on an ask it opened. One on its own move hands the move back, and is
 * settled as an opening is: waited on, or started as a task. One on the person's move is done at
 * once, saying what changed, since their reply still reaches the task or call waiting on the ask,
 * or a blocking call whose wait ran out once it is made again.
 *
 * On a hook's ask, a move that hands it back is done at once too: the person's decision is the
 * hook's, and reaches the harness only through the hook's call, which the agent makes again.
 */
export const updateAsk = Effect.fn("Agent.updateAsk")(
	function* (caller: Caller, input: UpdateAskInput, wait: Wait | undefined) {
		const space = yield* spaceOf(caller);
		// A retried move rejoins the move it repeats, which a reply since may have followed.
		const { ask: moved, turn, handsBack, hook } = yield* space.update(input);
		const ask = askForAgents(moved, hook);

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
	},
	Effect.catchTags({
		AskNotFound: noAsk,
		AskClosed: closedForChange,
		ContentInvalid: invalid,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/** Closes an ask the agent opened, at once: whatever follows it hears the agent closed it. */
export const closeAsk = Effect.fn("Agent.closeAsk")(
	function* (caller: Caller, input: CloseAskInput) {
		const space = yield* spaceOf(caller);
		const closed = yield* space.close(input.askId, input.reason);
		const hook = closed.kind === "question" ? yield* space.hookOf(closed.id) : null;
		const ask = askForAgents(closed, hook);
		const done: AskOutcome = { outcome: "done", ...aboutOf(ask), message: describeClose(ask) };

		return done;
	},
	Effect.catchTags({
		AskNotFound: noAsk,
		AskClosed: closedAsk,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/** How many asks an agent's search finds when it doesn't say. */
const SEARCH_LIMIT = 10;

/** The time now, as the renderings date asks against it. */
const today = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/**
 * Finds asks in the caller's space, as its person reads them, with no one's marks, and says what
 * each is in one line: what the person already decided, and what is still open.
 */
export const searchAsks = Effect.fn("Agent.searchAsks")(
	function* (caller: Caller, input: AskSearch & { readonly limit?: number }) {
		const space = yield* spaceOf(caller);
		const pause = yield* space.pausedNow();

		// A search reads what the person replied, so it waits with every other call.
		if (pause !== null) {
			return heldBy(pause);
		}

		const { query, project, open, limit } = input;

		// As an agent reads each ask, a hook's tool call left out, matched and counted as shown.
		const { items, stopped, heldBack } = yield* space.search({
			query,
			project,
			open,
			limit: limit ?? SEARCH_LIMIT,
			forAgents: true,
		});

		const found: Found = {
			outcome: "found",
			asks: items,
			message: renderSearch(items, yield* today, stopped === true, heldBack === true),
		};

		return found;
	},
	Effect.catchTag("SpaceErasing", unauthorized),
);

/** What a wait that only watches is told, which no one reads: `read_ask` reads the ask after it. */
const WATCHING: Telling = { reply: () => "", none: () => "" };

/**
 * Whether people may be editing an ask's diagrams in its thread's room before they reply: a review
 * that shows a diagram, while it is the person's move. On the agent's move, what they sent is in
 * the reply.
 */
const editable = (ask: Ask): boolean =>
	(ask.kind === "review" || ask.kind === "update") &&
	ask.status === "awaiting_human" &&
	(ask.prompt.content ?? []).some((block) => block.type === "diagram");

/**
 * One ask in the caller's space, in full: what it shows, its thread, its notes, whose move, and, for
 * a review on the person's move that shows a diagram (`editable`), what people are editing in its
 * room before they reply (`Space.workingOf`), told against the source its store compared each with,
 * which an HTTP read carries as `working` too, without that source. A read of a permission prompt a
 * hook put to the person, still theirs to decide, waits for their decision, as the hand-off tells
 * the agent to (`handOff`), and takes nothing, so their decision stays for the hook's call made
 * again: given a wait, it waits as long as the wait allows, a reply or a close landing ending it,
 * and then reads the prompt; given none, it starts a task that follows the prompt to their reply,
 * as an opening does, which takes nothing either (`Space.followTask`). Every other read answers at
 * once. Once the person dismissed such a prompt, the read, and the task, tell the agent to make the
 * call again, which the harness's own prompt puts to them in the terminal.
 */
export const readAsk = Effect.fn("Agent.readAsk")(
	function* (caller: Caller, input: { readonly askId: string }, wait?: Wait) {
		const space = yield* spaceOf(caller);
		const pause = yield* space.pausedNow();

		// A read hands over what the person replied, so it waits with every other call.
		if (pause !== null) {
			return heldBy(pause);
		}

		const found = yield* space.get(input.askId);
		const hook = found.kind === "question" ? yield* space.hookOf(found.id) : null;
		const awaited = found.status === "awaiting_human" && hook === "permission";

		if (awaited) {
			const [turn, at] = latestTurn(found);

			if (wait === undefined) {
				const task: AskRead = {
					outcome: "started",
					taskId: taskIdOf(found.id, turn),
					...aboutOf(found),
					turn,
					at,
				};

				return task;
			}

			const watched = yield* replyTo(caller, found, turn, WATCHING, wait, false);

			// Paused while the read waited.
			if (watched.outcome === "paused") {
				return watched;
			}

			// The store erased while the read waited.
			if (watched.outcome === "refused") {
				return UNAUTHORIZED;
			}

			const since = yield* space.pausedNow();

			// Paused while the read waited.
			if (since !== null) {
				return heldBy(since);
			}
		}

		const ask = askForAgents(awaited ? yield* space.get(input.askId) : found, hook);
		const editing = editable(ask) ? yield* space.workingOf(ask.id, ask.version) : [];
		const message = renderAsk(ask, yield* today, hook, editing);
		const working = editing.map(({ block, rev, source }) => ({ block, rev, source }));

		const read: AskRead =
			working.length === 0
				? { outcome: "read", ask, message }
				: { outcome: "read", ask, working, message };

		return read;
	},
	Effect.catchTags({ AskNotFound: noAsk, SpaceErasing: unauthorized }),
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
			return Effect.succeed({
				...times,
				status: "working",
				message: state.paused ?? WAITING_FOR_THE_PERSON,
			});
		case "cancelled":
			return Effect.succeed({ ...times, status: "cancelled" });
		case "completed":
			return reply === null
				? Effect.die(new Error(`Task ${taskId} completed with no reply.`))
				: Effect.succeed({ ...times, status: "completed", ...reply });
	}
};

/**
 * The reply a task completed with, as its agent receives it (`replied`). A dismissal says which hook
 * opened the ask, if one did: a permission prompt's, which only `read_ask`'s task follows, sends the
 * agent to the terminal (`describeReply`).
 */
const taskReplied = Effect.fnUntraced(function* (space: PersonClient, delivery: Delivery) {
	const hook = yield* space.hookOf(delivery.askId);
	const dismissed = delivery.reply?.outcome === "dismissed" ? hook : null;

	// Told as any agent reads the ask: a task may follow another session's hook's ask.
	return yield* replied(space, delivery, (ask, { seq }) =>
		describeReply(askForAgents(ask, hook), seq, dismissed),
	);
});

/**
 * Runs a task request against the task's ask; an ask or turn the space does not hold is no task. One
 * that is kept and can't be shown now works on, saying so: its reply waits for a call that can take it.
 */
const task = Effect.fnUntraced(
	function* (
		caller: Caller,
		taskId: string,
		pollMs: PollIntervals,
		program: (
			space: PersonClient,
			askId: string,
			turn: number,
		) => Effect.Effect<TaskState, AskNotFound | SpaceErasing>,
	) {
		const found = taskOf(taskId);

		if (Option.isNone(found)) {
			return null;
		}

		const { askId, turn } = found.value;
		const space = yield* spaceOf(caller);
		const state = yield* program(space, askId, turn);
		const reply = state.reply === null ? null : yield* taskReplied(space, state.reply);

		return yield* taskView(taskId, state, pollMs, reply);
	},
	(effect, _caller, taskId, pollMs) =>
		Effect.catchTags(effect, {
			AskNotFound: ({ askId, heldBack }) =>
				heldBack === undefined
					? Effect.succeed(null)
					: taskView(
							taskId,
							{
								status: "working",
								paused: heldBackAsk(askId),
								createdAt: heldBack.createdAt,
								lastUpdatedAt: heldBack.updatedAt,
								reply: null,
							},
							pollMs,
							null,
						),
			// A task's methods answer no refusal but "no such task", which is what a task in a store that
			// can no longer be reached, its person's removal or the workspace's erasure under way, now is
			// to its caller.
			SpaceErasing: () => Effect.succeed(null),
		}),
);

export const followTask = Effect.fn("Agent.followTask")(
	(caller: Caller, taskId: string, pollMs: PollIntervals = POLL_INTERVALS) =>
		task(caller, taskId, pollMs, (space, askId, turn) => space.followTask(askId, turn, pollMs)),
);

/** How soon a held check that heard news asks to be made again, for a fresh check to take it. */
const NEWS_POLL_MS = 250;

/** How soon a held check that heard nothing asks to be made again, its socket still open. */
const AGAIN_POLL_MS = 1000;

/**
 * How long a quiet held check's socket stays open after it answers, for the next check's to open over
 * it: the next comes about a second on, and a Worker runs what it hands `waitUntil` for at most 30 s
 * after its answer.
 */
export const OVERLAP_MS = 25_000;

/**
 * The longest a check is held, whatever its wait allows: a client gives up on a request after 60 s
 * without its answer's first byte, so an edge that passed a longer budget is held to this.
 */
const HOLD_AT_MOST_MS = 50_000;

/**
 * One check of a task, held on a wait socket to the caller's store while the task works, for as long
 * as `wait` allows (see `CoreCalls.followTask`). It looks first, as an older edge's check does but
 * taking no lease, as its socket shows its agent waiting: one that completes, is cancelled, or works
 * on while the store is paused, answers at once. Then it waits on the socket, asking `wait.progress`
 * each lap whether its caller is still there. News ends it at once, answered `working` with a short
 * poll, so a fresh check takes the reply and no reply is marked received on a dead connection. A
 * caller that has gone ends it at once, its socket closed, so the store hears the agent left. One that
 * held to its end keeps its socket open past its answer, `OVERLAP_MS` or until the next frame, by
 * `keep`, which the Worker runs after it answers.
 */
export const heldTask = Effect.fn("Agent.heldTask")(function* (
	caller: Caller,
	taskId: string,
	pollMs: PollIntervals,
	wait: Wait,
	keep: (after: Promise<void>) => void,
) {
	const first = yield* task(caller, taskId, pollMs, (space, askId, turn) =>
		space.followTask(askId, turn, pollMs, true),
	);

	const found = taskOf(taskId);

	// A paused store's task works on, saying why, and isn't held.
	if (
		first === null ||
		first.status !== "working" ||
		first.message !== WAITING_FOR_THE_PERSON ||
		Option.isNone(found)
	) {
		return first;
	}

	const budget = Math.min(wait.budgetMs, HOLD_AT_MOST_MS);

	// A wait with no time to hold, as an acknowledgement's, looked and is answered.
	if (budget <= 0) {
		return first;
	}

	const { askId, turn } = found.value;
	const until = Date.now() + budget;
	const scope = yield* Scope.make();
	const close = Scope.close(scope, Exit.void);

	// Under the task's name, so its cancel reaches this socket.
	const opened = yield* (yield* Spaces)
		.wait(caller.space, caller.actor.id, askId, turn, taskCall(askId, turn), budget)
		.pipe(Effect.provideService(Scope.Scope, scope), Effect.option);

	// A wait that can't open is followed as an older edge's plain poll is, with its lease.
	if (Option.isNone(opened)) {
		yield* close;

		return yield* task(caller, taskId, pollMs, (space) => space.followTask(askId, turn, pollMs));
	}

	const waiter = opened.value;
	let step = 0;

	/** Whether the caller is still there: its edge's `progress` rejects once it has gone. */
	const stillThere = Effect.suspend(() => {
		const lap = step;
		step += 1;

		return Effect.map(Effect.exit(Effect.tryPromise(() => wait.progress(lap))), Exit.isSuccess);
	});

	for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
		const said = yield* Effect.timeoutOption(waiter.next, Math.min(wait.keepAliveMs, left));

		if (Option.isSome(said)) {
			yield* close;

			// News: a cancel is answered as the task now stands; anything else is a fresh check's to take.
			const cancelled = yield* Effect.flatMap(spaceOf(caller), (space) =>
				space.cancelledOf(askId, turn),
			).pipe(Effect.orElseSucceed(() => null));

			return cancelled === null
				? { ...first, pollIntervalMs: NEWS_POLL_MS }
				: yield* taskView(taskId, cancelled, pollMs, null);
		}

		if (!(yield* stillThere)) {
			yield* close;

			return first;
		}

		yield* waiter.ping;
	}

	keep(Effect.runPromise(Effect.andThen(Effect.timeoutOption(waiter.next, OVERLAP_MS), close)));

	return { ...first, pollIntervalMs: AGAIN_POLL_MS };
});

export const cancelTask = Effect.fn("Agent.cancelTask")(
	(caller: Caller, taskId: string, pollMs: PollIntervals = POLL_INTERVALS) =>
		task(caller, taskId, pollMs, (space, askId, turn) => space.cancelTask(askId, turn)),
);

/**
 * The caller cancelled its blocking call `call` on another request, naming it as its edge named the
 * call's wait. Its wait stops, and a reply already handed to it goes back for the retry.
 */
export const cancelCall = Effect.fn("Agent.cancelCall")(
	function* (caller: Caller, call: string) {
		const space = yield* spaceOf(caller);
		yield* space.cancelCall(yield* callKeyOf(caller, call));
	},
	// A cancel is a notification, answered by no one: in a store that can no longer be reached, no
	// call of theirs runs to stop, and there is nothing to do.
	Effect.catchTag("SpaceErasing", () => Effect.void),
);

export const createUpload = Effect.fn("Agent.createUpload")(
	function* (caller: Caller, contentType: UploadType) {
		const space = yield* spaceOf(caller);
		const issued: IssuedUpload = { outcome: "issued", ...(yield* space.createUpload(contentType)) };

		return issued;
	},
	Effect.catchTags({ SpaceErasing: unauthorized, SpacePaused: paused }),
);

/**
 * The pause the caller's asks are in, if any. A store that can no longer be reached is in none: the
 * call that needs it is refused as itself.
 */
export const pausedNow = Effect.fn("Agent.pausedNow")(
	function* (caller: Caller) {
		const space = yield* spaceOf(caller);

		return yield* space.pausedNow();
	},
	Effect.catchTag("SpaceErasing", () => Effect.succeed(null)),
);
