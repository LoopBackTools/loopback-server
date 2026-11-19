import { upgradeQuestionInput, upgradeReply } from "@loopbacktools/contract";
import { ReplyInvalid } from "../domain/errors.ts";
import type { SpaceFailure } from "./rpc.ts";

/**
 * A space operation's arguments, as a Worker on revision `revision` passed them, upgraded to this
 * revision before they are read: the question it opens, or the reply it records. For a while after a
 * deploy a Worker still on older code can call a space already on newer code, which carries on. Code
 * from before callers named their revision is revision 1. Stored rows are upgraded where the store
 * reads them. See docs/versioned-messages.md, "Worker → space".
 */
export const upgradeArguments = (
	method: string,
	args: readonly unknown[],
	revision: number,
): readonly unknown[] => {
	switch (method) {
		case "open": {
			const [request, ...rest] = args;
			const question =
				typeof request === "object" &&
				request !== null &&
				"kind" in request &&
				request.kind === "question" &&
				"input" in request;
			if (!question) return args;
			const input = upgradeQuestionInput(request.input, revision);
			return input === request.input ? args : [{ ...request, input }, ...rest];
		}
		case "reply": {
			const [askId, reply, ...rest] = args;
			return [askId, upgradeReply(reply, revision), ...rest];
		}
		default:
			return args;
	}
};

/** Why a briefing still open at the upgrade closed, as the agent's close in its thread says. */
export const BRIEFING_CLOSED = "Closed by the upgrade: briefings are reviews now.";

/** The revision whose agent's close a briefing's thread is given: the first with `closed`. */
const CLOSES = 4;

/**
 * Closes in storage every briefing a space kept open, as closed when it was last updated, in two
 * statements run in order. Revision 4 reads a briefing as a closed review at its `updatedAt`
 * (`upgradeAsk`), and lists open and closed asks by what their rows say, their place in the inbox's
 * order (`state` and `sort_at`) included, so the row says so too: the lists then agree with a read,
 * and a briefing open at the deploy is listed among the closed. Its thread first gains the agent's
 * close, `BRIEFING_CLOSED`, at that moment, as a review closed by its agent ends: the close
 * settles every note on it (`foldNotes`), so none is left open, or owed by the agent, on a review
 * nothing can reply to or move on any more. A reply in it the agent never took stays its to take.
 * Run once, as a migration, and safe to run again, as nothing is still open then; the row keeps
 * the revision that wrote it, so it is still read as one.
 */
export const CLOSE_ASKS_READ_AS_CLOSED: readonly (readonly [string, readonly unknown[]])[] = [
	[
		`
		INSERT INTO entries (ask_id, seq, author, body, revision)
		SELECT id,
			(SELECT COALESCE(MAX(seq), 0) + 1 FROM entries WHERE entries.ask_id = asks.id),
			'agent',
			json_object('author', 'agent', 'closed', ?, 'at', updated_at),
			?
		FROM asks
		WHERE kind = 'briefing' AND status != 'closed'
	`,
		[BRIEFING_CLOSED, CLOSES],
	],
	[
		`
		UPDATE asks
		SET status = 'closed', closed_at = updated_at, state = 1,
			sort_at = CAST(ROUND((julianday(updated_at) - 2440587.5) * 86400000) AS INTEGER)
		WHERE kind = 'briefing' AND status != 'closed'
	`,
		[],
	],
];

/** The revision whose Workers know `AskChanged`: the first with versions. */
const VERSIONS = 4;

/**
 * Why an answer or a verdict on a version since changed is refused, to a Worker from before
 * versions, whatever kind of ask it was.
 */
export const ASK_CHANGED = "It changed while you were answering; reload.";

/** The revision whose Workers know `ReplyTooLarge`: the first whose replies are bounded. */
const BOUNDED_REPLIES = 4;

/**
 * An operation's failure, as a Worker on revision `revision` can read it. A Worker from before
 * versions can't decode `AskChanged`, so an answer or a verdict it passed on to a version the agent
 * has since changed is refused as a reply that doesn't fit, which it can, and its inbox shows the
 * reason. Nor can it decode `ReplyTooLarge`, so a reply too large to keep is refused the same way,
 * with its own reason.
 */
export const downgradeFailure = (failure: SpaceFailure, revision: number): SpaceFailure => {
	if (revision < VERSIONS && failure._tag === "AskChanged") {
		return new ReplyInvalid({ reason: ASK_CHANGED });
	}
	if (revision < BOUNDED_REPLIES && failure._tag === "ReplyTooLarge") {
		return new ReplyInvalid({ reason: failure.reason });
	}
	return failure;
};
