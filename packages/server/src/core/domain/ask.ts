import {
	type Actor,
	type Ask,
	type AskKind,
	type AskStatus,
	type Audience,
	type Block,
	type BriefingInput,
	type BriefingPrompt,
	type Entry,
	foldBriefing,
	foldNotes,
	hasWords,
	MAX_TOP_POINTS,
	numberBriefing,
	type Question,
	type QuestionAnswer,
	type QuestionInput,
	questionKey,
	type QuestionPrompt,
	type Reply,
	respondedProblem,
	type Revised,
	type ReviewInput,
	type ReviewPrompt,
	type UpdateAskInput,
	verdictProblem,
} from "@loopbacktools/contract";
import { Effect } from "effect";
import { AskChanged, AskClosed, ContentInvalid, NotYourTurn, ReplyInvalid } from "./errors.ts";

/** An ask as the space stores it: everything but its thread and whether an agent is waiting. */
export type AskRecord = AskHead &
	(
		| { readonly kind: "question"; readonly prompt: QuestionPrompt }
		| { readonly kind: "review"; readonly prompt: ReviewPrompt }
		| { readonly kind: "briefing"; readonly prompt: BriefingPrompt }
	);

interface AskHead {
	readonly id: string;
	/** What a retried call is recognised by. See `fingerprint`. */
	readonly key: string;
	readonly status: AskStatus;
	/**
	 * Which version of what the ask shows it is at, counting from 1. A reply names the version it
	 * answers, and one naming another is refused.
	 */
	readonly version: number;
	/** What the agent can't carry on with until the person answers, when it said. */
	readonly blocking: string | null;
	readonly project: string | null;
	readonly client: string | null;
	/** Whose agent asked, when the deployment's gate knows. */
	readonly raisedBy: Actor | null;
	/**
	 * Who its asker shares it with beyond themselves; none on an ask from before audiences, which
	 * only the workspace's store holds.
	 */
	readonly audience: Audience | null;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt: string | null;
	/** The last time an agent call was blocked on this ask. */
	readonly lastWaitedAt: string | null;
	/** Until when an agent polling it as a background task shows as following it, if one is. */
	readonly followedUntil: string | null;
}

/** One turn of a thread as stored, with whether a human reply has been handed to an agent. */
export interface EntryRecord {
	readonly askId: string;
	readonly seq: number;
	readonly entry: Entry;
	readonly deliveredAt: string | null;
}

/** How long a retried call may still join the ask it opened, measured from its last wait. */
export const REATTACH_WINDOW_MS = 60 * 60 * 1000;

/**
 * Whether a call that opens an ask may open a new one. `"open"`, as a call without a mode is: it
 * opens one, or rejoins the ask a retried call opened. `"continue"`: it only carries on what is
 * already started, and rejoins the ask a retried call opened, as any call does. Any other call opens
 * nothing and writes nothing. A review's next round is no new ask: it is `update_ask` on the review.
 */
export type OpenMode = "open" | "continue";

/**
 * The most an agent's opening or answer may hold, as JSON. Each is one SQLite row, which holds at
 * most 2 MB, and the snapshot an inbox starts from carries every open ask in one WebSocket frame.
 */
export const MAX_ASK_BYTES = 256 * 1024;

/**
 * Refuses what an agent sends when it is too large to keep and show, with advice that fits what it
 * was sending: an ask can be split into several, an answer can only show less.
 */
export const checkSize = (
	content: unknown,
	advice = "Show the part that matters.",
): Effect.Effect<void, ContentInvalid> => {
	const bytes = new TextEncoder().encode(JSON.stringify(content)).byteLength;
	return bytes <= MAX_ASK_BYTES
		? Effect.void
		: Effect.fail(
				new ContentInvalid({
					reason: `This is too large to show: ${Math.ceil(bytes / 1024)} KiB, where the most is ${MAX_ASK_BYTES / 1024} KiB. ${advice}`,
				}),
			);
};

/**
 * Why the questions can't be asked together, if they can't: two questions named alike, or a
 * recommendation that isn't among its question's options. The contract holds the rest: how many
 * questions, how many options, and how long a header may be.
 */
const questionsProblem = (questions: readonly Question[]): string | undefined => {
	const keys = questions.map(questionKey);
	for (const [index, question] of questions.entries()) {
		const number = index + 1;
		const named = keys.indexOf(keys[index] ?? "");
		if (named !== index) {
			const other = questions[named];
			return other?.header === undefined
				? `Question ${number}'s header "${question.header}" is how question ${named + 1}, which has none, is named. Give it another.`
				: question.header === undefined
					? `Question ${named + 1}'s header "${other.header}" is how question ${number}, which has none, is named. Give it another.`
					: `Questions ${named + 1} and ${number} share the header "${question.header}". Give each its own.`;
		}
		const { recommended } = question;
		if (
			recommended !== undefined &&
			!(question.options ?? []).some((option) => option.label === recommended)
		) {
			return `Question ${number} recommends "${recommended}", which is not one of its options.`;
		}
	}
	return undefined;
};

/**
 * Questions as they open, or as a move changes them, refused when two are named alike or a
 * recommendation names no option.
 */
export const questionPrompt = (
	input: Pick<QuestionInput, "questions" | "context">,
): Effect.Effect<QuestionPrompt, ContentInvalid> => {
	const problem = questionsProblem(input.questions);
	return problem === undefined
		? Effect.succeed({
				questions: input.questions,
				...(input.context === undefined ? {} : { context: input.context }),
			})
		: Effect.fail(new ContentInvalid({ reason: problem }));
};

/** The pictures a question ask's choices show. */
export const choiceImages = (questions: readonly Question[]): Shows[] =>
	questions.flatMap((question) =>
		(question.options ?? []).flatMap((option): Shows[] =>
			option.image === undefined ? [] : [{ uploadId: option.image, kind: "image" }],
		),
	);

export const reviewPrompt = (
	input: Pick<ReviewInput, "title" | "content" | "summary">,
): ReviewPrompt => ({
	title: input.title,
	content: input.content,
	...(input.summary === undefined ? {} : { summary: input.summary }),
});

/** A briefing as it opens, its points numbered; refused when it holds more than the inbox shows. */
export const briefingPrompt = (
	input: BriefingInput,
): Effect.Effect<BriefingPrompt, ContentInvalid> => {
	const count = input.sections.reduce((sum, section) => sum + section.points.length, 0);
	return count <= MAX_TOP_POINTS
		? Effect.succeed(numberBriefing(input))
		: Effect.fail(
				new ContentInvalid({
					reason: `This briefing has ${count} points, where the most is ${MAX_TOP_POINTS}. Split it into several briefings, or group points as sub-points once the person replies.`,
				}),
			);
};

/** What an ask shows, by its kind: what a move on it may change. */
export type Shown =
	| { readonly kind: "question"; readonly prompt: QuestionPrompt }
	| { readonly kind: "review"; readonly prompt: ReviewPrompt }
	| { readonly kind: "briefing"; readonly prompt: BriefingPrompt };

/**
 * The kinds of ask each field of a move is for. Every field but the ask's id and the message is
 * listed, so a field added to `UpdateAskInput` is refused on every kind until it is placed here.
 */
const FIELD_KINDS = {
	questions: ["question"],
	context: ["question"],
	title: ["review"],
	summary: ["review"],
	content: ["review"],
	blocking: ["question", "review"],
	notes: ["review"],
} as const satisfies Readonly<
	Record<Exclude<keyof UpdateAskInput, "askId" | "message">, readonly AskKind[]>
>;

/** Kinds of ask named in the plural, as a refusal lists them: "questions and reviews". */
const kindsNamed = (kinds: readonly AskKind[]): string => {
	const plural = kinds.map((kind) => `${kind}s`);
	return plural.length <= 1
		? (plural[0] ?? "")
		: `${plural.slice(0, -1).join(", ")} and ${plural.at(-1)}`;
};

/** Why a move doesn't fit the kind of ask it is on, if it doesn't: the first field for another kind. */
export const fieldsProblem = (kind: AskKind, input: UpdateAskInput): string | undefined => {
	for (const [field, kinds] of Object.entries(FIELD_KINDS) as [
		keyof typeof FIELD_KINDS,
		readonly AskKind[],
	][]) {
		if (input[field] !== undefined && !kinds.includes(kind)) {
			return `"${field}" is for ${kindsNamed(kinds)}, and this ask is a ${kind}.`;
		}
	}
	return undefined;
};

/**
 * What the ask shows once the move is made: each field the move sends replaces its part of what
 * the ask showed. Questions are refused as opening them would refuse them. The move's fields must
 * already fit the ask's kind (`fieldsProblem`).
 */
export const shownAfter = (
	shown: Shown,
	input: UpdateAskInput,
): Effect.Effect<Shown, ContentInvalid> => {
	switch (shown.kind) {
		case "question": {
			if (input.questions === undefined && input.context === undefined) {
				return Effect.succeed(shown);
			}
			const context = input.context ?? shown.prompt.context;
			return Effect.map(
				questionPrompt({
					questions: input.questions ?? shown.prompt.questions,
					...(context === undefined ? {} : { context }),
				}),
				(prompt): Shown => ({ kind: "question", prompt }),
			);
		}
		case "review": {
			const summary = input.summary ?? shown.prompt.summary;
			return Effect.succeed({
				kind: "review",
				prompt: reviewPrompt({
					title: input.title ?? shown.prompt.title,
					content: input.content ?? shown.prompt.content,
					...(summary === undefined ? {} : { summary }),
				}),
			});
		}
		case "briefing":
			return Effect.succeed(shown);
	}
};

/** What blocks the agent once the move is made: an empty `blocking` clears it. */
export const blockingAfter = (blocking: string | null, input: UpdateAskInput): string | null =>
	input.blocking === undefined ? blocking : input.blocking === "" ? null : input.blocking;

/** The ask showing what a move made of it: the same kind, so its prompt is that kind's. */
export const withShown = (record: AskRecord, shown: Shown): AskRecord => {
	if (record.kind === "question" && shown.kind === "question") {
		return { ...record, prompt: shown.prompt };
	}
	if (record.kind === "review" && shown.kind === "review")
		return { ...record, prompt: shown.prompt };
	return record;
};

/** The ask as it stood at its version `version`, as a move that replaces it keeps it. */
export const replacedOf = (shown: Shown, version: number): Revised | undefined => {
	switch (shown.kind) {
		case "question":
			return { kind: "question", version, prompt: shown.prompt };
		case "review":
			return { kind: "review", version, prompt: shown.prompt };
		case "briefing":
			return undefined;
	}
};

/** An upload an ask shows, and the kind of upload what shows it takes. */
export interface Shows {
	readonly uploadId: string;
	readonly kind: "image" | "video";
}

/** The uploads a set of blocks shows: images in image blocks, and videos in video blocks. */
export const uploadsIn = (blocks: readonly Block[]): Shows[] =>
	blocks.flatMap((block): Shows[] =>
		block.type === "image" || block.type === "video"
			? [{ uploadId: block.uploadId, kind: block.type }]
			: [],
	);

/**
 * Why a set of blocks can't be shown, if it can't: an image that gives its width without its height,
 * or the other way round, or whose regions share an id or reach past its width or height. The
 * contract holds the rest: how many regions, and how long an id or a label may be.
 */
export const blocksProblem = (blocks: readonly Block[]): string | undefined => {
	for (const [index, block] of blocks.entries()) {
		if (block.type !== "image") continue;
		const number = index + 1;
		const { width, height } = block;
		if ((width === undefined) !== (height === undefined)) {
			const given = width === undefined ? "height" : "width";
			const missing = width === undefined ? "width" : "height";
			return `Block ${number} gives its ${given} without its ${missing}: give both, or neither.`;
		}
		const ids = new Set<string>();
		for (const region of block.regions ?? []) {
			if (ids.has(region.id)) {
				return `Block ${number} has two regions with the id "${region.id}". Give each its own.`;
			}
			ids.add(region.id);
			if (width !== undefined && region.x + region.width > width) {
				return `Region "${region.id}" of block ${number} reaches past the image's width, ${width}.`;
			}
			if (height !== undefined && region.y + region.height > height) {
				return `Region "${region.id}" of block ${number} reaches past the image's height, ${height}.`;
			}
		}
	}
	return undefined;
};

/**
 * The ask in its wire shape. `owner` is the person whose store holds it, which it names; an ask in
 * the workspace's store, from before people had stores of their own, names no one.
 */
export const toAsk = (
	record: AskRecord,
	thread: readonly EntryRecord[],
	waiting: boolean,
	owner: string | undefined,
): Ask => {
	const common = {
		id: record.id,
		status: record.status,
		version: record.version,
		...(record.blocking === null ? {} : { blocking: record.blocking }),
		waiting,
		thread: thread.map((row) => row.entry),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		...(record.project === null ? {} : { project: record.project }),
		...(record.client === null ? {} : { client: record.client }),
		...(record.raisedBy === null ? {} : { raisedBy: record.raisedBy }),
		...(owner === undefined ? {} : { owner }),
		...(record.audience === null ? {} : { audience: record.audience }),
		...(record.closedAt === null ? {} : { closedAt: record.closedAt }),
	};
	switch (record.kind) {
		case "question":
			return { kind: "question", prompt: record.prompt, ...common };
		case "review":
			return { kind: "review", prompt: record.prompt, ...common };
		case "briefing":
			return { kind: "briefing", prompt: record.prompt, ...common };
	}
};

/**
 * Where an ask stands once a reply lands: open for the agent after a follow-up or a request for
 * changes, or after replies on a briefing that leave a point unresolved; closed otherwise.
 */
export const statusAfter = (
	record: AskRecord,
	thread: readonly Entry[],
	reply: Reply,
): AskStatus => {
	if (reply.outcome === "follow_up" || reply.outcome === "changes_requested") {
		return "awaiting_agent";
	}
	if (reply.outcome !== "responded" || record.kind !== "briefing") return "closed";
	const after = foldBriefing(record.prompt, [...thread, { author: "human", reply, at: "" }]);
	return after.resolved ? "closed" : "awaiting_agent";
};

/**
 * Why answers don't fit the questions they answer, if they don't: every question is answered once,
 * by its key, with a choice or some text, its choices among those it offers, and only one unless it
 * takes several. Questions are named to the person by their number, as the inbox shows them.
 */
const answersProblem = (
	questions: readonly Question[],
	answers: readonly QuestionAnswer[],
): string | undefined => {
	const keys = questions.map(questionKey);
	const given = new Map<number, QuestionAnswer>();
	for (const answer of answers) {
		const index = keys.indexOf(answer.question);
		if (index === -1) return `This ask has no question "${answer.question}".`;
		if (given.has(index)) return `Question ${index + 1} is answered more than once.`;
		given.set(index, answer);
	}
	for (const [index, question] of questions.entries()) {
		const number = index + 1;
		const answer = given.get(index);
		const selected = answer?.selected ?? [];
		if (selected.length === 0 && !hasWords(answer?.text)) {
			return `Question ${number} needs a choice or some text.`;
		}
		const offered = new Set((question.options ?? []).map((option) => option.label));
		const unknown = selected.filter((label) => !offered.has(label));
		if (unknown.length > 0) {
			return `Not among question ${number}'s choices: ${unknown.map((l) => `"${l}"`).join(", ")}.`;
		}
		if (new Set(selected).size !== selected.length) {
			return `Question ${number} has a choice selected more than once.`;
		}
		if (question.multiSelect !== true && selected.length > 1) {
			return `Question ${number} takes one choice.`;
		}
	}
	return undefined;
};

/**
 * Whether a person may make this reply now. The rules the contract cannot state as a schema:
 * whose turn it is, which outcomes fit which kind, that an answer or a verdict is to the version the
 * ask is at, that answers fit every question, that a verdict's notes fit what that version shows and
 * its replies the notes the review has, and that replies on a briefing fit its points. Any ask may
 * be dismissed even while the agent owes a move, so one whose agent has gone never stays open for
 * good.
 */
export const checkReply = (
	record: AskRecord,
	thread: readonly Entry[],
	reply: Reply,
): Effect.Effect<void, AskClosed | NotYourTurn | AskChanged | ReplyInvalid> => {
	if (record.status === "closed") return Effect.fail(new AskClosed({ askId: record.id }));
	if (record.status === "awaiting_agent" && reply.outcome !== "dismissed") {
		return Effect.fail(new NotYourTurn({ askId: record.id, turn: "agent" }));
	}
	const invalid = (reason: string) => Effect.fail(new ReplyInvalid({ reason }));
	switch (reply.outcome) {
		case "dismissed":
			return Effect.void;
		case "follow_up":
			return record.kind === "briefing"
				? invalid("A briefing takes replies on its points, not a question back: write on a point.")
				: Effect.void;
		case "responded": {
			if (record.kind !== "briefing") {
				return invalid(`"responded" is a reply to a briefing, and this ask is a ${record.kind}.`);
			}
			const problem = respondedProblem(record.prompt, thread, reply);
			return problem === null ? Effect.void : invalid(problem);
		}
		case "approved":
		case "changes_requested": {
			if (record.kind !== "review") {
				return invalid(
					`"${reply.outcome}" is a reply to a review, and this ask is a ${record.kind}.`,
				);
			}
			if (reply.version !== record.version) {
				return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
			}
			// The version the verdict names is the one the ask is at, so its notes are on what it shows.
			const problem = verdictProblem(record.prompt.content, foldNotes(thread), reply);
			return problem === null ? Effect.void : invalid(problem);
		}
		case "answered": {
			if (record.kind !== "question") {
				return invalid(`"answered" is a reply to a question, and this ask is a ${record.kind}.`);
			}
			if (reply.version !== record.version) {
				return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
			}
			const problem = answersProblem(record.prompt.questions, reply.answers);
			return problem === undefined ? Effect.void : invalid(problem);
		}
	}
};

/** Object keys sorted at every depth, so equal inputs serialise equally however they were built. */
const canonical = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, field]) => field !== undefined)
			.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, field]) => [key, canonical(field)]),
	);
};

/** Whether two messages hold the same, however their keys are ordered. */
export const equivalent = (a: unknown, b: unknown): boolean =>
	JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/**
 * What identifies a call as a retry of one already made: the hex SHA-256 of what was asked, by
 * which client, for which project. Equal inputs from another session share it too, which is why a
 * match only counts inside `REATTACH_WINDOW_MS`.
 */
export const fingerprint = (subject: unknown): Effect.Effect<string> =>
	sha256(JSON.stringify(canonical(subject)));

/** The hex SHA-256 of some text: how secrets are kept at rest, and how asks are fingerprinted. */
export const sha256 = (text: string): Effect.Effect<string> =>
	Effect.promise(async () => {
		const digest = new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
		);
		return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	});
