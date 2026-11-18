import {
	type Answered,
	type Ask,
	type BriefingAsk,
	findPoint,
	foldBriefing,
	hasWords,
	type QuestionAsk,
	questionKey,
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
	| "update_ask"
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

/** "2", "2 and 3", "1, 2 and 3". */
const listed = (items: readonly string[]): string =>
	items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * An ask's title. A question ask's is its questions' headers, as given, as a list ("Database and
 * Region"), leaving out a question with none; with no header at all, it is the first question.
 */
const titleOf = (ask: Ask): string => {
	if (ask.kind !== "question") return ask.prompt.title;
	const { questions } = ask.prompt;
	const headers = questions.flatMap((question) =>
		question.header === undefined ? [] : [question.header],
	);
	return headers.length > 0 ? listed(headers) : (questions[0]?.question ?? "");
};

/** An ask as a header line names it: its kind, its title quoted on one line, and its id. */
const named = (ask: Ask): string =>
	`${ask.kind} ${quoted(titleOf(ask).replace(/\s+/g, " ").trim())} (${ask.id})`;

/**
 * The answers to a question ask, one line for each question, in the order the ask asks them: the
 * question's header, or "Question" and its number when it has none; the choices picked, the one the
 * agent recommended marked; then their words. Then their comment on the whole, if they made one.
 */
const answersOf = (ask: QuestionAsk, reply: Answered): string[] => {
	const { questions } = ask.prompt;
	const keys = questions.map(questionKey);
	const order = (key: string) => {
		const index = keys.indexOf(key);
		return index === -1 ? keys.length : index;
	};
	const lines = reply.answers
		.toSorted((a, b) => order(a.question) - order(b.question))
		.map((answer) => {
			const index = keys.indexOf(answer.question);
			const question = questions[index];
			const name = question?.header ?? `Question ${index === -1 ? answer.question : index + 1}`;
			const chose = answer.selected
				.map((label) =>
					label === question?.recommended ? `"${label}" (your recommendation)` : `"${label}"`,
				)
				.join(", ");
			return [
				chose === "" ? name : `${name}: ${chose}`,
				...(hasWords(answer.text) ? [`They wrote: "${answer.text}"`] : []),
			].join(". ");
		});
	return [...lines, ...(hasWords(reply.comment) ? [`Comment: ${reply.comment}`] : [])];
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

/** What the agent is told when its wait ends because it closed the ask itself. */
export const YOU_CLOSED_IT = "You closed it.";

/**
 * The ask as it stood when thread entry `seq` landed: at the version it was at then, showing what
 * it showed then. A move that changed it since keeps the version it replaced in its entry.
 */
const asItStood = (ask: Ask, seq: number): Ask => {
	for (const entry of ask.thread.slice(seq)) {
		if (entry.author !== "agent" || entry.replaced === undefined) continue;
		const { replaced } = entry;
		if (ask.kind === "question" && replaced.kind === "question") {
			return { ...ask, version: replaced.version, prompt: replaced.prompt };
		}
		if (ask.kind === "review" && replaced.kind === "review") {
			return { ...ask, version: replaced.version, prompt: replaced.prompt };
		}
		throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds a ${replaced.kind}'s version.`);
	}
	return ask;
};

/** What the agent may change in the same call as its answer to what the person asked back. */
const changeable = (ask: Ask): string => (ask.kind === "question" ? "the options" : "the content");

/**
 * What ended the agent's wait at thread entry `seq`, for the agent: the person's reply, or the
 * agent's own close of the ask. The ask is read as it stood when the reply landed, at the version it
 * was at then, so the same reply reads the same, byte for byte, however often it is asked for, and
 * however the ask was changed since.
 *
 * Every review is in its first round: a revision is a review of its own.
 */
export const describeReply = (asked: Ask, seq: number): string => {
	const entry = asked.thread[seq - 1];
	if (entry?.author === "agent" && entry.closed !== undefined) return YOU_CLOSED_IT;
	if (entry?.author !== "human") {
		throw new Error(`Entry ${seq} of ask ${asked.id} is not a reply from the person.`);
	}
	const ask = asItStood(asked, seq);
	const { reply } = entry;
	switch (reply.outcome) {
		case "answered":
			if (ask.kind !== "question") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds answers to questions.`);
			}
			return [`Answered: ${named(ask)}.`, ...answersOf(ask, reply)].join("\n");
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
				`Next: update_ask (askId "${ask.id}") with your answer in message. You can change ${changeable(ask)} in the same call.`,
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

/** That a move on the person's move leaves it theirs, and where their reply still reaches the agent. */
const STILL_COMING = "Still their move: their reply reaches you where you're already waiting.";

/**
 * What the agent's move on the person's move at thread entry `turn` did, for the agent, in one
 * line: the version a change made, or the message it sent, and that the person's reply still comes
 * as it would have. Read from the move as recorded, so a retry of it reads the same.
 */
export const describeChange = (ask: Ask, turn: number): string => {
	const entry = ask.thread[turn - 1];
	if (entry?.author !== "agent") {
		throw new Error(`Entry ${turn} of ask ${ask.id} is not the agent's move.`);
	}
	const did =
		entry.replaced !== undefined
			? `Changed ${named(ask)}, now version ${entry.replaced.version + 1}.`
			: entry.message !== undefined
				? `Sent your message on ${named(ask)}.`
				: `Changed ${named(ask)}.`;
	return `${did} ${STILL_COMING}`;
};

/** What the agent is told when it closes an ask. */
export const describeClose = (ask: Ask): string => `Closed ${named(ask)}.`;

/**
 * What a call that waited its whole budget answers: no reply yet, and how to keep waiting. Calling
 * the same tool again with the same arguments rejoins the ask.
 */
export const noReplyYet = (tool: Tool, ask: Ask): string =>
	[
		`No reply yet: ${named(ask)}.`,
		`Next: ${tool} again with the same arguments, to keep waiting. It rejoins this ask.`,
	].join("\n");
