import {
	allowsCall,
	contentAt,
	findNote,
	foldNotes,
	hasWords,
	isHeadField,
	saidAt,
	withFence,
} from "@loopbacktools/contract";
import type {
	Anchor,
	Approved,
	Ask,
	Entry,
	PermissionEvent,
	PlanReviewInput,
	ReviewAsk,
	TurnAnchor,
} from "@loopbacktools/contract";
import type { Wait } from "../rpc.ts";
import type { Hook } from "./domain/ask.ts";
import { askedBack, describeReply, named, oneLine, quoted } from "./replies.ts";
import type { Delivery } from "./space/operations.ts";

/**
 * What the Loopback plugin's hooks are answered: Claude Code's PermissionRequest decision, as the
 * JSON it reads from an `mcp_tool` hook's text, or nothing, for no decision, so its own prompt
 * decides. A permission prompt put from PreToolUse is answered PreToolUse's decision instead, whose
 * no decision is `ask`, at once, and before the person decides with the hand-off (`handOff`). Only
 * the person's reply allows: an agent's close, an expiry, a close for the terminal answering first,
 * a dismissal and no reply yet never do. See docs/agent-tools.md, "Plan mode and
 * permission prompts".
 *
 * Claude Code reads a decision's shape strictly: a mode it doesn't take voids the whole decision,
 * the allow with it. So a mode is sent only as one of the names it takes (`SET_MODES`).
 */

/** No decision: the hook says nothing, and Claude Code's own prompt decides. */
export const NO_DECISION = "";

/** What the person's decision on a PermissionRequest is, as Claude Code reads it. */
type Decision =
	| {
			readonly behavior: "allow";
			readonly updatedInput?: { readonly plan: string; readonly planFilePath?: string };
			readonly updatedPermissions?: ReadonlyArray<{
				readonly type: "setMode";
				readonly mode: string;
				readonly destination: "session";
			}>;
	  }
	| { readonly behavior: "deny"; readonly message: string };

/** A decision as the hook answers it: its JSON, which Claude Code reads as the hook's output. */
const decided = (decision: Decision): string =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

/** What plan mode is told when the person hasn't replied within the call's wait. */
export const PLAN_WAITING =
	"The plan is waiting in Loopback. Call ExitPlanMode again to keep waiting.";

/** What plan mode is told when its review was closed without the person's verdict. */
export const PLAN_CLOSED = "The plan review was closed in Loopback.";

/** What a tool call is told when the person hasn't replied within the call's wait. */
export const PERMISSION_WAITING =
	"Waiting for permission in Loopback. Make the same call again to keep waiting.";

/** What a tool call is told when the person denied it without a word. */
export const DENIED = "Denied in Loopback.";

/**
 * Why a call PreToolUse asked about goes to Claude Code's own prompt: Loopback gave no decision. It
 * is the reason of PreToolUse's `ask`, which Claude Code shows with its prompt.
 */
export const NO_DECISION_ASKS = "Loopback gave no decision, so Claude Code asks here.";

/**
 * What the person's decision on a permission prompt is: allow, deny with what the agent is told, or
 * none, which leaves the call to Claude Code's own prompt.
 */
type Permission =
	| { readonly behavior: "allow" }
	| { readonly behavior: "deny"; readonly message: string }
	| { readonly behavior: "none" };

/**
 * A permission decision as the hook on `event` answers it, the JSON Claude Code reads from it.
 *
 * - **PermissionRequest:** its `decision`, `allow` or `deny` with the message, and nothing for no
 *   decision, so its own prompt, showing already, decides.
 * - **PreToolUse:** its `permissionDecision`, `allow`, `deny` with the message as the reason, and
 *   `ask` for no decision, with the reason it asks (`NO_DECISION_ASKS`). Before Claude Code's own
 *   check nothing is showing yet: no decision there would leave the call to the check, and to auto
 *   mode's classifier, where `ask` brings up Claude Code's own prompt.
 */
const permissionOn = (event: PermissionEvent, permission: Permission): string => {
	if (event === "PreToolUse") {
		return JSON.stringify({
			hookSpecificOutput: { hookEventName: "PreToolUse", ...beforeCheck(permission) },
		});
	}

	return permission.behavior === "none" ? NO_DECISION : decided(permission);
};

/** PreToolUse's decision, and its reason where it gives one. */
const beforeCheck = (permission: Permission) => {
	switch (permission.behavior) {
		case "allow":
			return { permissionDecision: "allow" };
		case "deny":
			return { permissionDecision: "deny", permissionDecisionReason: permission.message };
		case "none":
			return { permissionDecision: "ask", permissionDecisionReason: NO_DECISION_ASKS };
	}
};

/**
 * The modes the server asks Claude Code to work in after plan mode, by setting the session's: every
 * one the person may choose. `default` is set too: left unset, the session goes back to the mode it
 * had before plan mode, which may be `acceptEdits` or bypass. `dontAsk` and `bypassPermissions` are
 * never offered: bypass can't be granted from afar.
 */
const SET_MODES: ReadonlySet<string> = new Set(["default", "acceptEdits", "auto"]);

/**
 * What a line of a plan's notes is on: what it quotes, or the agent's message, or the field of the
 * ask it names, as the plan's title or summary, or nothing.
 */
const onWhat = (thread: ReadonlyArray<Entry>, on: Anchor | TurnAnchor): string =>
	on.quote !== undefined
		? `On ${quoted(oneLine(on.quote))}: `
		: "turn" in on
			? `On your message ${quoted(oneLine(saidAt(thread, on.turn) ?? ""))}: `
			: isHeadField(on.block)
				? `On the ${on.block}: `
				: "";

/**
 * The plan the person approved, as plan mode takes it back: the version they approved, with what they
 * said of it after it under "Notes from review", their comment and then each note, and each reply in
 * words on one already made, on what it quotes.
 * An allow carries no message, so this is how their words reach the agent, which reads it as its
 * approved plan; Claude Code writes it back to the plan's file. That file is the one the waiting
 * `call` names, the one its own plan mode wrote: never a round's, which any call of `review_plan` in
 * the session may have sent, naming any file.
 */
const approvedPlan = (review: ReviewAsk, verdict: Approved, call: PlanReviewInput) => {
	const [block] = contentAt(review, verdict.version) ?? [];

	// The plan as approved: each of its diagrams as the person left it, in place of the agent's.
	const text = (verdict.diagrams ?? []).reduce(
		(plan, one) =>
			one.block === 1 && one.fence !== undefined ? withFence(plan, one.fence, one.source) : plan,
		block?.type === "markdown" ? block.text : "",
	);

	const notes = (verdict.notes ?? []).map(
		(note) => `- ${onWhat(review.thread, note.on)}${note.text}`,
	);

	const tree = foldNotes(review.thread);

	const replies = (verdict.replies ?? []).flatMap((item) => {
		const on = findNote(tree, item.note)?.on;

		return hasWords(item.text)
			? [`- ${on === undefined ? "" : onWhat(review.thread, on)}${item.text ?? ""}`]
			: [];
	});

	const comment = verdict.comment?.trim() ?? "";

	const said = [
		...(comment === "" ? [] : [comment]),
		...(notes.length + replies.length === 0 ? [] : [[...notes, ...replies].join("\n")]),
	];

	const plan =
		said.length === 0
			? text
			: `${text.trimEnd()}\n\n## Notes from review\n\n${said.join("\n\n")}\n`;

	return { plan, planFilePath: call.planFile };
};

/**
 * Whether what ended a call's wait is the terminal's close (`origin`, which only the server
 * records): Claude Code's own prompt answered first, so the call's answer reaches no one, and
 * decides nothing. An agent's close is the agent's, whatever its reason says.
 */
const closedInTerminal = (ask: Ask, delivery: Delivery): boolean => {
	const entry = ask.thread[delivery.seq - 1];

	return entry?.author === "agent" && entry.closed !== undefined && entry.origin === "terminal";
};

/**
 * What a try of a prompt the plugin names is told while the person hasn't decided: to try again. The
 * plugin reads it, and never hands it to Claude Code.
 */
export const STILL_WAITING = JSON.stringify({ v: 1, waiting: true });

/**
 * The longest one try of a prompt the plugin names waits: 100 s. Claude Code moves a call into the
 * background at two minutes, so the plugin is told to try again before then.
 */
export const TRY_MS = 100_000;

/** A call's wait, cut to a try's (`TRY_MS`) when the call names its prompt. */
export const tryOf = (wait: Wait, promptId: string | undefined): Wait =>
	promptId === undefined ? wait : { ...wait, budgetMs: Math.min(wait.budgetMs, TRY_MS) };

/**
 * What plan mode's hook is answered for its review `ask`, from what ended the wait of its `call`:
 * the person's reply, the agent's close (a reply of `null`), or no reply within the wait (`null`).
 *
 * - **Approved:** allow, with the approved plan and its notes as `updatedInput`, its file the one
 *   the call names, and the mode they chose, if they chose one, set for the session. None chosen
 *   sets none.
 * - **Changes requested, or asked back:** deny, with what the agent is told of it as the message, so
 *   it revises the plan, or answers with `update_ask`, and calls ExitPlanMode again.
 * - **Dismissed:** no decision, so Claude Code's own prompt shows.
 * - **Closed by an agent, or expired:** deny, saying it was closed.
 * - **Closed as answered in the terminal:** no decision: Claude Code's own prompt decided already.
 * - **No reply within the wait:** deny, saying the plan is waiting and calling again keeps waiting.
 */
export const planAnswer = (ask: Ask, delivery: Delivery | null, call: PlanReviewInput): string => {
	if (delivery === null) {
		return decided({ behavior: "deny", message: PLAN_WAITING });
	}

	const { reply } = delivery;

	if (reply === null) {
		return closedInTerminal(ask, delivery)
			? NO_DECISION
			: decided({ behavior: "deny", message: PLAN_CLOSED });
	}

	switch (reply.outcome) {
		case "approved": {
			if (ask.kind !== "review") {
				return NO_DECISION;
			}

			const mode = reply.mode;
			const updatedInput = approvedPlan(ask, reply, call);

			return decided(
				mode === undefined || !SET_MODES.has(mode)
					? { behavior: "allow", updatedInput }
					: {
							behavior: "allow",
							updatedInput,
							updatedPermissions: [{ type: "setMode", mode, destination: "session" }],
						},
			);
		}

		case "changes_requested":
		case "follow_up":
			return decided({ behavior: "deny", message: describeReply(ask, delivery.seq) });
		default:
			return NO_DECISION;
	}
};

/**
 * What the permission hook on `event` is answered for its question `ask`, from what ended the
 * call's wait, in that event's shape (`permissionOn`).
 *
 * - **Allow:** allow. Only the Allow choice allows: words alone never do.
 * - **Deny, or words without Allow:** deny, with their words as the message, or `DENIED`.
 * - **Asked back:** deny, with the question and how to answer it, so the agent answers with
 *   `update_ask` and makes the call again.
 * - **Dismissed, closed by an agent, expired, or closed as answered in the terminal:** no decision,
 *   so Claude Code's own prompt shows, or has decided already.
 * - **No reply within the wait:** on PermissionRequest, deny, saying it is waiting and the same call
 *   again keeps waiting. A call on PreToolUse never waits (`Agent.askPermission`): it is handed off
 *   before a decision (`handOff`); were it ever answered so, it would be no decision, as every other.
 */
export const permissionAnswer = (
	ask: Ask,
	delivery: Delivery | null,
	event: PermissionEvent = "PermissionRequest",
	client: PermissionClient = "claude-code",
): string => {
	const permission = permissionOf(ask, delivery, event);

	return client === "codex" && permission.behavior === "none"
		? CODEX_NO_DECISION
		: permissionOn(event, permission);
};

/** The plugin whose hook asks (`PermissionInput.client`), Claude Code's when it names none. */
export type PermissionClient = "claude-code" | "codex";

/**
 * What Codex's hook reads as no decision: exactly `{}`, which leaves the call to Codex's own prompt.
 * Anything else it can't read fails the hook, which then shows that prompt too, but says it failed.
 */
export const CODEX_NO_DECISION = "{}";

/** What the terminal can decide in the box beside a held permission call (`elicitationAnswered`). */
export type TerminalDecision = "allow" | "deny" | "cancel";

/**
 * The terminal's decision in the box beside a held permission call, as the hook on `event` reads it:
 * Allow allows; Deny, and Cancel or Esc, deny, in plain words, which Codex shows. Cancel is a deny so
 * that nothing runs by accident: Codex's own prompt, which would come next, offers to run it first.
 */
export const terminalAnswer = (
	decision: TerminalDecision,
	event: PermissionEvent = "PermissionRequest",
): string =>
	permissionOn(
		event,
		decision === "allow"
			? { behavior: "allow" }
			: {
					behavior: "deny",
					message: decision === "deny" ? "Denied in the terminal." : "Cancelled in the terminal.",
				},
	);

/**
 * What a call on PreToolUse is told at once while the person hasn't decided on its prompt `ask`:
 * PreToolUse's deny, its reason naming the prompt, and telling the agent to wait for their answer with
 * Loopback's `read_ask`, then to make the same call again, which takes their decision
 * (`permissionAnswer`). Claude Code gives the hook a few seconds, so the call never waits for the
 * person: the agent does, in `read_ask`, which waits on the prompt and never takes their decision. A
 * deny, not `ask`, which would put the call to Claude Code's own prompt as well.
 */
export const handOff = (ask: Pick<Ask, "id">): string =>
	permissionOn("PreToolUse", {
		behavior: "deny",
		message: `This command reaches outside the machine, so Loopback put it to the person (ask ${ask.id}). Wait for their answer with Loopback's read_ask tool, askId "${ask.id}": it answers when they decide. Then make the same call again.`,
	});

/** The person's decision on a permission prompt, from what ended the call's wait on `event`. */
const permissionOf = (ask: Ask, delivery: Delivery | null, event: PermissionEvent): Permission => {
	if (delivery === null) {
		return event === "PreToolUse"
			? { behavior: "none" }
			: { behavior: "deny", message: PERMISSION_WAITING };
	}

	const { reply } = delivery;

	if (reply === null) {
		return { behavior: "none" };
	}

	switch (reply.outcome) {
		case "answered": {
			if (allowsCall(reply)) {
				return { behavior: "allow" };
			}

			const [answer] = reply.answers;

			const words = [answer?.text, reply.comment]
				.flatMap((said) => (said === undefined || !hasWords(said) ? [] : [said.trim()]))
				.join("\n\n");

			return { behavior: "deny", message: words === "" ? DENIED : words };
		}

		case "follow_up": {
			const entry = ask.thread[delivery.seq - 1];

			return {
				behavior: "deny",
				message: [
					// A question back on a permission prompt, a question, has words: it takes no notes
					// (`notesRefused`), so none says it in notes alone.
					askedBack(ask, entry?.author === "human" ? entry.by : undefined, reply.question ?? ""),
					`Next: update_ask (askId "${ask.id}") with your answer in message, then make the same call again for their decision.`,
				].join("\n"),
			};
		}

		default:
			return { behavior: "none" };
	}
};

/**
 * What the agent is told when its `update_ask` hands a hook's ask back to the person: the move is
 * made, and their decision comes back through the hook, when the agent makes the call it holds again.
 */
export const answerSent = (ask: Ask, hook: Hook): string =>
	`Sent your answer on ${named(ask)}. Next: ${
		hook === "plan" ? "call ExitPlanMode again" : "make the same call again"
	} for their decision.`;
