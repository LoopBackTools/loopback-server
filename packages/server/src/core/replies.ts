import {
	type ActionAsk,
	type Anchor,
	type Answered,
	type Approved,
	type Ask,
	type Block,
	type CantDo,
	type ChangesRequested,
	type Done,
	findNote,
	firstLine,
	foldNotes,
	hasWords,
	listNotes,
	noteId,
	type QuestionAsk,
	questionKey,
	regionAt,
	type ReviewAsk,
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
export type Tool = "ask_question" | "request_review" | "request_action" | "update_ask";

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
 * Region"), leaving out a question with none; with no header at all, it is the first question. A
 * review's, an action's and an update's is its own `title`.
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

/** "1 note", "3 notes", "1 reply". */
const counted = (count: number, one: string, many: string): string =>
	`${count} ${count === 1 ? one : many}`;

/** A fraction of a width or a height, as a whole percentage: "32%". */
const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`;

/** Seconds into a video as a clock reads them: "0:42", "1:05:09". */
const clock = (seconds: number): string => {
	const whole = Math.floor(seconds);
	const [hours, minutes, rest] = [
		Math.floor(whole / 3600),
		Math.floor(whole / 60) % 60,
		whole % 60,
	];
	const ss = String(rest).padStart(2, "0");
	return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${ss}` : `${minutes}:${ss}`;
};

/** A line of code as a note names it: trimmed, and no more than its first 60 characters. */
const codeLine = (line: string): string => Array.from(line.trim()).slice(0, 60).join("");

/**
 * Where a note is, as the agent would cite it (docs/agent-tools.md, "What the agent sees"): a quote
 * after the block's file when it has one, a file's lines counted from the block's startLine with the
 * first of them, a diff's new lines or its removed ones, a region by its label and id (the smallest
 * holding a spot on an image, when the spot names none), a spot by how far across and down it is, a
 * diagram's node, or a moment of a video. `content` is what the version the note is on shows.
 */
const placeOf = (content: readonly Block[], on: Anchor): string => {
	const block = content[on.block - 1];
	if (block === undefined) return `on block ${on.block}`;
	const numbered = `${block.type} ${on.block}`;
	const file =
		block.type === "image" || block.type === "video" || block.type === "diagram"
			? undefined
			: block.filename;
	const spot =
		on.point === undefined ? "" : `${percent(on.point.x)} across, ${percent(on.point.y)} down`;
	if (on.quote !== undefined) {
		// A selection across lines is quoted on one, as the agent's line for the note is one.
		const quote = on.quote.replace(/\s+/g, " ").trim();
		return `on ${file === undefined ? "" : `${file} `}${quoted(quote)}`;
	}
	if (on.lines !== undefined && (block.type === "code" || block.type === "diff")) {
		const { start, end } = on.lines;
		const span = start === end ? `${start}` : `${start}-${end}`;
		const lines = start === end ? "line" : "lines";
		const first = firstLine(block, on.lines);
		const code = first === undefined ? "" : ` \`${codeLine(first)}\``;
		if (block.type === "diff" && on.lines.side === "old") {
			return `on ${file ?? numbered}, removed ${lines} ${span}${code}`;
		}
		return `${file === undefined ? `on ${numbered}, ${lines} ${span}` : `on ${file}:${span}`}${code}`;
	}
	if (block.type === "diagram" && on.region !== undefined) {
		return `on ${numbered}, node ${quoted(on.region)}`;
	}
	if (block.type === "image") {
		const region =
			on.region !== undefined
				? block.regions?.find((each) => each.id === on.region)
				: on.point === undefined
					? undefined
					: regionAt(block, on.point);
		if (region !== undefined) return `on ${quoted(region.label)} (${region.id})`;
		if (on.point !== undefined) return `on ${numbered} at ${spot}`;
	}
	if (block.type === "video") {
		if (on.time !== undefined) {
			return `at ${clock(on.time)} in ${numbered}${spot === "" ? "" : `, ${spot}`}`;
		}
		if (on.point !== undefined) return `on ${numbered} at ${spot}`;
	}
	return `on ${file ?? numbered}`;
};

/**
 * What a review showed at its version `version`: what it shows now, at its latest, or what a move
 * since replaced.
 */
const contentAt = (review: ReviewAsk, version: number): readonly Block[] => {
	for (const entry of review.thread) {
		if (entry.author !== "agent" || entry.replaced?.kind !== "review") continue;
		if (entry.replaced.version === version) return entry.replaced.prompt.content;
	}
	return review.prompt.content;
};

/**
 * A verdict on a review, landed as thread entry `seq`: its round, and only what is new in it, each
 * line by its note's number: each new note where it is, on the version the verdict named, and each
 * reply on a note already made, as what it answers. Then the person's comment, and, after a request
 * for changes, the move owed: the next round when they commented or left nothing to settle, and a
 * move on every note with the agent.
 */
const verdictOn = (
	review: ReviewAsk,
	seq: number,
	verdict: Approved | ChangesRequested,
): string => {
	const before = foldNotes(review.thread.slice(0, seq - 1));
	const content = contentAt(review, verdict.version);
	const made = verdict.notes ?? [];
	const replies = verdict.outcome === "changes_requested" ? (verdict.replies ?? []) : [];
	const lines: (readonly [order: number, line: string])[] = made.map((note, index) => {
		const order = before.notes.length + index;
		return [order, `${noteId(order)} ${placeOf(content, note.on)}: ${note.text}`] as const;
	});
	for (const item of replies) {
		const note = findNote(before, item.note);
		const order = note === undefined ? Infinity : before.notes.indexOf(note);
		const last = note?.turns.at(-1);
		const line = !hasWords(item.text)
			? `${item.note}, resolved.`
			: last?.author === "agent" && !last.done
				? `${item.note}, on your reply: ${item.text}`
				: note?.state === "done" && item.resolved !== true
					? `${item.note}, reopened: ${item.text}`
					: `${item.note}: ${item.text}`;
		lines.push([order, line]);
	}
	const earlier = before.notes.length > 0;
	const counts = [
		...(made.length === 0
			? []
			: [counted(made.length, earlier ? "new note" : "note", earlier ? "new notes" : "notes")]),
		...(replies.length === 0 ? [] : [counted(replies.length, "reply", "replies")]),
	];
	const said = verdict.outcome === "approved" ? "Approved" : "Changes requested";
	const listing = counts.length === 0 ? "" : ` ${counts.join(", ")}:`;
	const text = [
		`${said}: ${named(review)}, round ${verdict.version}.${listing}`,
		...lines.toSorted(([a], [b]) => a - b).map(([, line]) => line),
		...(hasWords(verdict.comment) ? [`Comment: ${verdict.comment}`] : []),
	];
	if (verdict.outcome === "approved") return text.join("\n");
	const { owed } = foldNotes(review.thread.slice(0, seq));
	const round = hasWords(verdict.comment) || owed.length === 0;
	const owes = owed.length === 0 ? "" : `done or a reply on ${listNotes(owed)}`;
	const move = round
		? ` with the next round${owes === "" ? "" : `, and ${owes}`}`
		: `, with ${owes}`;
	return [...text, `Next: update_ask (askId "${review.id}")${move}.`].join("\n");
};

/**
 * The person on an action: done, with their note quoted when it says something; or can't, with why,
 * quoted, and the move owed: another way, or a close.
 */
const outcomeOf = (action: ActionAsk, reply: Done | CantDo): string => {
	if (reply.outcome === "done") {
		const note = hasWords(reply.note) ? ` They wrote: "${reply.note}".` : "";
		return `Done: ${named(action)}.${note}`;
	}
	return [
		`Can't: ${named(action)}. They wrote: "${reply.reason}".`,
		`Next: update_ask (askId "${action.id}") with another way, or close_ask.`,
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
		if (ask.kind === "action" && replaced.kind === "action") {
			return { ...ask, version: replaced.version, prompt: replaced.prompt };
		}
		if (ask.kind === "update" && replaced.kind === "update") {
			return { ...ask, version: replaced.version, prompt: replaced.prompt };
		}
		throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds a ${replaced.kind}'s version.`);
	}
	return ask;
};

/**
 * What the agent may change in the same call as its answer to what the person asked back. Nothing is
 * asked back on an update, which takes no follow-up; were one there, its body is what would change.
 */
const changeable = (ask: Ask): string => {
	switch (ask.kind) {
		case "question":
			return "the options";
		case "review":
			return "the content";
		case "action":
			return "the steps";
		case "update":
			return "the body";
	}
};

/**
 * What ended the agent's wait at thread entry `seq`, for the agent: the person's reply, or the
 * agent's own close of the ask. The ask is read as it stood when the reply landed, at the version it
 * was at then, so the same reply reads the same, byte for byte, however often it is asked for, and
 * however the ask was changed since. A review's versions are its rounds.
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
		case "changes_requested":
			if (ask.kind !== "review") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds a verdict on a review.`);
			}
			return verdictOn(ask, seq, reply);
		case "done":
		case "cant_do":
			if (ask.kind !== "action") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds a reply on an action.`);
			}
			return outcomeOf(ask, reply);
		case "read":
			if (ask.kind !== "update") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds the reading of an update.`);
			}
			return `Read: ${named(ask)}.`;
		case "follow_up":
			return [
				`They asked back on ${named(ask)}: ${reply.question}`,
				`Next: update_ask (askId "${ask.id}") with your answer in message. You can change ${changeable(ask)} in the same call.`,
			].join("\n");
		case "dismissed":
			return `Dismissed: ${named(ask)}. Carry on with your best judgement, or ask differently.`;
	}
};

/** That a move on the person's move leaves it theirs, and where their reply still reaches the agent. */
const STILL_COMING = "Still their move: their reply reaches you where you're already waiting.";

/** That nothing comes back from an update, however it is changed: its reading reaches no agent. */
const NOTHING_COMES_BACK = "Nothing comes back.";

/**
 * What the agent's move on the person's move at thread entry `turn` did, for the agent, in one
 * line: the version a change made, the message it sent, or the notes it moved on, and that the
 * person's reply still comes as it would have, or, on an update, that nothing comes back. Read from
 * the move as recorded, so a retry of it reads the same, even once the update has been read.
 */
export const describeChange = (ask: Ask, turn: number): string => {
	const entry = ask.thread[turn - 1];
	if (entry?.author !== "agent") {
		throw new Error(`Entry ${turn} of ask ${ask.id} is not the agent's move.`);
	}
	const moved = (entry.notes ?? []).map((move) => move.id);
	const did =
		entry.replaced !== undefined
			? `Changed ${named(ask)}, now version ${entry.replaced.version + 1}.`
			: entry.message !== undefined
				? `Sent your message on ${named(ask)}.`
				: moved.length > 0
					? `Moved on ${moved.length === 1 ? "note" : "notes"} ${listNotes(moved)} of ${named(ask)}.`
					: `Changed ${named(ask)}.`;
	return `${did} ${ask.kind === "update" ? NOTHING_COMES_BACK : STILL_COMING}`;
};

/** What the agent is told when it closes an ask. */
export const describeClose = (ask: Ask): string => `Closed ${named(ask)}.`;

/** What the agent is told when it sends an update, or a retried call rejoins the one it sent. */
export const describeSent = (ask: Ask): string => `Sent: ${named(ask)}.`;

/**
 * What a call that waited its whole budget answers: no reply yet, and how to keep waiting. Calling
 * the same tool again with the same arguments rejoins the ask.
 */
export const noReplyYet = (tool: Tool, ask: Ask): string =>
	[
		`No reply yet: ${named(ask)}.`,
		`Next: ${tool} again with the same arguments, to keep waiting. It rejoins this ask.`,
	].join("\n");
