/**
 * Messages older revisions of the contract wrote, as the latest revision reads them: what a space
 * stored then, and what older code still sends, an inbox page loaded before a deploy or a Worker
 * still on older code. Each upgrade takes a message as revision `revision` wrote it and answers it
 * as the latest revision has it, ready to be decoded. Anything it doesn't recognise it leaves as it
 * is, so a message that was never valid still fails to decode. See docs/versioned-messages.md and
 * docs/agent-tools.md, "Revision 4 and what's stored".
 *
 * Revision 4 asks several questions at once: a question's single `question`, `options` and
 * `multiple` become `questions[0]`, and an answer's `selected` and `text` become the answer to it,
 * question "1", on the ask's first version. What the agent said in its turn, its `answer`, is its
 * `message`. A review's verdict names the version it is on, its first, and says what it says in a
 * `comment`: an approval's `note`, or a request for changes' `feedback`. A review revises no other:
 * its next round is its own next version, so its `revises` is gone.
 *
 * Revision 4 has no briefings: what the person wants to talk about, they leave a note on. A briefing
 * reads as the closed review it would have been, its points listed in one markdown block, each reply
 * on a point a note quoting the point's title, and each answer on one a reply on its note.
 */

import { escapeMarkup } from "./anchors.ts";
import { noteId } from "./notes.ts";
import { hasWords } from "./words.ts";

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The revision that asks several questions at once, and answers each. */
const SEVERAL_QUESTIONS = 4;

/** Whether a question's prompt or opening is as revisions 1 to 3 wrote it: one question, not nested. */
const holdsOneQuestion = (written: Fields): boolean =>
	typeof written["question"] === "string" && !("questions" in written);

/** A question's prompt or opening input, its one question moved into `questions`. */
const severalQuestions = (written: Fields): Fields => {
	const { question, options, multiple, ...rest } = written;
	return {
		questions: [
			{
				question,
				...(Array.isArray(options) && options.length > 0 ? { options } : {}),
				...(multiple === true ? { multiSelect: true } : {}),
			},
		],
		...rest,
	};
};

/** The revision whose verdicts on a review name its version, and say their words in `comment`. */
const ROUNDS = 4;

/**
 * A verdict on a review from before revision 4, on the review's first version, its words moved from
 * `field` into `comment`. One that already names a version is left as it was.
 */
const verdictOnFirst = (verdict: Fields, field: "note" | "feedback"): Fields => {
	if ("version" in verdict) return verdict;
	const { [field]: words, ...rest } = verdict;
	return { ...rest, version: 1, ...(words === undefined ? {} : { comment: words }) };
};

/**
 * A reply the person gave, as revision `revision` wrote it. An answer from before revision 4 is to
 * the one question its ask held, named "1", on the ask's first version; an approval's note and a
 * request for changes' feedback are comments, on the review's first version. Every other reply is
 * left as it was.
 */
export const upgradeReply = (reply: unknown, revision: number): unknown => {
	if (!isFields(reply)) return reply;
	if (revision < ROUNDS && reply["outcome"] === "approved") return verdictOnFirst(reply, "note");
	if (revision < ROUNDS && reply["outcome"] === "changes_requested") {
		return verdictOnFirst(reply, "feedback");
	}
	if (revision >= SEVERAL_QUESTIONS || reply["outcome"] !== "answered") return reply;
	if (!Array.isArray(reply["selected"])) return reply;
	// Anything else it holds stays where it was, for the reader to refuse as it would have.
	const { selected, text, ...rest } = reply;
	return {
		...rest,
		version: 1,
		answers: [{ question: "1", selected, ...(text === undefined ? {} : { text }) }],
	};
};

/**
 * The revision that names what the agent said in its turn `message`, and keeps nothing beside it:
 * what it showed with an answer is shown in the ask itself, as its next version.
 */
const AGENT_MESSAGES = 4;

/** Code as markdown shows it, fenced by more backticks than any run it holds. */
const fenced = (code: string, language: string): string => {
	const longest = Math.max(0, ...Array.from(code.matchAll(/`+/g), (run) => run[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}${language}\n${code}\n${fence}`;
};

/**
 * What blocks from before revision 4 showed, as markdown: prose as it is, code and a diff fenced.
 * An image has no place in markdown, so it is left out.
 */
const markdownOf = (blocks: unknown): string[] =>
	(Array.isArray(blocks) ? blocks : []).flatMap((block): string[] => {
		if (!isFields(block)) return [];
		const { type, text, code, diff, language } = block;
		if (type === "markdown" && typeof text === "string") return [text];
		if (type === "code" && typeof code === "string") {
			return [fenced(code, typeof language === "string" ? language : "")];
		}
		if (type === "diff" && typeof diff === "string") return [fenced(diff, "diff")];
		return [];
	});

/**
 * A turn of an ask's thread, as revision `revision` wrote it: a reply in it is upgraded, and the
 * agent's `answer` from before revision 4 is its `message`, with anything it showed beside it, its
 * `content`, as markdown after it.
 */
export const upgradeEntry = (entry: unknown, revision: number): unknown => {
	if (!isFields(entry)) return entry;
	if (entry["author"] === "human" && "reply" in entry) {
		return { ...entry, reply: upgradeReply(entry["reply"], revision) };
	}
	if (entry["author"] === "agent" && revision < AGENT_MESSAGES) {
		if (!("answer" in entry) && !("content" in entry)) return entry;
		const { answer, content, ...rest } = entry;
		const said = [...(typeof answer === "string" ? [answer] : []), ...markdownOf(content)];
		return said.length === 0 ? rest : { ...rest, message: said.join("\n\n") };
	}
	return entry;
};

/** The kind of ask revision 4 took away, which it reads as a review. */
const BRIEFING = "briefing";

/**
 * Whether a stored ask of kind `kind` is upgraded together with its thread, as a briefing is: what
 * its review shows lists the points the agent added while answering, and each turn of its thread
 * names the notes the turns before it made, so neither its row nor an entry reads on its own. A store
 * reads such an ask's row and its entries together, and upgrades them as one message (`upgradeAsk`).
 */
export const upgradesWithThread = (kind: unknown): boolean => kind === BRIEFING;

/** A point of a briefing, as its prompt or the agent's answer wrote it, and the points beneath it. */
interface BriefingPoint {
	readonly id: string;
	readonly title: string;
	readonly detail: string | undefined;
	/** What the point showed beside its detail, as markdown. */
	readonly shown: readonly string[];
	readonly points: BriefingPoint[];
}

const pointOf = (written: unknown): BriefingPoint | undefined =>
	isFields(written) && typeof written["id"] === "string" && typeof written["title"] === "string"
		? {
				id: written["id"],
				title: written["title"],
				detail: typeof written["detail"] === "string" ? written["detail"] : undefined,
				shown: markdownOf(written["content"]),
				points: [],
			}
		: undefined;

const pointsIn = (written: unknown): BriefingPoint[] =>
	Array.isArray(written) ? written.flatMap((point) => pointOf(point) ?? []) : [];

/**
 * A point's heading in the review's block: `**3. Its title**`, the title shown as it was written, so
 * a note's quote of it is in the block as the person reads it.
 */
const pointHeading = (point: BriefingPoint): string =>
	`**${point.id}. ${escapeMarkup(point.title)}**`;

/** A point as the review's block lists it: its heading, its detail and what it showed, then each point beneath it. */
const pointText = (point: BriefingPoint): string[] => {
	const detail = point.detail?.trim() ?? "";
	return [
		pointHeading(point),
		...(detail === "" ? [] : [detail]),
		...point.shown,
		...point.points.flatMap(pointText),
	];
};

/**
 * A briefing's thread as its review's, entry for entry, each already upgraded on its own. Each reply
 * on its points is a verdict on the review's first version: the first words on a point are a new note
 * on it, quoting its title in the review's one block, and later words a reply on that note. Resolving
 * a point resolves the notes on it and on every point beneath it; a reply that says nothing more
 * accepts the points it resolved, as an approval. The agent's answer on a point is its reply on the
 * point's note, or, on a point nobody wrote on, its message, naming the point.
 */
const reviewThread = (
	points: ReadonlyMap<string, BriefingPoint>,
	thread: readonly unknown[],
): unknown[] => {
	/** Each note by the point it is on, in the order they were made. */
	const notes = new Map<string, string>();
	return thread.map((entry) => {
		if (!isFields(entry)) return entry;
		if (entry["author"] === "agent") {
			const { point: id, points: _, content: __, message, ...rest } = entry;
			const point = typeof id === "string" ? points.get(id) : undefined;
			const note = point === undefined ? undefined : notes.get(point.id);
			if (typeof message !== "string") return rest;
			if (note !== undefined) return { ...rest, notes: [{ id: note, reply: message }] };
			return {
				...rest,
				message: point === undefined ? message : `${pointHeading(point)}\n\n${message}`,
			};
		}
		const { reply } = entry;
		if (!isFields(reply) || reply["outcome"] !== "responded" || !Array.isArray(reply["points"])) {
			return entry;
		}
		const items = reply["points"].filter(isFields);
		const made: Fields[] = [];
		const replies = new Map<string, Fields>();
		for (const item of items) {
			const point = typeof item["point"] === "string" ? points.get(item["point"]) : undefined;
			const text = item["text"];
			if (point === undefined || typeof text !== "string" || !hasWords(text)) continue;
			const note = notes.get(point.id);
			if (note === undefined) {
				notes.set(point.id, noteId(notes.size));
				made.push({ on: { block: 1, quote: point.title }, text });
			} else {
				replies.set(note, { note, text });
			}
		}
		const resolving = items.flatMap((item) =>
			item["resolved"] === true && typeof item["point"] === "string" ? [item["point"]] : [],
		);
		for (const [point, note] of notes) {
			if (!resolving.some((id) => point === id || point.startsWith(`${id}.`))) continue;
			replies.set(note, { ...(replies.get(note) ?? { note }), resolved: true });
		}
		const replied = [...notes.values()].flatMap((note) => replies.get(note) ?? []);
		return {
			...entry,
			reply: {
				outcome: made.length === 0 && replied.length === 0 ? "approved" : "changes_requested",
				version: 1,
				...(made.length === 0 ? {} : { notes: made }),
				...(replied.length === 0 ? {} : { replies: replied }),
			},
		};
	});
};

/**
 * A briefing, its thread already upgraded entry by entry, as the closed review revision 4 reads it
 * as: its title and summary, and one markdown block listing each section's title as a heading and
 * each point as `**3. Its title**` and its detail, with the points the agent added while answering
 * beneath their parent. What a point showed beside its detail follows it, as markdown. It is closed,
 * when it was last updated if it was still open. One whose prompt isn't a briefing's is left as it
 * was, for the reader to refuse.
 */
const reviewOfBriefing = (ask: Fields, thread: readonly unknown[] | undefined): Fields => {
	const { prompt } = ask;
	if (!isFields(prompt) || typeof prompt["title"] !== "string") return ask;
	const sections = Array.isArray(prompt["sections"]) ? prompt["sections"].filter(isFields) : [];
	const listed = sections.map((section) => ({
		title: section["title"],
		points: pointsIn(section["points"]),
	}));
	const points = new Map<string, BriefingPoint>();
	const add = (point: BriefingPoint) => {
		points.set(point.id, point);
		for (const beneath of point.points) add(beneath);
	};
	for (const section of listed) for (const point of section.points) add(point);
	for (const entry of thread ?? []) {
		if (!isFields(entry) || entry["author"] !== "agent" || typeof entry["point"] !== "string") {
			continue;
		}
		const parent = points.get(entry["point"]);
		for (const point of pointsIn(entry["points"])) {
			parent?.points.push(point);
			add(point);
		}
	}
	const text = listed
		.flatMap((section) => [
			...(typeof section.title === "string" && hasWords(section.title)
				? [`## ${escapeMarkup(section.title)}`]
				: []),
			...section.points.flatMap(pointText),
		])
		.join("\n\n");
	const { thread: _, ...rest } = ask;
	return {
		...rest,
		kind: "review",
		prompt: {
			title: prompt["title"],
			content: [{ type: "markdown", text }],
			...(typeof prompt["summary"] === "string" ? { summary: prompt["summary"] } : {}),
		},
		version: 1,
		status: "closed",
		closedAt: typeof ask["closedAt"] === "string" ? ask["closedAt"] : ask["updatedAt"],
		...(thread === undefined ? {} : { thread: reviewThread(points, thread) }),
	};
};

/**
 * An ask as revision `revision` wrote it: a space's stored row with its prompt parsed, or the ask as
 * a message, thread and all. An ask from before versions is at its first, a review from before
 * rounds revises no other, and a review that doesn't say it is a plan's isn't one. A briefing is the
 * closed review revision 4 reads it as, read with its thread (`upgradesWithThread`).
 *
 * A stored ask's revision is the newest any of it was written at, its thread included, so a question
 * opened at revision 3 and answered since is stamped 4 while its prompt is still the one revision 3
 * wrote. A question's prompt is therefore upgraded by its shape, which says which revision wrote it:
 * one that holds a single `question` and no `questions` is from before revision 4, whatever the stamp.
 * A briefing is upgraded by its kind, which no later revision has.
 */
export const upgradeAsk = (ask: unknown, revision: number): unknown => {
	if (!isFields(ask)) return ask;
	const { prompt } = ask;
	const thread = Array.isArray(ask["thread"])
		? ask["thread"].map((entry) => upgradeEntry(entry, revision))
		: undefined;
	if (upgradesWithThread(ask["kind"])) return notAPlan(reviewOfBriefing(ask, thread));
	const oneQuestion = ask["kind"] === "question" && isFields(prompt) && holdsOneQuestion(prompt);
	const { revises: _, ...unrevised } = ask;
	return notAPlan({
		...(revision < ROUNDS && ask["kind"] === "review" ? unrevised : ask),
		...(oneQuestion ? { prompt: severalQuestions(prompt) } : {}),
		...(revision < SEVERAL_QUESTIONS && !("version" in ask) ? { version: 1 } : {}),
		...(thread === undefined ? {} : { thread }),
	});
};

/**
 * A review that doesn't say whether it is a plan's, as every review before plan mode's hook doesn't:
 * none of them is. Only the plan-mode hook opens a plan's review.
 */
const notAPlan = (ask: Fields): Fields =>
	ask["kind"] === "review" && !("plan" in ask) ? { ...ask, plan: false } : ask;

/**
 * What an agent opened a question with, as revision `revision` wrote it: its one question becomes
 * `questions[0]`, beside its context and project.
 */
export const upgradeQuestionInput = (input: unknown, revision: number): unknown =>
	revision < SEVERAL_QUESTIONS && isFields(input) && holdsOneQuestion(input)
		? severalQuestions(input)
		: input;
