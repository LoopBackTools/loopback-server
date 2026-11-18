import {
	type Answered,
	type Ask,
	type BriefingAsk,
	findPoint,
	foldBriefing,
	hasWords,
	type Responded,
} from "@loopbacktools/contract";

/**
 * What agents are told, as docs/agent-tools.md ("What the agent sees") sets it out: one header line
 * saying what happened, the kind of ask, its title and its id; then only what is new since the
 * agent's last move; then one `Next:` line when a move is owed, naming the tool and the ask. The
 * person's words are quoted as they wrote them, and nothing the agent sent is repeated.
 *
 * Every edge passes these on as they are, so an agent hears the same through any of them: as the
 * whole of a tool's result over MCP, and as `AgentReply`'s `message` over HTTP.
 */

/** The tools an agent waits through, named in what it is told to call next. */
export type Tool =
	| "ask_question"
	| "request_review"
	| "send_briefing"
	| "answer_follow_up"
	| "answer_briefing";

/** What a background task says while it waits. */
export const WAITING_FOR_THE_PERSON = "Waiting for the person to reply in Loopback.";

/**
 * `text` if it is at most `max` characters, and otherwise its first `head` and last `tail` with "…"
 * between. Characters are code points, so a cut never splits a surrogate pair.
 */
export const shorten = (text: string, max: number, head: number, tail: number): string => {
	const characters = Array.from(text);
	if (characters.length <= max) return text;
	return `${characters.slice(0, head).join("")}…${characters.slice(characters.length - tail).join("")}`;
};

/** A quote of the agent's own words, in quotation marks: shortened once it is over 80 characters. */
const quoted = (text: string): string => `"${shorten(text, 80, 40, 30)}"`;

/**
 * An ask as a header line names it: its kind, its title quoted on one line, and its id. A question's
 * title is the question itself.
 */
const named = (ask: Ask): string => {
	const title = ask.kind === "question" ? ask.prompt.question : ask.prompt.title;
	return `${ask.kind} ${quoted(title.replace(/\s+/g, " ").trim())} (${ask.id})`;
};

/** "2", "2 and 3", "1, 2 and 3". */
const listed = (items: readonly string[]): string =>
	items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * An answer to a question: the choices picked, then their words. A question is named by its number,
 * as a question with no header is, and an ask holds one question.
 */
const answerOf = (reply: Answered): string => {
	const chose = reply.selected.map((label) => `"${label}"`).join(", ");
	return [
		chose === "" ? "Question 1" : `Question 1: ${chose}`,
		...(hasWords(reply.text) ? [`They wrote: "${reply.text}"`] : []),
	].join(". ");
};

/**
 * Replies on a briefing's points, each named with its title, and the points owed an answer. The
 * briefing is read as it stood once this reply landed: the thread up to and including entry `seq`.
 */
const respondedOn = (briefing: BriefingAsk, seq: number, reply: Responded): string => {
	const tree = foldBriefing(briefing.prompt, briefing.thread.slice(0, seq));
	const point = (id: string) => {
		const title = findPoint(tree, id)?.title;
		return title === undefined ? `Point ${id}` : `Point ${id} ${quoted(title)}`;
	};
	const lines = reply.points.map((item) => {
		// As the fold reads it: words on or beneath a point resolved in the same reply are closing
		// words, and its record of this turn on the point says so.
		const turn = findPoint(tree, item.point)?.turns.at(-1);
		const resolved = turn?.author === "human" ? turn.resolved : item.resolved === true;
		const which = point(item.point);
		const words = hasWords(item.text) ? item.text : undefined;
		if (!resolved) return words === undefined ? which : `${which}: ${words}`;
		return words === undefined ? `${which}: resolved` : `${which} (resolved): ${words}`;
	});
	if (tree.resolved) return [`Resolved: ${named(briefing)}.`, ...lines].join("\n");
	const owed = tree.owed.length === 1 ? "point" : "points";
	return [
		`Replied: ${named(briefing)}.`,
		...lines,
		...(tree.owed.length === 0
			? []
			: [
					`Next: answer_briefing (askId "${briefing.id}") with an answer on ${owed} ${listed(tree.owed)}.`,
				]),
	].join("\n");
};

/**
 * What the person's reply at thread entry `seq` says, for the agent. The ask is read as it stood when
 * the reply landed, so the same reply reads the same, byte for byte, however often it is asked for.
 *
 * Every review is in its first round: a revision is a review of its own.
 */
export const describeReply = (ask: Ask, seq: number): string => {
	const entry = ask.thread[seq - 1];
	if (entry?.author !== "human") {
		throw new Error(`Entry ${seq} of ask ${ask.id} is not a reply from the person.`);
	}
	const { reply } = entry;
	switch (reply.outcome) {
		case "answered":
			return `Answered: ${named(ask)}.\n${answerOf(reply)}`;
		case "approved":
			return [
				`Approved: ${named(ask)}, round 1.`,
				...(reply.note === undefined ? [] : [`Comment: ${reply.note}`]),
			].join("\n");
		case "changes_requested":
			return [
				`Changes requested: ${named(ask)}, round 1.`,
				`Comment: ${reply.feedback}`,
				`Next: request_review (revises "${ask.id}") with the next round.`,
			].join("\n");
		case "follow_up":
			return [
				`They asked back on ${named(ask)}: ${reply.question}`,
				`Next: answer_follow_up (askId "${ask.id}") with your answer.`,
			].join("\n");
		case "dismissed":
			return `Dismissed: ${named(ask)}. Carry on with your best judgement, or ask differently.`;
		case "responded":
			if (ask.kind !== "briefing") {
				throw new Error(
					`Ask ${ask.id} is a ${ask.kind}, and holds replies on a briefing's points.`,
				);
			}
			return respondedOn(ask, seq, reply);
	}
};

/**
 * What a call that waited its whole budget answers: no reply yet, and how to keep waiting. Calling
 * the same tool again with the same arguments rejoins the ask.
 */
export const noReplyYet = (tool: Tool, ask: Ask): string =>
	[
		`No reply yet: ${named(ask)}.`,
		`Next: ${tool} again with the same arguments, to keep waiting. It rejoins this ask.`,
	].join("\n");
