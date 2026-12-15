import { bytesOf, foldNotes, MAX_ASK_BYTES, UNSHARED } from "@loopbacktools/contract";
import type {
	Actor,
	PermissionDeniedInput,
	PermissionInput,
	PermissionRequest,
	PlanReviewInput,
	SessionProjectInput,
	TerminalAnsweredInput,
} from "@loopbacktools/contract";
import { Effect, Match, Option } from "effect";
import { checkSize, equivalent, fingerprint, untaken } from "../domain/ask.ts";
import type { AskRecord } from "../domain/ask.ts";
import type { OpenMode } from "../../rpc/types.ts";
import { NotOpened } from "../domain/errors.ts";
import {
	ANSWERED_IN_TERMINAL,
	APPROVED_IN_TERMINAL,
	EXPIRED,
	HOOK_TTL_MS,
	NOT_ANSWERED_IN_TIME,
	TURN_ENDED,
	blockedCall,
	deniedUpdate,
	deniesCall,
	permissionPrompt,
	planPrompt,
	projectOf,
} from "../domain/hooks.ts";
import type { ElicitationEnd } from "../domain/hooks.ts";
import type { Hook } from "../domain/ask.ts";
import type { Reader, StoreOwner } from "../domain/reader.ts";
import type { AlarmJob } from "./alarm.ts";
import {
	askClock,
	dueHooks,
	findAsk,
	hookDue,
	keepNew,
	nextHookDue,
	noteWaiting,
	now,
	rejoin,
	rejoinableSince,
} from "./asks.ts";
import { closeUnlessOwed, closeVoiding, hookRound } from "./moves.ts";
import { transaction } from "./storage.ts";
import { TAKE_BACK_WINDOW_MS, takeReply } from "./operations.ts";
import type { JobStreaks } from "./job-streaks.ts";
import type { IdentityStore, OutboxStore, RelayStore } from "./outbox-store.ts";
import { PauseStore } from "./pauses.ts";
import type { Rooms } from "./rooms.ts";
import type { Host } from "./services.ts";
import { Waiting } from "./services.ts";
import { SessionProjects } from "./sessions.ts";
import type { Transactions } from "./storage.ts";
import { AskStore } from "./store.ts";
import { approves } from "./settings.ts";
import type { MarkStore } from "./store.ts";
import type { AttentionStore } from "./attention.ts";

/**
 * The asks the Loopback plugin's hooks open, and how long they stay open: plan mode's plan as a
 * review, round after round, and a permission prompt as a question offering Allow and Deny. The
 * hook's call always waits for the person, and is the only thing that takes their decision to
 * the harness. Beside them, the update that tells the person of a call auto mode blocked, which
 * nothing waits on (`denied`). See docs/agent-tools.md, "Plan mode and permission prompts".
 */

/** What a hook asks, for whose agent, with the MCP client that called, and whether it may open. */
export interface HookRequest<Input> {
	readonly input: Input;
	readonly client?: string;
	readonly actor: Actor;
	/** Whether the call may open a new ask, or only continue what is started: `"open"` when absent. */
	readonly mode?: OpenMode;
}

/**
 * The project a hook's ask of a session opens in: the one the plugin's mod last gave the session, for
 * the agent's actor (`sessionProject`), wherever the agent's shell has gone since and from a
 * subagent's own worktree too; or, for a session it gave none, as an older plugin's, the one the
 * working directory names (`projectOf`). Only the project is read from it: the working directory
 * still keys the ask and shows its paths.
 */
const projectIn = Effect.fnUntraced(function* (
	request: HookRequest<{ readonly session: string; readonly cwd: string }>,
) {
	const named = yield* (yield* SessionProjects).of(request.actor.id, request.input.session);

	return named ?? projectOf(request.input.cwd);
});

/**
 * An ask a hook opens, around the id the store draws: the person's move, with nothing done, in the
 * project its session's hook asks are in (`projectIn`). A permission prompt carries the tool call it
 * is about (`asked`). An update telling of a call auto mode blocked is no hook's ask (`hook` null),
 * as no decision of the person's rides on it, and keeps the call it tells of (`asked`), which marks
 * it as one no agent follows (`unheard`).
 */
const headOf =
	(
		request: Pick<HookRequest<unknown>, "client" | "actor">,
		project: string,
		key: string,
		at: string,
		hook: Hook | null,
		asked: PermissionRequest | null = null,
	) =>
	(id: string) =>
		({
			id,
			key,
			status: "awaiting_human",
			version: 1,
			blocking: null,
			project,
			client: request.client ?? null,
			raisedBy: request.actor,
			// Shared with no one, as every ask an agent opens.
			audience: UNSHARED,
			audienceEpochs: {},
			createdAt: at,
			updatedAt: at,
			closedAt: null,
			lastWaitedAt: at,
			// No agent is seen waiting on it until its hook's call opens its wait socket.
			leftAt: at,
			hook,
			hookRequest: asked,
		}) as const;

/**
 * The head of the key every hook's ask is kept under: the agent's actor, the session, and the
 * subagent it is from, when it is from one. The harness names the main agent's as "", which is
 * none. Every hook's ask of one agent's turn shares it, so the turn's end finds them by it
 * (`terminal`), and a subagent's never shares the main agent's.
 */
const scopeOf = (actor: string, session: string, agent: string | undefined) =>
	fingerprint({ actor, session, agent: agent === "" ? undefined : agent });

/**
 * What a hook's ask asks, which tells one of a turn's asks from another: its hook, and its tool call;
 * or, for an update telling of a call auto mode blocked, that call and why it was blocked.
 */
type Asked =
	| { readonly hook: "plan" }
	| ({ readonly hook: "permission" } & Pick<PermissionInput, "tool" | "input" | "cwd">)
	| ({ readonly hook: "denied" } & Pick<
			PermissionDeniedInput,
			"tool" | "input" | "cwd" | "reason"
	  >);

/** A hook's ask's key: its scope, then what it asks. */
const keyIn = (scope: string, asked: Asked) =>
	Effect.map(fingerprint(asked), (hash) => `${scope}.${hash}`);

/** The newest ask under `key` a hook's call may rejoin, as a retried call rejoins (`findRetry`). */
const rejoinable = Effect.fnUntraced(function* (key: string, at: string) {
	const store = yield* AskStore;

	return yield* store.findRetry(key, rejoinableSince(at, yield* askClock));
});

/**
 * How long after a call on PreToolUse took the person's decision on a permission prompt the call on
 * PermissionRequest for the same tool call may be handed it again (`handBack`). The harness makes
 * that call as it shows its own prompt, at once after PreToolUse's hooks answer. Measured on its
 * 2.1.331 against a server on the same machine, over 15 runs, it came 7.4 ms after that answer at
 * least, 15.3 at the median and 49.3 at most on the client's clock, and 21, 51 and 101 ms on the
 * server's own, the clock this is read against. Three times the most, about 300 ms, leaves out the
 * edge's round trip each way and the hop to the store, which a deployment adds and that machine had
 * none of, so the window is the two seconds it was capped at. That is still short enough that no
 * later run of the same command, which comes through PreToolUse first and so opens a prompt of its
 * own, could be handed it.
 */
export const HAND_BACK_WINDOW_MS = 2000;

/**
 * How long the person's decision on a permission prompt stays good for the call it is about: ten
 * minutes from their reply. The call made again within it takes their decision; one made later finds
 * it voided, and the call is put to them afresh (`permission`). So an Allow given long ago, for a
 * command whose moment has passed, never runs it. The minutes a store was paused count, as a command's
 * moment passes in them too.
 */
export const DECISION_WINDOW_MS = 10 * 60_000;

/**
 * Whether the prompt a call found to rejoin is closed on a decision older than `DECISION_WINDOW_MS`
 * that no call has taken: the person's latest reply on it, untaken, given before the window.
 */
const decidedLongAgo = Effect.fnUntraced(function* (record: AskRecord, at: string) {
	if (record.status !== "closed") {
		return false;
	}

	const rows = yield* (yield* AskStore).thread(record);
	const decided = rows.findLast((row) => row.entry.author === "human" && untaken(row));

	return (
		decided !== undefined && Date.parse(decided.entry.at) < Date.parse(at) - DECISION_WINDOW_MS
	);
});

/**
 * The closed ask under `key` whose decision was handed to the prompt `promptId`, as a try whose answer
 * was lost on its way finds it: good for `DECISION_WINDOW_MS` from the person's reply, as any decision
 * is, and gone once the turn ends (`endPrompts`).
 */
const answeredFor = Effect.fnUntraced(function* (key: string, promptId: string, at: string) {
	const store = yield* AskStore;
	const found = yield* store.findAnswered(key, promptId);

	if (Option.isNone(found)) {
		return found;
	}

	const rows = yield* store.thread(found.value);
	const decided = rows.findLast((row) => row.entry.author === "human");

	return decided !== undefined &&
		Date.parse(decided.entry.at) >= Date.parse(at) - DECISION_WINDOW_MS
		? found
		: Option.none<AskRecord>();
});

/**
 * The permission prompt whose decision a call on PreToolUse took, handed back once to the call on
 * PermissionRequest for the same tool call (`AskStore.findHandBack`, `AskStore.handBack`), if it
 * is that call: as it stands once handed back, its reply untaken. A call that finds none writes
 * nothing.
 */
const handedBack = Effect.fnUntraced(function* (key: string, at: string) {
	const store = yield* AskStore;
	const since = new Date(Date.parse(at) - HAND_BACK_WINDOW_MS).toISOString();
	const found = yield* store.findHandBack(key, since);

	if (Option.isNone(found) || found.value.hookRequest === null) {
		return Option.none<AskRecord>();
	}

	yield* transaction(store.handBack(found.value.id));

	return Option.some({
		...found.value,
		hookRequest: { ...found.value.hookRequest, event: "PermissionRequest" as const },
	});
});

/**
 * The review of the plan plan mode would leave with, from plan mode's hook. A session's
 * plan reviews are one thread, keyed by its agent, the session and the subagent it is from, if any.
 *
 * - **The same plan** as the open review shows rejoins it, so the call takes the person's decision
 *   on it, given or still to come. So does any plan while the agent owes an answer to what they asked
 *   back: that answer is `update_ask`'s, and the call is told so again. And so does any plan while
 *   their request for changes reached no call, as when the call that waited left first: this call
 *   is handed it, so no round settles notes the agent never saw.
 * - **A changed plan** is the open review's next round, as the agent's move: on the agent's own move,
 *   after the person asked for changes, every note with the agent is done, and the move goes back to
 *   them; on the person's move, it is the review's next version, still theirs. The round is sent
 *   only on the review as the call read it (`hookRound`): if the person replied, or the agent
 *   moved, in between, the call rejoins the review as it stands instead, so their reply reaches the
 *   hook, given or still to come, and is never refused or marked delivered unseen; the plan is a
 *   later call's.
 * - **Otherwise** it opens a new review: when there is none, or the last was decided on another plan,
 *   even if the person decided it between this call finding it open and sending its next round. An
 *   identical call made at the same moment that opened one first is rejoined instead (`keepNew`).
 *
 * A call that may only continue (`mode: "continue"`) is served a rejoin or a next round, and
 * otherwise fails `NotOpened`, having written nothing.
 */
export const plan = Effect.fn("Space.plan")(function* (request: HookRequest<PlanReviewInput>) {
	const store = yield* AskStore;
	const at = yield* now;
	const shown = planPrompt(request.input);
	const { promptId } = request.input;
	const scope = yield* scopeOf(request.actor.id, request.input.session, request.input.agent);
	const key = yield* keyIn(scope, { hook: "plan" });

	// The same prompt, decided on the same plan, and the answer lost: it is this try's again.
	if (promptId !== undefined) {
		const answered = yield* answeredFor(key, promptId, at);

		if (
			Option.isSome(answered) &&
			answered.value.kind === "review" &&
			equivalent(answered.value.prompt.content, shown.content)
		) {
			return yield* rejoin(answered.value, at);
		}
	}

	const found = yield* rejoinable(key, at);

	if (Option.isSome(found) && found.value.kind === "review") {
		const review = found.value;
		const rows = yield* store.thread(review);
		const thread = rows.map((row) => row.entry);
		const asked = rows.findLast((row) => row.entry.author === "human");

		// On the agent's move, what the person said last comes first: an answer to what they asked
		// back, or their request for changes itself, while no call has been handed it.
		const owesAnswer =
			review.status === "awaiting_agent" &&
			asked?.entry.author === "human" &&
			(asked.entry.reply.outcome === "follow_up" || untaken(asked));

		if (owesAnswer || equivalent(review.prompt.content, shown.content)) {
			return yield* rejoin(review, at);
		}

		if (review.status !== "closed") {
			const owed = review.status === "awaiting_agent" ? foldNotes(thread).owed : [];

			const shows = { askId: review.id, title: shown.title, content: shown.content };

			const sent = yield* hookRound(
				owed.length === 0
					? shows
					: { ...shows, notes: owed.map((id) => ({ id, done: true as const })) },
				{ status: review.status, version: review.version, turn: rows.at(-1)?.seq ?? 0 },
			).pipe(
				Effect.flatMap((round) => Effect.as(noteWaiting(review, at), Option.some(round.ask))),
				Effect.catchTags({
					// The person decided the review since it was found open: the plan is a new review's,
					// as it is after any decision.
					AskClosed: () => Effect.succeedNone,
					// The person replied, or the agent moved, since it was found: the call rejoins it as
					// it stands, and is handed their reply, given or still to come. Decided since, it is
					// handed their decision.
					AskMoved: () =>
						Effect.flatMap(findAsk(review.id), (moved) =>
							Effect.map(rejoin(moved, at), Option.some),
						),
				}),
			);

			if (Option.isSome(sent)) {
				return sent.value;
			}
		}
	}

	if (request.mode === "continue") {
		return yield* new NotOpened();
	}

	yield* checkSize(shown, "The agent's own prompt decides it.");
	// A review the call found decided, and passed over, is no twin's: only one opened since is.
	const passed = Option.map(found, (review) => review.id);
	const project = yield* projectIn(request);

	return yield* keepNew(
		(id) => ({ ...headOf(request, project, key, at, "plan")(id), kind: "review", prompt: shown }),
		Effect.map(
			rejoinable(key, at),
			Option.filter((review) => Option.getOrUndefined(passed) !== review.id),
		),
	);
});

/**
 * The ask a call that names no prompt joins, of the ones prompts opened for the same call, as a
 * settings hook's call does once the plugin's mod has let go: the only one still to be answered, or
 * answered and handed to no call. It takes the answer only if the prompt hasn't (`markDelivered`).
 */
const prompted = Effect.fnUntraced(function* (call: string, at: string) {
	const store = yield* AskStore;

	return yield* store.findPrompted(call, rejoinableSince(at, yield* askClock));
});

/**
 * The ask a prompt's try finds that isn't open under its own key (`key`): the one whose decision the
 * prompt was handed, or one put from PreToolUse for the same call and still to be taken, which it
 * makes its own, so the person isn't asked twice.
 */
const promptOf = Effect.fnUntraced(function* (
	call: string,
	key: string,
	promptId: string,
	at: string,
) {
	const answered = yield* answeredFor(key, promptId, at);

	if (Option.isSome(answered)) {
		return answered;
	}

	const put = yield* rejoinable(call, at);

	if (Option.isNone(put) || put.value.hookRequest?.event !== "PreToolUse") {
		return Option.none<AskRecord>();
	}

	yield* (yield* AskStore).adopt(put.value.id, key);

	return Option.some({
		...put.value,
		hookRequest: { ...put.value.hookRequest, event: "PermissionRequest" as const },
	});
});

/**
 * The person's permission for a tool call the harness asks it for, from the permission hook: a
 * question offering Allow and Deny, keyed by the agent, the session, the subagent it is from, if
 * any, the tool, its input exactly as the hook passed it and the working directory, so the same call
 * again rejoins it, as does one made at the same moment (`keepNew`), and the same command run from
 * another directory, which may act on other files, is asked afresh. Nothing of the input is read or
 * left out: the person's Allow covers what they were shown, and a command's quotes decide what it
 * runs, as `rm -rf '*'` removes one file and `rm -rf *` every file. A call that may only continue
 * rejoins as any call does, and otherwise fails `NotOpened`, having written nothing.
 *
 * A decision is good for `DECISION_WINDOW_MS` from the person's reply: a call that finds the prompt
 * closed on one older, which no call took, voids it, and puts the call to them afresh.
 *
 * The hook's event is no part of the key: the same call from PreToolUse, then from PermissionRequest,
 * is one prompt, which the second rejoins. And the decision a call on PreToolUse took is handed back
 * once, within `HAND_BACK_WINDOW_MS`, to the call on PermissionRequest that the harness makes for the
 * same tool call when it still shows its own prompt, as an `ask` rule has it do after PreToolUse's
 * allow, so the person is asked once.
 *
 * The question carries the tool call itself (`QuestionAsk.permission`): the tool, its input as the
 * hook passed it, the working directory, which the inbox draws, beside the question the server
 * words from them, and the event it was put from, which says whether the harness's own prompt shows
 * in the terminal too, when the call said it. A call that said none is kept saying none, which reads
 * as `PermissionRequest`: an edge older than the event, whose core is deployed before it, sends none,
 * and refuses to answer with an ask that says one. Only the question is refused for its size, as
 * before. The tool call is carried only while the two together fit an ask (`MAX_ASK_BYTES`), as the
 * inbox and the ask-events port are sent both; past that the question opens without it, its context
 * still showing the input whole, as a prompt opened before the tool call was kept does.
 */
export const permission = Effect.fn("Space.permission")(function* (
	request: HookRequest<PermissionInput>,
) {
	// The person turned off the approvals of the call's client: its harness asks, or reviews the call
	// itself, as it would without Loopback, and nothing opens, not even an update. A call from an older
	// edge names no client, and is taken, as every call was before the setting.
	const { client } = request.input;

	if (client !== undefined && !(yield* approves(client))) {
		return yield* new NotOpened();
	}

	const at = yield* now;
	const { tool, input, session, agent, cwd } = request.input;
	const event = request.input.event ?? "PermissionRequest";

	// The event is no part of what the prompt asks: the same call from PreToolUse and then from
	// PermissionRequest is one prompt.
	const callKey = yield* keyIn(yield* scopeOf(request.actor.id, session, agent), {
		hook: "permission",
		tool,
		input,
		cwd,
	});

	// A prompt the plugin names is its own: an identical call that names another is asked apart, so
	// one Allow never answers both. PreToolUse's calls name none.
	const promptId = event === "PreToolUse" ? undefined : request.input.promptId;
	const key = promptId === undefined ? callKey : `${callKey}.${yield* fingerprint(promptId)}`;
	let found = yield* rejoinable(key, at);

	if (Option.isNone(found) && event === "PermissionRequest") {
		found = yield* promptId === undefined
			? prompted(callKey, at)
			: promptOf(callKey, key, promptId, at);
	}

	// A decision long past is none: it is voided, so no call takes it, and the call is asked afresh.
	if (Option.isSome(found) && (yield* decidedLongAgo(found.value, at))) {
		const store = yield* AskStore;
		yield* transaction(store.voidUntakenOn(found.value.id, at));
		found = Option.none();
	}

	if (Option.isSome(found)) {
		const record = found.value;

		// A call from PermissionRequest rejoining a prompt put from PreToolUse: the harness's own prompt
		// shows too, from now on.
		if (event === "PermissionRequest" && record.hookRequest?.event === "PreToolUse") {
			const store = yield* AskStore;
			yield* store.setPermissionEvent(record.id, event);

			return yield* rejoin({ ...record, hookRequest: { ...record.hookRequest, event } }, at);
		}

		return yield* rejoin(record, at);
	}

	// The prompt the harness shows after PreToolUse let the call on, as an `ask` rule has it do: the
	// decision PreToolUse took is this call's too, so the person isn't asked twice.
	if (event === "PermissionRequest") {
		const handed = yield* handedBack(callKey, at);

		if (Option.isSome(handed)) {
			if (promptId !== undefined) {
				yield* (yield* AskStore).adopt(handed.value.id, key);
			}

			return yield* rejoin(handed.value, at);
		}
	}

	// A try of a prompt whose turn has ended, as /exit sends one again after its connection dropped
	// silently: nothing waits on it, so it opens nothing, and the call takes no decision. The server
	// knows a turn has ended only from its Stop, which the plugin sends without waiting. So a try that
	// first reaches the server after its turn's Stop still opens an ask, and a Stop that arrives after
	// the next turn has begun ends that turn's prompts too, whose next try is then refused as over.
	// The models in packages/server/tla show both.
	if (promptId !== undefined && (yield* (yield* AskStore).promptEnded(key))) {
		return yield* new NotOpened();
	}

	if (request.mode === "continue") {
		return yield* new NotOpened();
	}

	const prompt = permissionPrompt(request.input);
	yield* checkSize(prompt, "The agent's own prompt decides it.");

	const call: PermissionRequest =
		request.input.event === undefined ? { tool, input, cwd } : { tool, input, cwd, event };

	const asked = bytesOf({ prompt, permission: call }) <= MAX_ASK_BYTES ? call : null;
	const project = yield* projectIn(request);

	return yield* keepNew(
		(id) => ({
			...headOf(request, project, key, at, "permission", asked)(id),
			kind: "question",
			prompt,
		}),
		rejoinable(key, at),
	);
});

/**
 * The person's decision on a permission prompt, for a call on PreToolUse, which answers at once
 * (`Agent.askPermission`): the reply after the agent's turn `afterSeq`, as `takeReply` finds it, taken
 * in one transaction, so two identical calls made at the same moment never both take one Allow. A
 * call its edge named takes it as `call`, as `markDelivered` records it.
 *
 * - **No reply yet:** `null`: the call hands the wait to the agent, in `read_ask`.
 * - **Their Deny:** handed to the call, and never spent: every identical call after it is told the
 *   same, until it runs out (`DECISION_WINDOW_MS`) or the turn ends, either of which voids it.
 * - **Their question back:** handed over, and told again to the same call until the agent answers it.
 * - **Any other reply, their Allow among them:** handed over once, so it is good for one call. One
 *   another call took a moment before is `"spent"`: this call is a new one.
 * - **A close, with no reply before it:** handed as it is: no decision.
 */
export const decision = Effect.fn("Space.decision")(function* (
	askId: string,
	afterSeq: number,
	call?: string,
	promptId?: string,
) {
	const store = yield* AskStore;

	return yield* transaction(
		Effect.gen(function* () {
			const delivery = yield* takeReply(askId, afterSeq);

			if (delivery === null || delivery.reply === null || deniesCall(delivery.reply)) {
				return delivery;
			}

			const rows = yield* store.thread(yield* findAsk(askId));
			const row = rows.find((each) => each.seq === delivery.seq);

			if (row !== undefined && untaken(row)) {
				yield* store.markDelivered(askId, delivery.seq, yield* now, call ?? null, promptId ?? null);

				return delivery;
			}

			return delivery.reply.outcome === "follow_up" ? delivery : ("spent" as const);
		}),
	);
});

/**
 * Which hook opened the ask, if one did: what `read_ask` reads to know a permission prompt a hook put
 * to the person, whose decision it waits for. A prompt too large to carry its tool call shows no
 * `permission`, so the ask as the agent reads it can't say.
 */
export const hookOf = Effect.fn("Space.hookOf")(function* (askId: string) {
	return (yield* findAsk(askId)).hook;
});

/**
 * A tool call auto mode blocked, from the auto-mode hook, told to the person as an
 * update (`deniedUpdate`) in its session's project (`projectIn`). It is no hook's ask: nothing
 * of the person's reaches the harness through it, so it is an update, which they read or dismiss,
 * and which neither the turn's end nor the hour closes. No agent follows it, as the hook's call
 * answers at once: it keeps the call it tells of (`blockedCall`), which marks it so (`unheard`), so
 * no one may ask back on it, and no wait is ever noted on it. It is keyed as a permission prompt is,
 * by the agent, the session, the subagent it is from, if any, the tool, its input and the working
 * directory, and by the reason, so the same block again while its update is unread, within the hour
 * and ten minutes after it opened, rejoins it, as does one made at the same moment (`keepNew`),
 * rather than telling them twice, writing nothing and putting off no close; once they have read it,
 * the same block is news, as a sent update is. A call that may only continue rejoins as any call
 * does, and otherwise fails `NotOpened`, having written nothing. A pause doesn't stop it, the one
 * opening that a pause doesn't (`personOperations`): the person hears of every block, and the update
 * says it is one (`blocked`), so a host that counts what agents open leaves it out.
 */
export const denied = Effect.fn("Space.denied")(function* (
	request: HookRequest<PermissionDeniedInput>,
) {
	const at = yield* now;
	const { tool, input, reason, session, agent, cwd } = request.input;

	const key = yield* keyIn(yield* scopeOf(request.actor.id, session, agent), {
		hook: "denied",
		tool,
		input,
		cwd,
		reason,
	});

	const found = yield* rejoinable(key, at);

	if (Option.isSome(found)) {
		return yield* rejoin(found.value, at);
	}

	if (request.mode === "continue") {
		return yield* new NotOpened();
	}

	const prompt = deniedUpdate(request.input);
	yield* checkSize(prompt);
	const told = blockedCall(request.input);
	const project = yield* projectIn(request);

	return yield* keepNew(
		(id) => ({ ...headOf(request, project, key, at, null, told)(id), kind: "update", prompt }),
		rejoinable(key, at),
	);
});

/** The project the plugin's mod gives a session's hook asks, for whose agent. */
export interface SessionProjectRequest {
	readonly input: SessionProjectInput;
	readonly actor: Actor;
}

/**
 * Keeps the project the plugin's mod worked out from where a session started as that session's, for
 * the agent's actor (`SessionProjects`), in place of any given before: every hook's ask of the
 * session opened after it is in that project (`projectIn`). Each one given drops those, of any
 * session, given more than 30 days before it. It opens nothing, so a pause doesn't stop it.
 */
export const sessionProject = Effect.fn("Space.sessionProject")(function* (
	request: SessionProjectRequest,
) {
	const projects = yield* SessionProjects;
	const { session, project } = request.input;

	yield* transaction(projects.name(request.actor.id, session, project));

	return null;
});

/**
 * Closes the ask of the one permission prompt the harness's own prompt answered, as the plugin says it
 * did (`prompt`), and answers how many it closed: one, or none where it is closed already, never
 * opened, or no prompt of the caller's. The prompt's ask is kept under its call's key, then the
 * prompt's own (`${call}.${prompt}`), in the scope of the caller's actor, session and agent, so only
 * an ask of the caller's own session and agent can match: a prompt id of another session's, or
 * another person's, which another store keeps, closes nothing. It closes as a turn's end closes one
 * (`closeVoiding`, origin `terminal`, a reply no call took voided with it), "Answered in the
 * terminal.". One the person decided already that no call took has that decision voided
 * (`voidUntakenOn`): the terminal decided the call, so no other call, as a settings hook's identical
 * call that names no prompt, is handed it. Either way the prompt is over (`endPromptAsk`): a try of
 * it after opens nothing, as after its turn's end. The person answered it, so it closes while the
 * store is paused too, as a plan that went ahead does. A plan's review is never one: it spans the
 * agent's turns, keyed by its agent, and closes as the plan goes ahead (`plan`). The asks are found
 * by the scope's keys among those a call waited on within the reattach window, as a turn's end finds
 * its closed prompts.
 */
const promptAnswered = Effect.fnUntraced(function* ({ input, actor }: TerminalRequest) {
	const { session, agent, promptId } = input;

	if (promptId === undefined) {
		return 0;
	}

	const store = yield* AskStore;
	const at = yield* now;
	const scope = yield* scopeOf(actor.id, session, agent);
	const own = `.${yield* fingerprint(promptId)}`;
	let closed = 0;

	for (const { id, status } of yield* store.promptAsks(
		scope,
		own,
		rejoinableSince(at, yield* askClock),
	)) {
		const done =
			status !== "closed" &&
			(yield* closeVoiding(id, ANSWERED_IN_TERMINAL, "terminal").pipe(
				Effect.as(true),
				// Decided, or closed, since it was found open: its decision is voided below, as one found closed.
				Effect.catchTags({
					AskNotFound: () => Effect.succeed(false),
					AskClosed: () => Effect.succeed(false),
				}),
			));

		if (done) {
			closed += 1;
		} else {
			yield* transaction(store.voidUntakenOn(id, at));
		}

		yield* store.endPromptAsk(id, at);
	}

	if (closed > 0) {
		yield* dueHooks;
	}

	return closed;
});

/**
 * Writes down the box a held permission call put in its client's own terminal (an MCP elicitation),
 * `id` as the edge named it, for the ask `askId`, raised for `actor`'s call: the terminal's answer to
 * it then decides that call alone (`elicitationAnswered`).
 */
export const elicit = Effect.fn("Space.elicit")(function* (
	id: string,
	askId: string,
	actor: string,
) {
	yield* (yield* AskStore).elicit(id, askId, actor, Date.parse(yield* now));

	return null;
});

/** What the terminal decided in the box `id`, if it answered it: read by the call that raised it. */
export const elicited = Effect.fn("Space.elicited")(function* (id: string) {
	return (yield* (yield* AskStore).elicited(id)) ?? null;
});

/**
 * The terminal's answer, `end`, to the box a held permission call put in its client's own
 * terminal (an MCP elicitation), `id` as the edge named it, from `actor`: allow, deny, or cancel,
 * which denies, for that call alone, which reads it as its ask closes (`elicited`). Written down
 * once, and only for the person whose call it was: an id of another's, one answered already or one
 * never raised decides nothing. Its ask closes as the harness's own prompt's answer closes one
 * (`promptAnswered`): "Answered in the terminal.", origin `terminal`, a decision on it no call took
 * voided, and never as the person's reply. One closed already keeps its close: the call that raised
 * the box was answered, or denied as nobody answered, first. Answers whether it closed the ask.
 *
 * The edge settles a box too: `withdrawn` as it takes the box away, once the call's wait runs out,
 * so a late answer in it decides nothing; `unanswered` as it denies the call nobody answered in time,
 * which closes the ask "Not answered in time, so it wasn't run.", origin `expiry`, as an expiry closes
 * one, whatever became of the box, so nothing the inbox says after decides it.
 */
export const elicitationAnswered = Effect.fn("Space.elicitationAnswered")(function* (
	id: string,
	actor: string,
	end: ElicitationEnd,
) {
	const askId = yield* (yield* AskStore).answerElicitation(id, actor, end);

	if (askId === undefined || end === "withdrawn") {
		return false;
	}

	// Nobody answered in time: the edge denied the call, so it closes as an expiry closes an ask.
	const [reason, origin] = Match.value(end).pipe(
		Match.when("unanswered", () => [NOT_ANSWERED_IN_TIME, "expiry"] as const),
		Match.orElse(() => [ANSWERED_IN_TERMINAL, "terminal"] as const),
	);

	const closed = yield* closeVoiding(askId, reason, origin).pipe(
		Effect.as(true),
		Effect.catchTags({
			AskNotFound: () => Effect.succeed(false),
			AskClosed: () => Effect.succeed(false),
		}),
	);

	if (closed) {
		yield* dueHooks;
	}

	return closed;
});

/** What the plugin's hooks say the harness's own prompt answered first, for whose agent. */
export interface TerminalRequest {
	readonly input: TerminalAnsweredInput;
	readonly actor: Actor;
}

/**
 * Closes the hooks' asks whose prompt the harness's own prompt answered first, as the plugin's hooks
 * tell it (`terminal_answered`), and answers how many it closed. Each is the terminal's close
 * (`closeVoiding`, origin `terminal`, a reply no call took voided with it), as an expiry is the
 * hooks job's, never an allow: a hook's call still waiting on one is handed the close, which decides
 * nothing, and nothing after reaches it, so the same call again opens a new ask, as after `EXPIRED`.
 * An ask the person or the agent has closed already is left as it is. While the store is paused
 * (`PauseStore`) a turn's end closes nothing: what the person hasn't decided stays theirs to. It still
 * voids a decision no call of the turn took (below), as the command may have run from the terminal's
 * prompt meanwhile, and an Allow left standing would run it a second time, unasked.
 *
 * - **A plan** went ahead: the open plan review of that agent and session, if it shows that plan,
 *   closes `APPROVED_IN_TERMINAL`. One showing another is a round the terminal never saw, which the
 *   turn's end closes.
 * - **The main agent's turn** ended: every hook's ask of its scope (its actor and the session) still
 *   open closes `TURN_ENDED`. A subagent's scope adds its agent, so none of its asks is in it.
 * - **A subagent's or a teammate's turn** ended: the same, in the scope of the agent it names. One
 *   that names none can't be told from the main agent's, so it closes nothing, reading nothing.
 * - **Either turn ends its permission prompts for good.** A permission prompt is about one tool
 *   call, whose life ends with its turn at the latest, so every one of the scope's closes, one that
 *   owes its agent a reply among them, that reply voided with the close (`closeVoiding`), as nothing
 *   delivered it. And a reply the person gave on one closed already that no
 *   call has taken, a late Allow say, is voided (`voidReplies`): it was never delivered, and now no
 *   call rejoins its prompt for it, so the same call in a later turn asks afresh. So is one a named
 *   call took within the take-back window (`TAKE_BACK_WINDOW_MS`), so that call's cancel after the
 *   turn can't hand it back for a later call to rejoin. Within the turn, a late Allow still reaches
 *   the next identical call, as a retry rejoins. And each prompt a plugin's prompt opened is written
 *   down as ended (`endPromptAsks`), so a try of it after the turn opens nothing (`permission`).
 * - **A plan's review can span turns**, as a conversation: either turn leaves one that owes its
 *   agent a reply no call has taken (`closeUnlessOwed`, which decides it inside the close's own
 *   transaction), for the agent's next call, or the hour's expiry.
 * - **One permission prompt** was answered in the terminal (`prompt`): its ask closes at once
 *   (`promptAnswered`), without waiting for the turn to end.
 *
 * The open asks are found among the open hooks' asks alone (`openHooks`), and a turn's closed
 * prompts by the scope's keys, among those a call waited on within the reattach window, as a retry
 * finds what it rejoins: one that finds nothing reads only those, and writes nothing. One that
 * closes any sets the hooks job's time to the next hook's ask still open, or to none, as the hooks
 * job does once it expires one, so the store's alarm is never kept for an ask the terminal closed,
 * and the close costs the alarm calls the expiry would. Voiding writes the replies it voids alone.
 */
export const terminal = Effect.fn("Space.terminal")(function* (request: TerminalRequest) {
	const store = yield* AskStore;
	const { event, session, agent, plan: ranPlan } = request.input;

	if (event === "subagent_turn" && (agent === undefined || agent === "")) {
		return 0;
	}

	if (event === "prompt") {
		return yield* promptAnswered(request);
	}

	const scope = yield* scopeOf(request.actor.id, session, event === "turn" ? undefined : agent);
	const planKey = event === "plan" ? yield* keyIn(scope, { hook: "plan" }) : undefined;
	// A turn that ends while the store is paused closes none of its asks: the pause ended it, and nothing
	// on them was answered in the terminal. A plan that went ahead there was.
	const held = planKey === undefined && (yield* (yield* PauseStore).current) !== null;
	let closed = 0;

	for (const { id, key, hook } of held ? [] : yield* store.openHooks) {
		if (planKey === undefined ? !key.startsWith(`${scope}.`) : key !== planKey) {
			continue;
		}

		const done = yield* Effect.gen(function* () {
			if (planKey !== undefined) {
				const review = yield* findAsk(id);
				const [block] = review.kind === "review" ? review.prompt.content : [];

				if (block?.type !== "markdown" || block.text !== ranPlan) {
					return false;
				}

				yield* closeVoiding(id, APPROVED_IN_TERMINAL, "terminal");

				return true;
			}

			if (hook === "plan") {
				return (yield* closeUnlessOwed(id, TURN_ENDED, "terminal")) !== undefined;
			}

			// A permission prompt: a reply on it no call took, as a question asked back, is voided.
			yield* closeVoiding(id, TURN_ENDED, "terminal");

			return true;
		}).pipe(
			// Decided, or closed, since it was found open: it is left as it is.
			Effect.catchTags({
				AskNotFound: () => Effect.succeed(false),
				AskClosed: () => Effect.succeed(false),
			}),
		);

		if (done) {
			closed += 1;
		}
	}

	if (planKey === undefined) {
		const at = yield* now;
		const since = rejoinableSince(at, yield* askClock);
		const takenSince = new Date(Date.parse(at) - TAKE_BACK_WINDOW_MS).toISOString();
		yield* store.voidReplies(scope, since, takenSince, at);
		// No try after the turn is handed its decisions again, nor opens a prompt afresh.
		yield* store.endPrompts(scope, new Date(Date.parse(at) - DECISION_WINDOW_MS).toISOString());
		yield* store.endPromptAsks(scope, since, at);
	}

	if (closed > 0) {
		yield* dueHooks;
	}

	return closed;
});

/**
 * The hooks job: closes every hook's ask nothing has waited on for an hour (`HOOK_TTL_MS`), as the
 * agent's close whose reason is `EXPIRED`: never an allow. The harness neither cancels nor waits for
 * a hook's call once its own prompt has decided, and ignores a late answer, so a call answered in
 * the terminal leaves its ask open until the plugin's hooks say so (`terminal`), or, when they
 * never do, until this closes it, as the hooks job's close (`closeVoiding`, origin `expiry`, a reply
 * no call took voided with it), which reaches nothing after. It answers when the next one is due.
 * One that comes due while an agent is waiting on it is left, and noted as waited on now, so it
 * comes due an hour on: the alarm stays set while any hook's ask is open. It runs as the store's own
 * person, who sees every ask the store holds.
 */
export const hooksJob: AlarmJob<
	| AskStore
	| MarkStore
	| RelayStore
	| OutboxStore
	| JobStreaks
	| IdentityStore
	| AttentionStore
	| PauseStore
	| Host
	| Waiting
	| Rooms
	| Transactions
	| Reader
	| StoreOwner
> = {
	name: "hooks",
	run: Effect.gen(function* () {
		const store = yield* AskStore;
		const waiting = yield* Waiting;
		const stamp = yield* now;
		const at = Date.parse(stamp);
		const clock = yield* askClock;
		let soonest: number | null = null;

		for (const row of yield* store.openHooks) {
			const { id } = row;
			let due = hookDue(row, clock);

			if (due <= at && waiting.waiters(id) > 0) {
				yield* store.touchWaited(id, stamp);
				due = at + HOOK_TTL_MS;
			}

			if (due <= at) {
				yield* closeVoiding(id, EXPIRED, "expiry").pipe(
					Effect.catchTags({ AskNotFound: () => Effect.void, AskClosed: () => Effect.void }),
				);
			} else if (soonest === null || due < soonest) {
				soonest = due;
			}
		}

		return soonest;
	}),
	next: nextHookDue(),
};
