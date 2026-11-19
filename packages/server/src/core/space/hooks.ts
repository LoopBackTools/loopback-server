import {
	type Actor,
	foldNotes,
	type PermissionInput,
	type PlanReviewInput,
	UNSHARED,
} from "@loopbacktools/contract";
import { Effect, Option } from "effect";
import {
	checkSize,
	equivalent,
	fingerprint,
	type OpenMode,
	REATTACH_WINDOW_MS,
} from "../domain/ask.ts";
import { NotOpened } from "../domain/errors.ts";
import {
	EXPIRED,
	type Hook,
	HOOK_TTL_MS,
	permissionPrompt,
	planPrompt,
	projectOf,
} from "../domain/hooks.ts";
import type { Reader, StoreOwner } from "../domain/reader.ts";
import type { AlarmJob } from "./alarm.ts";
import { findAsk, keepNew, nextHookDue, noteWaiting, now, rejoin } from "./asks.ts";
import { close, hookRound } from "./moves.ts";
import type { IdentityStore, OutboxStore, RelayStore } from "./outbox-store.ts";
import { Host } from "./services.ts";
import { AskStore, type MarkStore } from "./store.ts";

/**
 * The asks the Loopback plugin's hooks open, and how long they stay open: plan mode's plan as a
 * review, round after round, and a permission prompt as a question offering Allow and Deny. The
 * hook's call always waits for the person, and is the only thing that takes their decision to
 * Claude Code. See docs/agent-tools.md, "Plan mode and permission prompts".
 */

/** What a hook asks, for whose agent, with the MCP client that called, and whether it may open. */
export interface HookRequest<Input> {
	readonly input: Input;
	readonly client?: string;
	readonly actor: Actor;
	/** Whether the call may open a new ask, or only continue what is started: `"open"` when absent. */
	readonly mode?: OpenMode;
}

/** A hook's ask as it opens, around the id the store draws: the person's move, with nothing done. */
const headOf =
	(request: HookRequest<{ readonly cwd: string }>, key: string, at: string, hook: Hook) =>
	(id: string) =>
		({
			id,
			key,
			status: "awaiting_human",
			version: 1,
			blocking: null,
			project: projectOf(request.input.cwd),
			client: request.client ?? null,
			raisedBy: request.actor,
			// Shared with no one, as every ask an agent opens.
			audience: UNSHARED,
			createdAt: at,
			updatedAt: at,
			closedAt: null,
			lastWaitedAt: at,
			followedUntil: null,
			hook,
		}) as const;

/** The newest ask under `key` a hook's call may rejoin, as a retried call rejoins (`findRetry`). */
const rejoinable = Effect.fnUntraced(function* (key: string, at: string) {
	const store = yield* AskStore;
	return yield* store.findRetry(key, new Date(Date.parse(at) - REATTACH_WINDOW_MS).toISOString());
});

/**
 * The review of the plan Claude Code's plan mode would leave with, from plan mode's hook. A session's
 * plan reviews are one thread, keyed by its agent and the session.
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
	const key = yield* fingerprint({
		hook: "plan",
		actor: request.actor.id,
		session: request.input.session,
	});
	const found = yield* rejoinable(key, at);
	if (Option.isSome(found) && found.value.kind === "review") {
		const review = found.value;
		const rows = yield* store.thread(review.id);
		const thread = rows.map((row) => row.entry);
		const asked = rows.findLast((row) => row.entry.author === "human");
		// On the agent's move, what the person said last comes first: an answer to what they asked
		// back, or their request for changes itself, while no call has been handed it.
		const owesAnswer =
			review.status === "awaiting_agent" &&
			asked?.entry.author === "human" &&
			(asked.entry.reply.outcome === "follow_up" || asked.deliveredAt === null);
		if (owesAnswer || equivalent(review.prompt.content, shown.content)) {
			return yield* rejoin(review, at);
		}
		if (review.status !== "closed") {
			const owed = review.status === "awaiting_agent" ? foldNotes(thread).owed : [];
			const sent = yield* hookRound(
				{
					askId: review.id,
					title: shown.title,
					content: shown.content,
					...(owed.length === 0 ? {} : { notes: owed.map((id) => ({ id, done: true as const })) }),
				},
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
			if (Option.isSome(sent)) return sent.value;
		}
	}
	if (request.mode === "continue") return yield* new NotOpened();
	yield* checkSize(shown, "Claude Code's own prompt decides it.");
	// A review the call found decided, and passed over, is no twin's: only one opened since is.
	const passed = Option.map(found, (review) => review.id);
	return yield* keepNew(
		(id) => ({ ...headOf(request, key, at, "plan")(id), kind: "review", prompt: shown }),
		Effect.map(
			rejoinable(key, at),
			Option.filter((review) => Option.getOrUndefined(passed) !== review.id),
		),
	);
});

/**
 * The person's permission for a tool call Claude Code asks it for, from the permission hook: a
 * question offering Allow and Deny, keyed by the agent, the session, the tool and its input, so the
 * same call again rejoins it, as does one made at the same moment (`keepNew`). A call that may only
 * continue rejoins as any call does, and otherwise fails `NotOpened`, having written nothing.
 */
export const permission = Effect.fn("Space.permission")(function* (
	request: HookRequest<PermissionInput>,
) {
	const at = yield* now;
	const { tool, input, session } = request.input;
	const key = yield* fingerprint({
		hook: "permission",
		actor: request.actor.id,
		session,
		tool,
		input,
	});
	const found = yield* rejoinable(key, at);
	if (Option.isSome(found)) return yield* rejoin(found.value, at);
	if (request.mode === "continue") return yield* new NotOpened();
	const prompt = permissionPrompt(request.input);
	yield* checkSize(prompt, "Claude Code's own prompt decides it.");
	return yield* keepNew(
		(id) => ({ ...headOf(request, key, at, "permission")(id), kind: "question", prompt }),
		rejoinable(key, at),
	);
});

/**
 * The hooks job: closes every hook's ask nothing has waited on for an hour (`HOOK_TTL_MS`), as the
 * agent's close whose reason is `EXPIRED`: never an allow. Claude Code neither cancels nor waits for
 * a hook's call once its own prompt has decided, and ignores a late answer, so a call that answered
 * in the terminal leaves its ask open. Until this closes it, a late Allow on it reaches the next
 * identical call in the same session, as a retry would; once closed, it reaches nothing. It answers
 * when the next one is due. One that comes due while an agent is waiting on it is left, and noted as
 * waited on now, so it comes due an hour on: the alarm stays set while any hook's ask is open. It
 * runs as the store's own person, who sees every ask the store holds.
 */
export const hooksJob: AlarmJob<
	AskStore | MarkStore | RelayStore | OutboxStore | IdentityStore | Host | Reader | StoreOwner
> = {
	name: "hooks",
	run: Effect.gen(function* () {
		const store = yield* AskStore;
		const host = yield* Host;
		const stamp = yield* now;
		const at = Date.parse(stamp);
		let soonest: number | null = null;
		for (const { id, lastWaitedAt } of yield* store.openHooks) {
			let due = (lastWaitedAt === null ? 0 : Date.parse(lastWaitedAt)) + HOOK_TTL_MS;
			if (due <= at && host.waiters(id) > 0) {
				yield* store.touchWaited(id, stamp);
				due = at + HOOK_TTL_MS;
			}
			if (due <= at) {
				yield* close(id, EXPIRED).pipe(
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
