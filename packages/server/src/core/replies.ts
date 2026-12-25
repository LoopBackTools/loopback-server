import {
	contentAt,
	diagramEdits,
	diagramPositions,
	diagramText,
	findNote,
	firstLine,
	foldNotes,
	hasWords,
	isHeadField,
	listNotes,
	mermaidFences,
	namesNode,
	notedBy,
	noteId,
	questionKey,
	regionAt,
	saidAt,
} from "@loopbacktools/contract";
import type {
	ActionAsk,
	Actor,
	Anchor,
	Answered,
	Approved,
	Ask,
	Block,
	CantDo,
	ChangesRequested,
	DiagramEdits,
	Done,
	EditedDiagram,
	Entry,
	FollowUp,
	Noted,
	NoteNode,
	QuestionAsk,
	Read,
	Reply,
	ReviewAsk,
	TurnAnchor,
	UpdateAsk,
} from "@loopbacktools/contract";
import { AGENT_GONE, diagramsIn } from "./domain/ask.ts";
import type { Hook, Working } from "./domain/ask.ts";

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

	if (characters.length <= max) {
		return text;
	}

	return `${characters.slice(0, head).join("")}…${characters.slice(characters.length - tail).join("")}`;
};

/** A quote of the agent's own words, in quotation marks: shortened once it is over 80 characters. */
export const quoted = (text: string): string => `"${shorten(text, 80, 40, 30)}"`;

/** "2", "2 and 3", "1, 2 and 3". */
const listed = (items: ReadonlyArray<string>): string =>
	items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * An ask's title. A question ask's is its questions' headers, as given, as a list ("Database and
 * Region"), leaving out a question with none; with no header at all, it is the first question. A
 * review's, an action's and an update's is its own `title`.
 */
const titleOf = (ask: Ask): string => {
	if (ask.kind !== "question") {
		return ask.prompt.title;
	}

	const { questions } = ask.prompt;

	const headers = questions.flatMap((question) =>
		question.header === undefined ? [] : [question.header],
	);

	return headers.length > 0 ? listed(headers) : (questions[0]?.question ?? "");
};

/**
 * Text on one line: every run of whitespace, line breaks among them, one space. U+0085, which a
 * reader may split lines at (`LINE_BREAK`), is one too, though JavaScript's `\s` leaves it out.
 */
export const oneLine = (text: string): string => text.replaceAll(/[\s\u0085]+/gu, " ").trim();

/** Every way a line of text can end, as a reader splits lines: whatever the person typed. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/gu;

/**
 * What a person wrote, as the agent's message quotes it: each of its lines after the first opens
 * with `> `, so none of theirs can start a line of the message. The message's own lines, its header
 * and the `Next:` move owed, are the server's, and someone who can write in the thread, whoever the
 * ask was shared with, can't add one that reads as either.
 */
const theirWords = (text: string): string => text.replaceAll(LINE_BREAK, "\n> ");

/** An ask's title, quoted on one line, shortened as a quote is. */
const titled = (ask: Ask): string => quoted(oneLine(titleOf(ask)));

/** An ask as a header line names it: its kind, its title quoted on one line, and its id. */
export const named = (ask: Ask): string => `${ask.kind} ${titled(ask)} (${ask.id})`;

/**
 * A person as the agent is told of them: as their gate names them, or by their id if it doesn't, on
 * one line, so no name breaks a line of what the agent reads.
 */
const nameOf = (actor: Actor): string => oneLine(actor.name ?? actor.id);

/**
 * A name someone chose, quoted as a quote is, shortened past 80 characters, but escaped as JSON
 * escapes a string, so no `"` or `\` in it closes its quote early and has the rest of the name read
 * as words outside it.
 */
const quotedName = (actor: Actor): string => JSON.stringify(shorten(nameOf(actor), 80, 40, 30));

/**
 * Who wrote a turn of an ask, `by`, when it isn't the ask's owner but someone they shared it with:
 * the agent hears their words as theirs, never as the person's. Nothing for the owner's own turns,
 * and for a turn that names no one, as only the owner's may.
 */
const shareeOf = (ask: Ask, by: Actor | undefined): Actor | undefined =>
	by === undefined || by.id === ask.owner ? undefined : by;

/**
 * Someone an ask was shared with, as the agent is told of them: their name quoted and escaped
 * (`quotedName`), then the person whose agent raised the ask (`raisedBy`), who shared it with them:
 * `"Bo", whom Ada shared this with`. Every rendering of a sharee's turn carries it, so no name they
 * choose, "They", the person's own, one worded as a line of the person's, or one holding a quotation
 * mark, reads as the person's.
 */
const sharedWith = (ask: Ask, sharee: Actor): string =>
	`${quotedName(sharee)}, whom ${nameOf(ask.raisedBy)} shared this with`;

/**
 * Who gave a reply, after what it answers in its header line: nothing for the owner's own, which
 * reads as it always has, and `, by "Bo", whom Ada shared this with` for someone they shared it
 * with.
 */
const givenBy = (ask: Ask, by: Actor | undefined): string => {
	const sharee = shareeOf(ask, by);

	return sharee === undefined ? "" : `, by ${sharedWith(ask, sharee)}`;
};

/**
 * Who did what a thread's turn did, as the subject of its line: "They", the person, for the owner's
 * own, and `"Bo", whom Ada shared this with,` for someone they shared it with.
 */
const whoDid = (ask: Ask, by: Actor | undefined): string => {
	const sharee = shareeOf(ask, by);

	return sharee === undefined ? "They" : `${sharedWith(ask, sharee)},`;
};

/**
 * That someone asked back on `ask`, with what they asked: the person, or, by name, someone they
 * shared it with (`by`, the reply's writer). Every tool's reply says it so, a hook's among them.
 */
export const askedBack = (ask: Ask, by: Actor | undefined, question: string): string =>
	`${whoDid(ask, by)} asked back on ${named(ask)}: ${theirWords(question)}`;

/** The answers of a reply in the order the ask asks its questions, with the question each answers. */
const inOrder = (ask: QuestionAsk, reply: Answered) => {
	const { questions } = ask.prompt;
	const keys = questions.map(questionKey);

	const order = (key: string) => {
		const index = keys.indexOf(key);

		return index === -1 ? keys.length : index;
	};

	return reply.answers
		.toSorted((a, b) => order(a.question) - order(b.question))
		.map((answer) => {
			const index = keys.indexOf(answer.question);

			return { answer, index, question: questions[index] };
		});
};

/**
 * The answers to a question ask, one line for each question, in the order the ask asks them: the
 * question's header, or "Question" and its number when it has none; the choices picked, the one the
 * agent recommended marked; then their words. Then their comment on the whole, if they made one.
 */
const answersOf = (ask: QuestionAsk, reply: Answered): Array<string> => {
	const lines = inOrder(ask, reply).map(({ answer, index, question }) => {
		const name = question?.header ?? `Question ${index === -1 ? answer.question : index + 1}`;

		const chose = answer.selected
			.map((label) =>
				label === question?.recommended ? `"${label}" (your recommendation)` : `"${label}"`,
			)
			.join(", ");

		return [
			chose === "" ? name : `${name}: ${chose}`,
			...(hasWords(answer.text) ? [`They wrote: "${theirWords(answer.text ?? "")}"`] : []),
		].join(". ");
	});

	return [
		...lines,
		...(hasWords(reply.comment) ? [`Comment: ${theirWords(reply.comment ?? "")}`] : []),
	];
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
 * first of them, a diff's new lines or its removed ones, in the file of the diff the note names when
 * it names one, a region by its label and id (the smallest holding a spot on an image, when the spot
 * names none) with the spot, a spot by how far across and down the block it is, a diagram's node,
 * or a moment of a video.
 * On the agent's own message, the message as it is quoted, and the words of it; on a field of the ask,
 * its title, a review's summary, an update's body or a question's context, the field, and the words of
 * it. `content` is what the version the note is on shows, and `thread` the ask's. `edited` is the
 * source the person left of each diagram they edited, by its block: a node only it names reads as
 * one they added, and a note's lines are counted in it, and quoted from it, as the person numbered
 * the source in front of them (`firstLine`). `lone` is the block of a diagram the message names "the
 * diagram" (`namedLone`), in the place of "diagram N".
 */
const placeOf = (
	thread: ReadonlyArray<Entry>,
	content: ReadonlyArray<Block>,
	on: Anchor | TurnAnchor,
	edited: ReadonlyMap<number, string> = new Map(),
	lone?: number,
): string => {
	if ("turn" in on) {
		const said = `on your message ${quoted(oneLine(saidAt(thread, on.turn) ?? ""))}`;

		return on.quote === undefined ? said : `${said}, ${quoted(oneLine(on.quote))}`;
	}

	if (isHeadField(on.block)) {
		return on.quote === undefined
			? `on the ${on.block}`
			: `on the ${on.block}, ${quoted(oneLine(on.quote))}`;
	}

	const block = content[on.block - 1];

	if (block === undefined) {
		return `on block ${on.block}`;
	}

	const numbered = on.block === lone ? `the ${block.type}` : `${block.type} ${on.block}`;

	const file =
		block.type === "image" || block.type === "video" || block.type === "diagram"
			? undefined
			: block.filename;

	const spot =
		on.point === undefined ? "" : `${percent(on.point.x)} across, ${percent(on.point.y)} down`;

	if (on.quote !== undefined) {
		// A selection across lines is quoted on one, as the agent's line for the note is one.
		const quote = on.quote.replaceAll(/\s+/g, " ").trim();

		return `on ${file === undefined ? "" : `${file} `}${quoted(quote)}`;
	}

	if (
		on.lines !== undefined &&
		(block.type === "code" || block.type === "diff" || block.type === "diagram")
	) {
		const { start, end } = on.lines;
		const span = start === end ? `${start}` : `${start}-${end}`;
		const lines = start === end ? "line" : "lines";

		const first = firstLine(block, on.lines, edited.get(on.block));

		const code = first === undefined ? "" : ` \`${codeLine(first)}\``;
		// A diff of several files: the file the lines are in, which the note names.
		const inFile = (block.type === "diff" ? on.lines.file : undefined) ?? file;

		if (block.type === "diff" && on.lines.side === "old") {
			return `on ${inFile ?? numbered}, removed ${lines} ${span}${code}`;
		}

		return `${inFile === undefined ? `on ${numbered}, ${lines} ${span}` : `on ${inFile}:${span}`}${code}`;
	}

	if (block.type === "diagram" && on.region !== undefined) {
		const left = edited.get(on.block);

		const added =
			!namesNode(block.source, on.region) && left !== undefined && namesNode(left, on.region);

		return `on ${numbered}, node ${quoted(on.region)}${added ? ", which they added" : ""}`;
	}

	if (block.type === "image") {
		const region =
			on.region !== undefined
				? block.regions?.find((each) => each.id === on.region)
				: on.point === undefined
					? undefined
					: regionAt(block, on.point);

		if (region !== undefined) {
			return `on ${quoted(region.label)} (${region.id})${spot === "" ? "" : `, ${numbered} at ${spot}`}`;
		}

		if (on.point !== undefined) {
			return `on ${numbered} at ${spot}`;
		}
	}

	if (block.type === "video") {
		if (on.time !== undefined) {
			return `at ${clock(on.time)} in ${numbered}${spot === "" ? "" : `, ${spot}`}`;
		}

		if (on.point !== undefined) {
			return `on ${numbered} at ${spot}`;
		}
	}

	return `on ${file ?? numbered}`;
};

/**
 * The move owed on a plan's review the person asked changes on: its next round is the revised plan,
 * which plan mode sends through ExitPlanMode, and which settles every note with the agent.
 */
const revisePlan = (owed: ReadonlyArray<string>): string =>
	`Next: revise the plan${owed.length === 0 ? "" : ` for ${listNotes(owed)}`}, then call ExitPlanMode again.`;

/** The move owed on a plan's review the person asked something back on. */
const answerOnPlan = (review: Ask): string =>
	`Next: update_ask (askId "${review.id}") with your answer in message, then call ExitPlanMode again.`;

/**
 * Whether a question back carries notes or replies on an ask's notes, as one may beside its words or
 * in their place: what it says on them (`notedBy`), or none for one with words alone.
 */
const notedBack = (reply: FollowUp): Noted | undefined => {
	const noted = notedBy(reply);

	return noted === undefined ||
		(noted.notes.length === 0 && noted.replies.length === 0 && (reply.diagrams ?? []).length === 0)
		? undefined
		: noted;
};

/**
 * A diagram the person edited: its block, the source they left, and how it differs from the source
 * it was edited from (`editedIn`).
 */
interface Edited {
	readonly block: number;
	/** Which Mermaid fence of a markdown block, for a diagram fenced in one, such as a plan's. */
	readonly fence?: number | undefined;
	readonly source: string;
	readonly edits: DiagramEdits;
}

/**
 * The diagrams a reply on `version` of a review edited, or that people are editing in its room, in
 * block order, each as it came and against the source it was edited from: the one it names
 * (`from`), as what people are editing names the source its store compared it with (`Working`),
 * and otherwise that version's. None for any ask but a review, and none for a block that isn't a
 * diagram of it.
 */
const editedIn = <Diagram extends EditedDiagram & { readonly from?: string }>(
	ask: Ask,
	version: number | undefined,
	diagrams: ReadonlyArray<Diagram>,
): ReadonlyArray<Diagram & Edited> => {
	if ((ask.kind !== "review" && ask.kind !== "update") || version === undefined) {
		return [];
	}

	const blocks = blocksAt(ask, version);

	return diagrams
		.flatMap((one) => {
			const block = blocks[one.block - 1];

			if (one.fence !== undefined) {
				const fenced =
					block?.type === "markdown" ? mermaidFences(block.text)[one.fence - 1] : undefined;

				return fenced === undefined
					? []
					: [{ ...one, edits: diagramEdits(one.from ?? fenced.source, one.source) }];
			}

			return block?.type === "diagram"
				? [{ ...one, edits: diagramEdits(one.from ?? block.source, one.source) }]
				: [];
		})
		.toSorted((a, b) => a.block - b.block || (a.fence ?? 0) - (b.fence ?? 0));
};

/** What a reply at a review edited (`editedIn`), on the version it names. */
const editedBy = (ask: Ask, reply: Reply | undefined): ReadonlyArray<Edited> =>
	reply === undefined
		? []
		: editedIn(ask, "version" in reply ? reply.version : undefined, diagramsIn(reply));

/** What each reply of one ask edited (`editedBy`), as one read of it works it out. */
type EditsOf = (reply: Reply | undefined) => ReadonlyArray<Edited>;

/**
 * What each reply of `ask` edited (`editedBy`), worked out the first time a read of it asks and kept
 * for the rest of that read: one read diffs each reply's diagrams once, however many of its lines
 * tell of them, its turn, its notes, the move owed, the sources it ends with and what it came to.
 */
const editsOnce = (ask: Ask): EditsOf => {
	const known = new Map<Reply, ReadonlyArray<Edited>>();

	return (reply) => {
		if (reply === undefined) {
			return [];
		}

		const edited = known.get(reply) ?? editedBy(ask, reply);
		known.set(reply, edited);

		return edited;
	};
};

/** How many edits the diagrams carry: a changed or moved statement is one, and a box moved none. */
const editsIn = (edited: ReadonlyArray<Edited>): number =>
	edited.reduce((sum, one) => sum + one.edits.count, 0);

/** The sources the person left, by block: a diagram block's, as a fenced one's leaves its markdown's. */
const sourcesOf = (edited: ReadonlyArray<Edited>): ReadonlyMap<number, string> =>
	new Map(
		edited.flatMap((one) => (one.fence === undefined ? [[one.block, one.source] as const] : [])),
	);

/**
 * What an edited diagram is called: `Diagram N` for a diagram block, and for one fenced in
 * markdown, `The plan's diagram N` on a plan, or `Diagram N of block M`.
 */
const diagramName = (ask: Ask, one: Pick<Edited, "block" | "fence">): string =>
	one.fence === undefined
		? `Diagram ${one.block}`
		: isPlan(ask)
			? `The plan's diagram ${one.fence}`
			: `Diagram ${one.fence} of block ${one.block}`;

/**
 * Whether a diagram's source says where its boxes are: a type with boxes, which the inbox writes
 * positions for once it is edited. A sequence, a gantt or a chart has neither, and nothing said of
 * it names them.
 */
const hasPositions = (source: string): boolean => diagramPositions(source).size > 0;

/** What the agent is told a diagram that was only laid out says, naming it by `who`. */
const laidOut = (who: string): string =>
	`${who}: laid out only. Nothing it says changed. Keep its positions when you send it again.`;

/** Whether a review's or an update's `version` shows exactly one diagram. */
const isOnlyDiagram = (review: ReviewAsk | UpdateAsk, version: number | undefined): boolean =>
	version !== undefined &&
	blocksAt(review, version).filter((block) => block.type === "diagram").length === 1;

/**
 * Whether the message names its diagram "the diagram": the review's only diagram, edited, and laid
 * out only (`diagramText` says nothing of it). Every line of the message then names it so.
 */
const namedLone = (
	ask: Ask,
	version: number | undefined,
	edited: ReadonlyArray<Edited>,
): boolean => {
	const [one] = edited;

	return (
		(ask.kind === "review" || ask.kind === "update") &&
		isOnlyDiagram(ask, version) &&
		one !== undefined &&
		diagramText(one.edits) === ""
	);
};

/**
 * What the agent is told of each edited diagram: `Diagram N:` and its changes (`diagramText`), or,
 * for one whose only change is positions written for it, that it was laid out only. Then each one's
 * whole source, with where they put each box under positions where it has them, or, after an
 * approval, as approved.
 * A diagram has one name in all of it: "The diagram" for a review's one diagram laid out only, and
 * `Diagram N` for any other.
 */
const diagramsText = (
	review: ReviewAsk | UpdateAsk,
	version: number | undefined,
	edited: ReadonlyArray<Edited>,
	approved: boolean,
): Array<string> => {
	const only = isOnlyDiagram(review, version);

	const told = edited.map((one) => {
		const changes = diagramText(one.edits);

		return {
			one,
			changes,
			name: only && changes === "" ? "The diagram" : diagramName(review, one),
		};
	});

	return [
		...told.flatMap(({ changes, name }) =>
			changes === "" ? [laidOut(name)] : [`${name}:`, changes],
		),
		...told.flatMap(({ one, name }) => leftText(name, one.source, approved)),
	];
};

/**
 * One edited diagram's whole source, under the line that says what it is, naming it as `name`: as
 * approved, or with where they put each box when it has positions.
 */
const leftText = (name: string, source: string, approved: boolean): Array<string> => {
	const which = approved
		? ", approved as edited"
		: hasPositions(source)
			? ", with where they put each box under positions"
			: "";

	return [`${name} as they left it${which}:`, fenced(source, "mermaid")];
};

/**
 * What the agent may send of the diagrams edited, as the next round: "diagram 1 as they left it,
 * with your changes", and whose positions it keeps: every one's, some named, or, where none has
 * positions, nothing said of them (`kept` empty).
 */
const sendable = (edited: ReadonlyArray<Edited>, lone: boolean) => {
	const blocks = listed(edited.map((one) => String(one.block)));
	const many = edited.length > 1;
	const which = lone ? "the diagram" : `${many ? "diagrams" : "diagram"} ${blocks}`;
	const placed = edited.filter((one) => hasPositions(one.source));

	const kept =
		placed.length === 0
			? ""
			: placed.length === edited.length
				? many
					? "their positions kept"
					: "its positions kept"
				: `${placed.length > 1 ? "diagrams" : "diagram"} ${listed(placed.map((one) => String(one.block)))}'s positions kept`;

	return { what: `${which} as they left ${many ? "them" : "it"}, with your changes`, kept };
};

/** What a verdict, a read or an answer says on an ask's notes, as each of them says (`notedBy`). */
const notedIn = (reply: Approved | ChangesRequested | Read | Answered): Noted => ({
	version: reply.version,
	notes: reply.notes ?? [],
	replies: reply.replies ?? [],
});

/** The asks a note may be on: every kind but an action. */
type NotedAsk = ReviewAsk | UpdateAsk | QuestionAsk;

/** Whether an ask is a plan's review, whose next round comes through ExitPlanMode. */
const isPlan = (ask: Ask): boolean => ask.kind === "review" && ask.plan;

/** What an ask's versions are called, as the agent is told of one: a review's are its rounds. */
const versionOf = (ask: Ask): string => (ask.kind === "review" ? "round" : "version");

/**
 * The blocks a noted ask showed at `version` (`contentAt`): what it shows now, at the version it is
 * at, or what the move that replaced that version kept. None for a version it never had, and none for
 * a question, whose notes are on its context or the agent's messages.
 */
const blocksAt = (ask: NotedAsk, version: number): ReadonlyArray<Block> =>
	ask.kind === "question" ? [] : (contentAt(ask, version) ?? []);

/**
 * The move owed on an ask the person asked back on with notes or replies (`notedBack`): the answer
 * in message when they asked something in words, and a move on every note with the agent (`owed`),
 * which an answer without words owes alone; on a plan's review, then ExitPlanMode again. With
 * neither owed, the answer in message, as after any question back.
 */
const answerOnNotes = (ask: NotedAsk, worded: boolean, owed: ReadonlyArray<string>): string => {
	const owes = owed.length === 0 ? "" : `done or a reply on ${listNotes(owed)}`;
	const answer = worded || owes === "" ? "your answer in message" : "";
	const what = [answer, owes].filter((part) => part !== "").join(", and ");

	return `Next: update_ask (askId "${ask.id}") with ${what}${isPlan(ask) ? ", then call ExitPlanMode again" : ""}.`;
};

/**
 * A question back with notes or replies, landed as thread entry `seq`: who asked back, on which
 * version, a review's round, and only what is new in it (`notedLines`); then what they asked in
 * words, if anything; then the move owed (`answerOnNotes`), and what the agent may change with it.
 */
const askedBackOnNotes = (
	ask: NotedAsk,
	seq: number,
	by: Actor | undefined,
	reply: FollowUp,
	noted: Noted,
): string => {
	const edited = editedBy(ask, reply);
	const { listing, lines } = notedLines(ask, seq, noted, false, edited);
	const { owed } = foldNotes(ask.thread.slice(0, seq));
	const worded = hasWords(reply.question);
	const move = answerOnNotes(ask, worded, owed);
	const sent = sendable(edited, namedLone(ask, noted.version, edited));

	return [
		`${whoDid(ask, by)} asked back on ${named(ask)}, ${versionOf(ask)} ${noted.version}.${listing}`,
		...lines,
		...(ask.kind === "review" || ask.kind === "update"
			? diagramsText(ask, noted.version, edited, false)
			: []),
		...(worded ? [`Question: ${theirWords(reply.question ?? "")}`] : []),
		isPlan(ask)
			? move
			: edited.length > 0
				? `${move} You can send ${sent.what}, as the next round in the same call.`
				: `${move} You can change ${changeable(ask)} in the same call.`,
	].join("\n");
};

/**
 * What a reply landed as thread entry `seq` of an ask says on its notes (`Noted`), only what is new
 * in it, a line for each by its note's number: each new note where it is, on the version the reply
 * named, and each reply on a note already made, as what it answers; and how many of each, as a
 * header counts them ("2 new notes, 1 reply"). A reply that closes the ask, an approval, a read or an
 * answer, `settles` every note, so its words on a done one don't reopen it. The edits of the diagrams
 * the reply carries (`edited`) are counted in the header, "1 note, 2 edits:", and the notes on them
 * are placed against the sources it left.
 */
const notedLines = (
	ask: NotedAsk,
	seq: number,
	noted: Noted,
	settles = false,
	edited: ReadonlyArray<Edited> = [],
) => {
	const before = foldNotes(ask.thread.slice(0, seq - 1));
	const content = blocksAt(ask, noted.version);
	const sources = sourcesOf(edited);
	const lone = namedLone(ask, noted.version, edited) ? edited[0]?.block : undefined;
	const edits = editsIn(edited);
	const { notes: made, replies } = noted;

	const lines: Array<readonly [order: number, line: string]> = made.map((note, index) => {
		const order = before.notes.length + index;

		return [
			order,
			`${noteId(order)} ${placeOf(ask.thread, content, note.on, sources, lone)}: ${theirWords(note.text)}`,
		] as const;
	});

	for (const item of replies) {
		const note = findNote(before, item.note);
		const order = note === undefined ? Infinity : before.notes.indexOf(note);
		const last = note?.turns.at(-1);

		const line = !hasWords(item.text)
			? `${item.note}, resolved.`
			: last?.author === "agent" && !last.done
				? `${item.note}, on your reply: ${theirWords(item.text ?? "")}`
				: note?.state === "done" && item.resolved !== true && !settles
					? `${item.note}, reopened: ${theirWords(item.text ?? "")}`
					: `${item.note}: ${theirWords(item.text ?? "")}`;

		lines.push([order, line]);
	}

	const earlier = before.notes.length > 0;

	const counts = [
		...(made.length === 0
			? []
			: [counted(made.length, earlier ? "new note" : "note", earlier ? "new notes" : "notes")]),
		...(replies.length === 0 ? [] : [counted(replies.length, "reply", "replies")]),
		...(edits === 0 ? [] : [counted(edits, "edit", "edits")]),
	];

	return {
		listing: counts.length === 0 ? "" : ` ${counts.join(", ")}:`,
		lines: lines.toSorted(([a], [b]) => a - b).map(([, line]) => line),
	};
};

/**
 * What the agent owes after a request for changes, said after "update_ask (askId ...)": the next
 * round when the person commented, edited a diagram or left nothing to settle, with the diagrams
 * they edited to send as they left them, and a move on every note with the agent (`owed`). With
 * `always`, the next round whatever the person said.
 */
const nextRound = (
	owed: ReadonlyArray<string>,
	comment: string | undefined,
	edited: ReadonlyArray<Edited>,
	lone: boolean,
	always = false,
): string => {
	const round = always || hasWords(comment) || owed.length === 0 || editsIn(edited) > 0;
	const owes = owed.length === 0 ? "" : `done or a reply on ${listNotes(owed)}`;
	const sent = sendable(edited, lone);

	const diagrams =
		edited.length === 0 ? "" : `: ${sent.what}${sent.kept === "" ? "" : `, ${sent.kept}`}`;

	return round
		? ` with the next round${diagrams}${owes === "" ? "" : `, and ${owes}`}`
		: `, with ${owes}`;
};

/**
 * A verdict on a review, landed as thread entry `seq`: its round, and only what is new in it
 * (`notedLines`). Then the person's comment, and, after a request for changes, the move owed: the
 * next round when they commented or left nothing to settle, and a move on every note with the
 * agent; on a plan's review, the revised plan, through ExitPlanMode.
 */
const verdictOn = (
	review: ReviewAsk,
	seq: number,
	verdict: Approved | ChangesRequested,
	by: string,
): string => {
	const edited = editedBy(review, verdict);

	const { listing, lines } = notedLines(
		review,
		seq,
		notedIn(verdict),
		verdict.outcome === "approved",
		edited,
	);

	const said = verdict.outcome === "approved" ? "Approved" : "Changes requested";

	const text = [
		`${said}: ${named(review)}, round ${verdict.version}${by}.${listing}`,
		...lines,
		...diagramsText(review, verdict.version, edited, verdict.outcome === "approved"),
		...(hasWords(verdict.comment) ? [`Comment: ${theirWords(verdict.comment ?? "")}`] : []),
	];

	if (verdict.outcome === "approved") {
		return text.join("\n");
	}

	const { owed } = foldNotes(review.thread.slice(0, seq));

	if (review.plan) {
		return [...text, revisePlan(owed)].join("\n");
	}

	return [
		...text,
		`Next: update_ask (askId "${review.id}")${nextRound(owed, verdict.comment, edited, namedLone(review, verdict.version, edited))}.`,
	].join("\n");
};

/**
 * The person on an action, or someone they shared it with (`by`): done, with their note quoted when
 * it says something; or can't, with why, quoted, and the move owed: another way, or a close.
 */
const outcomeOf = (action: ActionAsk, reply: Done | CantDo, by: string): string => {
	if (reply.outcome === "done") {
		const note = hasWords(reply.note) ? ` They wrote: "${theirWords(reply.note ?? "")}".` : "";

		return `Done: ${named(action)}${by}.${note}`;
	}

	return [
		`Can't: ${named(action)}${by}. They wrote: "${theirWords(reply.reason)}".`,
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
		if (entry.author !== "agent" || entry.replaced === undefined) {
			continue;
		}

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

/** What the agent may change in the same call as its answer to what the person asked back. */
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

/** Why an ask the gone job closed closed, as the agent is told it. */
const NO_AGENT = "no agent responded to it for an hour";

/** What the agent is told to do about an ask the gone job closed. */
const OPEN_A_NEW_ASK = "To carry on, open a new ask.";

/**
 * Whether a thread's turn is the gone job's close (`goneJob`): the reason the person sees, which only
 * it gives, with the origin only the server records, `expiry`.
 */
const closedAsGone = (entry: Entry | undefined): boolean =>
	entry?.author === "agent" && entry.closed === AGENT_GONE && entry.origin === "expiry";

/** What the person had done that left an ask on its agent's move, and what of it its thread holds. */
const leftWith = (reply: Reply) => {
	switch (reply.outcome) {
		case "follow_up":
			return { did: "asked something back", holds: "what they asked is" };
		case "changes_requested":
			return { did: "asked for changes", holds: "the changes they asked for are" };
		case "cant_do":
			return { did: "said they can't do it", holds: "why they can't is" };
		default:
			return { did: "replied", holds: "their reply is" };
	}
};

/**
 * What an ask the gone job closed after `thread`'s turns holds of the person's reply that left it on
 * its agent's move, said as `where` it is to be read: who gave it, the person or, by name, someone
 * they shared it with, never by a pronoun drawn from a name; what they had done, fitted to the reply;
 * and that it is there. Nothing, for a thread with no reply.
 */
const replyHeld = (ask: Ask, thread: ReadonlyArray<Entry>, where: string): string => {
	const reply = thread.findLast((entry) => entry.author === "human");

	if (reply?.author !== "human") {
		return "";
	}

	const sharee = shareeOf(ask, reply.by);
	const who = sharee === undefined ? "The person" : `${sharedWith(ask, sharee)},`;
	const { did, holds } = leftWith(reply.reply);

	return ` ${who} had ${did}: ${holds} ${where}.`;
};

/**
 * Why the person dismissed a permission prompt a hook put to them, and the agent's move: they chose
 * to answer the call in the terminal, so the agent makes it again, and the harness's own prompt puts
 * it to them there, as the call takes the dismissal as no decision (`permissionAnswer`).
 */
const IN_THE_TERMINAL =
	"to answer it in the terminal instead. Next: make the same call again, and the agent's own prompt asks them there.";

/**
 * What ended the agent's wait at thread entry `seq`, for the agent: the person's reply, or a close
 * of the ask: the agent's own; the gone job's, said as why it closed, that the person's reply is in
 * its thread, and to open a new ask to carry on; or another the server made, which says what closed
 * it in its own words, as a thread's turns do (`turnText`). The ask is read as it
 * stood when the reply landed, at the version it was at then, so the same reply reads the same, byte
 * for byte, however often it is asked for, and however the ask was changed since. A review's
 * versions are its rounds. A reply someone the person shared the ask with gave names them
 * (`givenBy`, `askedBack`); the person's own reads as it always has. A dismissal of a permission
 * prompt a hook put to them (`hook`), which only `read_ask`'s task follows, sends the agent to the
 * terminal (`IN_THE_TERMINAL`).
 */
export const describeReply = (asked: Ask, seq: number, hook: Hook | null = null): string => {
	const entry = asked.thread[seq - 1];

	if (closedAsGone(entry)) {
		const held = replyHeld(
			asked,
			asked.thread.slice(0, seq - 1),
			`in its thread, which read_ask (askId "${asked.id}") shows`,
		);

		return `Closed: ${named(asked)}, as ${NO_AGENT}.${held} ${OPEN_A_NEW_ASK}`;
	}

	if (entry?.author === "agent" && entry.closed !== undefined) {
		return (entry.origin ?? "agent") === "agent" ? YOU_CLOSED_IT : sentence(entry.closed);
	}

	if (entry?.author !== "human") {
		throw new Error(`Entry ${seq} of ask ${asked.id} is not a reply from the person.`);
	}

	const ask = asItStood(asked, seq);
	const { reply } = entry;
	const by = givenBy(ask, entry.by);

	switch (reply.outcome) {
		case "answered": {
			if (ask.kind !== "question") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds answers to questions.`);
			}

			const { listing, lines } = notedLines(ask, seq, notedIn(reply), true);

			return [`Answered: ${named(ask)}${by}.${listing}`, ...lines, ...answersOf(ask, reply)].join(
				"\n",
			);
		}

		case "approved":
		case "changes_requested":
			if (ask.kind !== "review") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds a verdict on a review.`);
			}

			return verdictOn(ask, seq, reply, by);
		case "done":
		case "cant_do":
			if (ask.kind !== "action") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds a reply on an action.`);
			}

			return outcomeOf(ask, reply, by);
		case "read": {
			if (ask.kind !== "update") {
				throw new Error(`Ask ${ask.id} is a ${ask.kind}, and holds the reading of an update.`);
			}

			const edited = editedBy(ask, reply);
			const { listing, lines } = notedLines(ask, seq, notedIn(reply), true, edited);

			return [
				`Read: ${named(ask)}${by}.${listing}`,
				...lines,
				...diagramsText(ask, reply.version, edited, false),
				...(hasWords(reply.comment) ? [`Comment: ${theirWords(reply.comment ?? "")}`] : []),
			].join("\n");
		}

		case "follow_up": {
			const noted = notedBack(reply);

			if (ask.kind !== "action" && noted !== undefined) {
				return askedBackOnNotes(ask, seq, entry.by, reply, noted);
			}

			return [
				askedBack(ask, entry.by, reply.question ?? ""),
				isPlan(ask)
					? answerOnPlan(ask)
					: `Next: update_ask (askId "${ask.id}") with your answer in message. You can change ${changeable(ask)} in the same call.`,
			].join("\n");
		}

		case "dismissed":
			return hook === "permission"
				? `Dismissed: ${named(ask)}${by}, ${IN_THE_TERMINAL}`
				: `Dismissed: ${named(ask)}${by}, with no answer.`;
	}
};

/**
 * That a move on the person's move leaves it theirs, and where their reply still reaches the agent:
 * the task following the ask, or the blocking call waiting on it. A blocking call whose wait ran out
 * was told to make it again with the same arguments, which rejoins the ask, or the move, it waited
 * on; this says so again, since a client of either kind reads the same line. "Original": the ask is
 * rejoined by what opened it, so an agent that has just changed its questions mustn't send the new
 * ones, which would open a second ask.
 */
const STILL_COMING =
	"Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.";

/**
 * That a move on the person's move leaves a hook's ask theirs, and how their decision reaches the
 * agent: only through the hook's call, which the agent can't make itself, but makes again by calling
 * ExitPlanMode again for a plan, or by making the same tool call again for a permission.
 */
const STILL_THEIRS: Readonly<Record<Hook, string>> = {
	plan: "Still their move: call ExitPlanMode again for their decision.",
	permission: "Still their move: make the same tool call again for their decision.",
};

/**
 * That a move on an update on the person's move leaves it theirs to read, asking them nothing new:
 * what they reply to it, a reading or a question back, reaches the task or call waiting on it, when
 * one is, as the task a client with Tasks follows `send_update` with, or the call that answered a
 * question back. A client without Tasks that only sent it has nothing waiting on it.
 */
const STILL_TO_READ =
	"Still theirs to read: what they reply reaches the task or call waiting on this update, if there is one.";

/**
 * What the agent's move on the person's move at thread entry `turn` did, for the agent, in one
 * line: the version a change made, the message it sent, or the notes it moved on, and that the
 * person's reply still comes as it would have, or, on an update, that it is still theirs to read and
 * what they reply reaches whatever waits on it. On an ask a `hook` opened, their decision comes back
 * only through the hook's call, made again. Read from the move as recorded, so a retry of it reads
 * the same, even once the update has been read.
 */
export const describeChange = (ask: Ask, turn: number, hook: Hook | null): string => {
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

	const then =
		ask.kind === "update" ? STILL_TO_READ : hook === null ? STILL_COMING : STILL_THEIRS[hook];

	return `${did} ${then}`;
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

/** Months as a short date names them. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A day, short, in UTC: "17 Nov", and "17 Nov 2025" when it isn't in the year of `now`. */
const dayOf = (at: string, now: string): string => {
	const day = new Date(at);
	const year = day.getUTCFullYear();
	const sameYear = year === new Date(now).getUTCFullYear();

	return `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()] ?? ""}${sameYear ? "" : ` ${year}`}`;
};

/** Whose move an open ask is, from the agent's side: theirs while it waits on the person. */
const whoseMove = (ask: Ask): string =>
	ask.status === "awaiting_agent" ? "your move" : "their move";

/**
 * What a question's answers chose, in a few words: for each question, in order, the choices picked,
 * or, when none was, their words, quoted and shortened to 40 characters.
 */
const choicesOf = (ask: QuestionAsk, reply: Answered): string =>
	inOrder(ask, reply)
		.map(({ answer }) =>
			answer.selected.length > 0
				? answer.selected.join(", ")
				: `"${shorten(oneLine(answer.text ?? ""), 40, 20, 15)}"`,
		)
		.join("; ");

/**
 * What a final answer, `reply` at thread entry `seq`, came to, in a few words: an answered
 * question's choices; approved, with how many edits its diagrams made when they made any ("approved
 * with 2 edits", from `edits`), or changes requested; done, or can't; read; dismissed. A question
 * back is no final answer.
 */
const finalWords = (ask: Ask, seq: number, reply: Reply, edits: EditsOf): string | undefined => {
	switch (reply.outcome) {
		case "answered": {
			const stood = asItStood(ask, seq);

			return stood.kind === "question" ? choicesOf(stood, reply) : "answered";
		}

		case "approved": {
			const count = editsIn(edits(reply));

			return count === 0 ? "approved" : `approved with ${counted(count, "edit", "edits")}`;
		}

		case "changes_requested":
			return "changes requested";
		case "done":
			return "done";
		case "cant_do":
			return "can't";
		case "read":
			return "read";
		case "dismissed":
			return "dismissed";
		case "follow_up":
			return undefined;
	}
};

/**
 * What a closed ask came to, in a few words, from the turn that closed it (`finalWords`), naming
 * someone the person shared it with who gave it (`givenBy`). One its agent closed is closed.
 */
const cameTo = (ask: Ask, edits: EditsOf): string => {
	const seq = ask.thread.length;
	const last = ask.thread[seq - 1];

	if (closedAsGone(last)) {
		return NO_AGENT;
	}

	if (last?.author !== "human") {
		return "closed";
	}

	const words = finalWords(ask, seq, last.reply, edits);

	return words === undefined ? "closed" : `${words}${givenBy(ask, last.by)}`;
};

/**
 * One ask as a search lists it: its id, kind and project; when it closed, or that it is open and
 * whose move it is; its title; and what a closed one came to.
 */
const searchLine = (ask: Ask, now: string): string => {
	const closed = ask.status === "closed";

	const line = [
		ask.id,
		ask.kind,
		...(ask.project === undefined ? [] : [ask.project]),
		closed ? dayOf(ask.closedAt ?? ask.updatedAt, now) : `open, ${whoseMove(ask)}`,
		titled(ask),
	].join(" · ");

	// What it came to diffs the diagrams of the reply that closed it, once for this ask.
	return closed ? `${line}: ${cameTo(ask, editsOnce(ask))}` : line;
};

/**
 * Where a search that read as far as one search reads says it stopped: at `SEARCH_READS_AT_MOST`
 * asks, or at as many as it decodes (`SEARCH_DECODES_AT_MOST`).
 */
const STOPPED = "as far as one search reads, from the newest";

/**
 * What `search_asks` answers (docs/agent-tools.md, "Recall"): how many asks it found, then one line
 * for each, in the order found, and, when it `stopped` as far as a search reads, that it did. One it
 * passed over that can't be shown now (`heldBack`) is told of last, so an agent never takes it for one
 * that isn't there. Dates are short, and read against `now`.
 */
export const renderSearch = (
	asks: ReadonlyArray<Ask>,
	now: string,
	stopped = false,
	heldBack = false,
): string =>
	heldBack ? `${listing(asks, now, stopped)}\n${ALSO_HELD_BACK}` : listing(asks, now, stopped);

/** Why an ask that is kept can't be shown now, as an agent is told it. */
const HELD_BACK = "holds something from a later release of Loopback than the one answering";

/** What a search says of the asks it passed over. */
const ALSO_HELD_BACK = `At least one more that may match can't be shown right now: it ${HELD_BACK}. It is kept, and shown again once that release is back.`;

/**
 * What an agent does now that an ask it named can't be shown, as its refusal says it: the contract
 * this server speaks doesn't declare the code, so an edge would word the move for it as asking the
 * person again.
 */
export const HELD_BACK_NEXT = "Carry on without it for now, and make the same call again later.";

/** What an agent is told of an ask it names that is kept and can't be shown now. */
export const heldBackAsk = (askId: string): string =>
	`Ask "${askId}" can't be shown right now: it ${HELD_BACK}. It is kept as it is, and shown again once that release is back.`;

/** What a search found, as its lines (`renderSearch`). */
const listing = (asks: ReadonlyArray<Ask>, now: string, stopped: boolean): string =>
	asks.length === 0
		? stopped
			? `No asks match ${STOPPED}.`
			: "No asks match."
		: [
				`${asks.length} ${asks.length === 1 ? "ask" : "asks"}${stopped ? ` ${STOPPED}` : ""}:`,
				...asks.map((ask) => searchLine(ask, now)),
			].join("\n");

/**
 * Text fenced as code, with `info` after the opening fence: a fence longer than any run of backticks
 * the text holds, so nothing in it closes the fence early.
 */
const fenced = (text: string, info: string): string => {
	let longest = 0;
	let run = 0;

	for (const char of text) {
		run = char === "`" ? run + 1 : 0;

		if (run > longest) {
			longest = run;
		}
	}

	const fence = "`".repeat(Math.max(3, longest + 1));

	return `${fence}${info}\n${text.replace(/\r?\n$/, "")}\n${fence}`;
};

const caption = (text: string | undefined) =>
	text === undefined ? "" : `: ${quoted(oneLine(text))}`;

/**
 * A block as text, under a line naming it as notes cite it ("code 2"): markdown as written, code and
 * diffs fenced, images and video as their caption and their regions' labels, diagrams as their source.
 */
const blockText = (block: Block, index: number): Array<string> => {
	const name = `${block.type} ${index + 1}`;

	switch (block.type) {
		case "markdown":
			return [`${name}${block.filename === undefined ? "" : `, ${block.filename}`}:`, block.text];
		case "code": {
			const file = block.filename === undefined ? "" : `, ${block.filename}`;
			const from = block.startLine === undefined ? "" : ` from line ${block.startLine}`;

			return [`${name}${file}${from}:`, fenced(block.code, block.language ?? "")];
		}

		case "diff":
			return [
				`${name}${block.filename === undefined ? "" : `, ${block.filename}`}:`,
				fenced(block.diff, "diff"),
			];
		case "image": {
			const regions = (block.regions ?? []).map(
				(region) => `${quoted(oneLine(region.label))} (${region.id})`,
			);

			return [
				`${name}${caption(block.caption)}.${regions.length === 0 ? "" : ` Regions: ${regions.join(", ")}.`}`,
			];
		}

		case "video":
			return [`${name}${caption(block.caption)}.`];
		case "diagram":
			return [
				`${name} (${block.syntax})${caption(block.caption)}:`,
				fenced(block.source, block.syntax),
			];
	}
};

/** A titled section of markdown as written, when there is any. */
const titledText = (title: string, text: string | undefined): Array<Array<string>> =>
	text === undefined ? [] : [[`${title}:`, text]];

/** What an ask shows now, section by section. */
const shownText = (ask: Ask): Array<Array<string>> => {
	switch (ask.kind) {
		case "question":
			return [
				...titledText("Context", ask.prompt.context),
				...ask.prompt.questions.map((question, index) => {
					const header = question.header === undefined ? "" : `, ${question.header}`;
					const any = question.multiSelect === true ? " (pick any)" : "";

					return [
						`Question ${index + 1}${header}${any}: ${question.question}`,
						...(question.options ?? []).map((option) => {
							const marks = [
								...(option.label === question.recommended ? ["your recommendation"] : []),
								...(option.image === undefined ? [] : ["a picture"]),
							];

							const marked = marks.length === 0 ? "" : ` (${marks.join(", ")})`;
							const about = option.description === undefined ? "" : `: ${option.description}`;

							return `- ${option.label}${marked}${about}`;
						}),
					];
				}),
			];
		case "review":
			return [...titledText("Summary", ask.prompt.summary), ...ask.prompt.content.map(blockText)];
		case "action":
			return titledText("Steps", ask.prompt.steps);
		case "update":
			return [...titledText("Body", ask.prompt.body), ...(ask.prompt.content ?? []).map(blockText)];
	}
};

/** "note n1", "notes n1 and n2". */
const notesNamed = (ids: ReadonlyArray<string>): string =>
	`${ids.length === 1 ? "note" : "notes"} ${listNotes(ids)}`;

/** A sentence as written, with a full stop when it ends without one. */
const sentence = (text: string): string => (/[.!?…"')\]`]$/.test(text) ? text : `${text}.`);

/**
 * What a reply at thread entry `seq` said on the ask's notes, as its thread line says it after what
 * it did: ", with notes n1 and n2, and a reply on n3", or nothing for a reply that said nothing on
 * them, and how many edits it made to diagrams: ", with 2 edits".
 */
const withNotes = (ask: Ask, seq: number, noted: Noted, edits = 0): string => {
	const before = foldNotes(ask.thread.slice(0, seq - 1)).notes.length;
	const made = noted.notes.map((_, index) => noteId(before + index));
	const replies = noted.replies.map((item) => item.note);

	const about = [
		...(made.length === 0 ? [] : [notesNamed(made)]),
		...(replies.length === 0
			? []
			: [`${replies.length === 1 ? "a reply" : "replies"} on ${listNotes(replies)}`]),
		...(edits === 0 ? [] : [counted(edits, "edit", "edits")]),
	];

	return about.length === 0 ? "" : `, with ${about.join(", and ")}`;
};

/**
 * What one turn of a thread did, at thread entry `seq`, in one line: the agent's, or a reply, by the
 * person or, named, by someone they shared the ask with (`whoDid`), with what its diagrams edited
 * (`edits`).
 */
const turnText = (ask: Ask, seq: number, edits: EditsOf): string => {
	const entry = ask.thread[seq - 1];

	if (entry === undefined) {
		return "";
	}

	if (entry.author === "agent") {
		// Who closed it is its origin's to say, not its reason's, which an agent words as it likes. The
		// server's own reasons, for an expiry or the terminal, say what closed it themselves.
		if (entry.closed !== undefined) {
			return (entry.origin ?? "agent") === "agent"
				? `You closed it: ${entry.closed}`
				: sentence(entry.closed);
		}

		const moves = entry.notes ?? [];
		const done = moves.filter((move) => move.done === true).map((move) => move.id);
		const replied = moves.filter((move) => move.reply !== undefined).map((move) => move.id);

		const did = [
			...(entry.replaced === undefined ? [] : [`made version ${entry.replaced.version + 1}`]),
			...(done.length === 0 ? [] : [`done on ${listNotes(done)}`]),
			...(replied.length === 0 ? [] : [`replied on ${listNotes(replied)}`]),
		];

		if (did.length === 0) {
			return entry.message === undefined
				? "You changed what blocks you."
				: `You wrote: ${entry.message}`;
		}

		return `You ${did.join(", ")}${entry.message === undefined ? "." : `: ${entry.message}`}`;
	}

	const { reply } = entry;
	const they = whoDid(ask, entry.by);

	const comment = hasWords("comment" in reply ? reply.comment : undefined)
		? ` Comment: ${"comment" in reply ? reply.comment : ""}`
		: "";

	switch (reply.outcome) {
		case "answered": {
			const stood = asItStood(ask, seq);
			const noted = withNotes(ask, seq, notedIn(reply));

			return stood.kind === "question"
				? `${they} answered${noted}: ${answersOf(stood, reply).join("; ")}`
				: `${they} answered${noted}.`;
		}

		case "approved":
		case "changes_requested": {
			// A review's rounds, where the reply edited its diagrams.
			const edited = edits(reply);
			const round = edited.length === 0 ? "version" : versionOf(ask);

			const said =
				reply.outcome === "approved"
					? `${they} approved ${round} ${reply.version}`
					: `${they} asked for changes on ${round} ${reply.version}`;

			return `${said}${withNotes(ask, seq, notedIn(reply), editsIn(edited))}.${comment}`;
		}

		case "done":
			return `${they} marked it done.${hasWords(reply.note) ? ` They wrote: "${reply.note}"` : ""}`;
		case "cant_do":
			return `${they} can't: "${reply.reason}"`;
		case "read":
			return `${they} read it${withNotes(ask, seq, notedIn(reply))}.${comment}`;
		case "follow_up": {
			const noted = notedBack(reply);

			if (noted === undefined) {
				return `${they} asked back: ${reply.question ?? ""}`;
			}

			const edited = edits(reply);
			const round = edited.length === 0 ? "version" : versionOf(ask);

			const said = `${they} asked back on ${round} ${noted.version}${withNotes(ask, seq, noted, editsIn(edited))}`;

			return hasWords(reply.question) ? `${said}: ${reply.question ?? ""}` : `${said}.`;
		}

		case "dismissed":
			return `${they} dismissed it.`;
	}
};

/**
 * The reply that made each note, by the note's id, in one pass over the thread: each reply's notes
 * are numbered after those before it, as `foldNotes` numbers them. That reply's diagrams are the
 * sources the note is placed against.
 */
const madeBy = (thread: ReadonlyArray<Entry>): ReadonlyMap<string, Reply> => {
	const made = new Map<string, Reply>();

	for (const entry of thread) {
		if (entry.author === "human") {
			const count = notedBy(entry.reply)?.notes.length ?? 0;

			for (let index = 0; index < count; index++) {
				made.set(noteId(made.size), entry.reply);
			}
		}
	}

	return made;
};

/**
 * A note in one line: where it is, against the diagrams the reply that made it edited (`made`,
 * `edits`), what the person wrote, what was said on it since, and, while the ask is open, whose move
 * it is. What someone the person shared the ask with wrote on it is theirs, named as every sharee's
 * turn is (`"Bo", whom Ada shared this with: …`).
 */
const noteText = (
	ask: NotedAsk,
	note: NoteNode,
	made: ReadonlyMap<string, Reply>,
	edits: EditsOf,
	lone?: number,
): string => {
	const [first, ...since] = note.turns;

	/** What a turn on the person's side opens with: `own` for theirs, and who wrote a sharee's. */
	const from = (by: Actor | undefined, own: string) => {
		const sharee = shareeOf(ask, by);

		return sharee === undefined ? own : `${sharedWith(ask, sharee)}: `;
	};

	const said = [
		first?.author === "human" ? `${from(first.by, "")}${first.text ?? ""}` : "",
		...since.flatMap((turn) =>
			turn.author === "agent"
				? turn.reply === undefined
					? []
					: [`You: ${turn.reply}`]
				: hasWords(turn.text)
					? [`${from(turn.by, "They: ")}${turn.text ?? ""}`]
					: [],
		),
	].map((words) => sentence(oneLine(words)));

	const move =
		ask.status === "closed" ? [] : [note.state === "with_agent" ? "Your move." : "Their move."];

	const where = placeOf(
		ask.thread,
		blocksAt(ask, note.version),
		note.on,
		sourcesOf(edits(made.get(note.id))),
		lone,
	);

	return `${note.id} ${where}: ${[...said, ...move].join(" ")}`;
};

/**
 * An ask's notes: while it is open, each open one in full, then the ids of those settled; once it
 * is closed, every one in full, with no move, since closing settled them all. An agent picking the
 * thread back up reads what the person wrote, an approval's, a read's or an answer's notes among
 * them, here. An action takes none.
 */
const notesText = (ask: Ask, edits: EditsOf): Array<Array<string>> => {
	if (ask.kind === "action") {
		return [];
	}

	const { notes } = foldNotes(ask.thread);
	const made = madeBy(ask.thread);
	const lone = loneOf(ask, edits);
	const lineOf = (note: NoteNode) => noteText(ask, note, made, edits, lone);

	if (ask.status === "closed") {
		return notes.length === 0 ? [] : [["Notes:", ...notes.map(lineOf)]];
	}

	const open = notes.filter((note) => note.state !== "done");
	const settled = notes.filter((note) => note.state === "done").map((note) => note.id);

	return [
		...(open.length === 0 ? [] : [["Open notes:", ...open.map(lineOf)]]),
		...(settled.length === 0 ? [] : [[`Settled: ${listNotes(settled)}.`]]),
	];
};

/** The move the agent owes on an ask that is its move, as a `Next:` line. */
const nextFor = (ask: Ask, edits: EditsOf): Array<Array<string>> => {
	if (ask.status !== "awaiting_agent") {
		return [];
	}

	const asked = ask.thread.findLast((entry) => entry.author === "human");
	const move = `Next: update_ask (askId "${ask.id}")`;
	const plan = isPlan(ask);

	const reply = asked?.author === "human" ? asked.reply : undefined;

	switch (reply?.outcome) {
		case "follow_up": {
			if (ask.kind !== "action" && notedBack(reply) !== undefined) {
				return [[answerOnNotes(ask, hasWords(reply.question), foldNotes(ask.thread).owed)]];
			}

			return [[plan ? answerOnPlan(ask) : `${move} with your answer in message.`]];
		}

		case "cant_do":
			return [[`${move} with another way, or close_ask.`]];
		case "changes_requested": {
			const { owed } = foldNotes(ask.thread);

			if (plan) {
				return [[revisePlan(owed)]];
			}

			const edited = edits(reply);
			const lone = namedLone(ask, reply.version, edited);

			return [[`${move}${nextRound(owed, reply.comment, edited, lone, true)}.`]];
		}

		default:
			return [[`${move}.`]];
	}
};

/**
 * What `read_ask`'s header adds for an ask the gone job closed, after why it closed: that the
 * person's reply is in the thread below, and to open a new ask to carry on. Nothing for any other.
 */
const goneAfter = (ask: Ask): string =>
	closedAsGone(ask.thread.at(-1))
		? `${replyHeld(ask, ask.thread, "in the thread below")} ${OPEN_A_NEW_ASK}`
		: "";

/** Whether the person's dismissal closed the ask. */
const dismissed = (ask: Ask): boolean => {
	const last = ask.thread.at(-1);

	return ask.status === "closed" && last?.author === "human" && last.reply.outcome === "dismissed";
};

/** The block of the diagram the person's last reply edited, when `read_ask` names it "the diagram". */
const loneOf = (ask: Ask, edits: EditsOf): number | undefined => {
	const asked = ask.thread.findLast((entry) => entry.author === "human");

	if (asked?.author !== "human" || !("version" in asked.reply)) {
		return undefined;
	}

	const edited = edits(asked.reply);

	return namedLone(ask, asked.reply.version, edited) ? edited[0]?.block : undefined;
};

/**
 * The diagrams the person edited in their last reply, each with its whole source, so the agent can
 * read them again after its context was cut: while it owes a move on that reply, each as they left
 * it, to send again; once their approval closed the ask, each as approved, their final source.
 * Nothing once the agent has moved, or for an ask closed any other way.
 */
const leftDiagrams = (ask: Ask, edits: EditsOf): Array<Array<string>> => {
	const asked = ask.thread.findLast((entry) => entry.author === "human");
	const last = ask.thread.at(-1);

	if (asked?.author !== "human") {
		return [];
	}

	const approved = ask.status === "closed" && last === asked && asked.reply.outcome === "approved";

	return ask.status === "awaiting_agent" || approved
		? edits(asked.reply).map((one) =>
				leftText(
					one.block === loneOf(ask, edits) ? "The diagram" : `Diagram ${one.block}`,
					one.source,
					approved,
				),
			)
		: [];
};

/**
 * What people are editing now in a review's diagrams, in its thread's room, before they reply
 * (`working`, spec 5.7): for each, in block order, its revision and its changes not yet sent
 * (`diagramText`), from the source its store compared it with (`from`), what they last sent of it
 * on the version, on a question back, or else the version's, counted as a reply's edits are and the
 * count left out when its boxes only moved, or that it was only laid out; then its whole source as
 * it is now. After the last, once, that their reply carries it. A diagram has one name in all of
 * it, as a reply's has (`namedLone`, as `diagramsText` decides it): "the diagram" for a review's
 * one diagram laid out only, and "diagram N" for any other, decided from its changes, worked out
 * once. Nothing is owed on it, so nothing says to keep its positions.
 */
const workingText = (
	review: ReviewAsk | UpdateAsk,
	working: ReadonlyArray<Working>,
): Array<Array<string>> => {
	const edited = editedIn(review, review.version, working);
	const only = isOnlyDiagram(review, review.version);

	const told = edited.map((one) => {
		const changes = diagramText(one.edits);

		const [name, Name] =
			only && changes === ""
				? ["the diagram", "The diagram"]
				: [`diagram ${one.block}`, `Diagram ${one.block}`];

		const at = `Being edited now, not sent yet: ${name} at rev ${one.rev}`;
		const count = one.edits.count === 0 ? "" : `, ${counted(one.edits.count, "edit", "edits")}`;

		return [
			...(changes === ""
				? [`${at}, laid out only. Nothing it says changed.`]
				: [`${at}${count}:`, changes]),
			`${Name} as it is now${hasPositions(one.source) ? ", with where each box is under positions" : ""}:`,
			fenced(one.source, "mermaid"),
		];
	});

	const carries = `Their reply carries the ${told.length > 1 ? "diagrams" : "diagram"} as they send it.`;

	return told.map((lines, index) => (index === told.length - 1 ? [...lines, carries] : lines));
};

/**
 * What `read_ask` answers (docs/agent-tools.md, "Recall"): the ask in full, in plain text. A header
 * with its kind, title, id, project and version, when it opened, and when it closed and what it came
 * to or whose move it is, and what blocks the agent; what it shows now, block by block; its thread,
 * one line per turn; its open notes in full, and the ids of those settled, or once it is closed
 * every note in full; the move owed, when it is the agent's, or on a permission prompt a hook put
 * to the person (`hook`) that they dismissed, to make the call again for the terminal; the
 * diagrams the person's last reply edited, while the agent owes a move on it or once it approved
 * them (`leftDiagrams`); and, of a review, what people are editing in its room before they reply
 * (`working`, which `readAsk` reads only while it is their move, so the two never show together),
 * each diffed from the source its store compared it with. Dates are short, and read against `now`.
 * Each reply's diagrams are diffed once for all of it (`editsOnce`).
 */
export const renderAsk = (
	ask: Ask,
	now: string,
	hook: Hook | null = null,
	working: ReadonlyArray<Working> = [],
): string => {
	const opened = `Opened ${dayOf(ask.createdAt, now)}`;
	const edits = editsOnce(ask);

	const header = [
		[
			`${ask.kind} ${titled(ask)} (${ask.id})`,
			...(ask.project === undefined ? [] : [ask.project]),
			`version ${ask.version}`,
		].join(" · "),
		ask.status === "closed"
			? `${opened}; closed ${dayOf(ask.closedAt ?? ask.updatedAt, now)}: ${cameTo(ask, edits)}.${goneAfter(ask)}`
			: `${opened}; open, ${whoseMove(ask)}.`,
		...(ask.blocking === undefined ? [] : [`Blocking: ${ask.blocking}`]),
	];

	const thread = ask.thread.map(
		(entry, index) => `${dayOf(entry.at, now)} · ${oneLine(turnText(ask, index + 1, edits))}`,
	);

	return [
		header,
		...shownText(ask),
		...(thread.length === 0 ? [] : [["Thread:", ...thread]]),
		...notesText(ask, edits),
		...nextFor(ask, edits),
		...leftDiagrams(ask, edits),
		...(ask.kind === "review" || ask.kind === "update" ? workingText(ask, working) : []),
		...(hook === "permission" && dismissed(ask) ? [[`They dismissed it ${IN_THE_TERMINAL}`]] : []),
	]
		.map((lines) => lines.join("\n"))
		.join("\n\n");
};
