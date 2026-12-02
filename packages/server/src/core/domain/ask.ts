import {
	answersProblem,
	ASK_SOMETHING,
	bytesOf,
	hasWords,
	MAX_ASK_BYTES,
	permissionsOf,
	questionKey,
	verdictProblem,
} from "@loopbacktools/contract";
import type {
	ActionInput,
	ActionPrompt,
	Actor,
	Answered,
	Ask,
	AskCommon,
	AskEvent,
	AskKind,
	AskStatus,
	Audience,
	Block,
	EditedDiagram,
	Entry,
	FollowUp,
	Read,
	Me,
	PermissionRequest,
	Permissions,
	Question,
	QuestionInput,
	QuestionPrompt,
	Reply,
	Revised,
	ReviewInput,
	ReviewPrompt,
	Shareable,
	UpdateAskInput,
	UpdateInput,
	UpdatePrompt,
	WorkingDiagram,
} from "@loopbacktools/contract";
import { Effect, Predicate } from "effect";
import {
	AskChanged,
	AskClosed,
	ContentInvalid,
	NotYourTurn,
	ReplyInvalid,
	ReplyTooLarge,
} from "./errors.ts";

/** Which hook opened an ask, when one did: plan mode's, or a permission prompt's. */
export type Hook = "plan" | "permission";

/** An ask as the space stores it: everything but its thread and whether an agent is waiting. */
export type AskRecord = AskHead &
	(
		| { readonly kind: "question"; readonly prompt: QuestionPrompt }
		| { readonly kind: "review"; readonly prompt: ReviewPrompt }
		| { readonly kind: "action"; readonly prompt: ActionPrompt }
		| { readonly kind: "update"; readonly prompt: UpdatePrompt }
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
	/** Whose agent asked: the store's person, as the deployment's gate named them. */
	readonly raisedBy: Actor;
	/** Who its asker shares it with beyond themselves: `UNSHARED` as it opens. */
	readonly audience: Audience;
	/**
	 * What each person `audience` names was stamped with as it was shared with them, by their id:
	 * how many times they had left the workspace by then (`departures`). One shared it before they
	 * last left may no longer see it as one of its people (`audienceFor`). The stores' own: no
	 * answer, frame or change carries it.
	 */
	readonly audienceEpochs: Readonly<Record<string, number>>;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt: string | null;
	/** The last time an agent call was blocked on this ask. */
	readonly lastWaitedAt: string | null;
	/**
	 * Since when no agent has been seen waiting on it, on the person's move: its agent's last wait
	 * ended with no reply for it, or, on one a task opened, none has waited yet. `null` once one is
	 * seen waiting.
	 */
	readonly leftAt: string | null;
	/**
	 * The Loopback plugin's hook that opened the ask, when one did: a plan's review, or a permission
	 * prompt. What it shows is the hook's, and its decision reaches Claude Code through the hook alone.
	 */
	readonly hook: Hook | null;
	/**
	 * The tool call a permission prompt is about, as its hook passed it on, which the inbox draws:
	 * none on a permission prompt opened before it was kept, or too large to carry it. And the call an
	 * update telling of an auto-mode block tells of, which nothing shows, its input cut to fit an ask
	 * when it doesn't (`blockedCall`): it marks the update as one no agent follows (`unheard`). None
	 * on every other ask.
	 */
	readonly hookRequest: PermissionRequest | null;
}

/**
 * Whether no agent hears what is asked back on the ask: an update telling of a call auto mode blocked,
 * the one update that keeps a tool call, which no agent follows, as its hook's call answers at once.
 * No one may ask back on it (`permissionsOf`, `checkHeard`), and nothing is noted as waiting on it.
 */
export const unheard = (record: Pick<AskRecord, "kind" | "hookRequest">): boolean =>
	record.kind === "update" && record.hookRequest !== null;

/**
 * What an agent reads where a hook's tool call was: no agent's call names the Claude Code session
 * that made the call, and its input may hold what that session alone was given.
 */
export const WITHHELD = "The tool call shows in the person's inbox only, never to an agent.";

/** A permission prompt's prompt as an agent reads it: its question names the tool alone. */
const withheldQuestion = (prompt: QuestionPrompt, tool: string | undefined): QuestionPrompt => ({
	...prompt,
	context: WITHHELD,
	questions: prompt.questions.map((question) => ({
		...question,
		question: tool === undefined ? "Allow a tool call?" : `Use ${tool}?`,
	})),
});

/**
 * A record as any agent reads it: a permission prompt, by its hook, whatever of the call it kept
 * (`hookRequest` is null for one too large to keep it), with the call left out and its question
 * naming the tool alone; and an auto mode block's update with the call it tells of left out. What
 * an agent's search matches is this, so a word of a call finds nothing for an agent.
 */
export const recordForAgents = (record: AskRecord): AskRecord => {
	if (record.kind === "question" && record.hook === "permission") {
		return {
			...record,
			hookRequest: null,
			prompt: withheldQuestion(record.prompt, record.hookRequest?.tool),
		};
	}

	if (record.kind === "update" && unheard(record)) {
		return { ...record, prompt: { ...record.prompt, body: WITHHELD } };
	}

	return record;
};

/**
 * An ask as any agent reads it, as `recordForAgents` gives its record, by the hook that opened it:
 * every answer an agent's tool gives of it, its read, a change, a close and a reply, says this.
 */
export const askForAgents = (ask: Ask, hook: Hook | null): Ask => {
	if (ask.kind === "question" && (hook === "permission" || ask.permission !== undefined)) {
		const { permission, ...rest } = ask;

		return { ...rest, prompt: withheldQuestion(ask.prompt, permission?.tool) };
	}

	if (ask.kind === "update" && ask.blocked === true) {
		return { ...ask, prompt: { ...ask.prompt, body: WITHHELD } };
	}

	return ask;
};

/** What `person` was stamped with in `epochs`, a share's stamps by person: 0 for none. */
export const epochOf = (epochs: Readonly<Record<string, number>>, person: string): number =>
	(Object.hasOwn(epochs, person) ? epochs[person] : undefined) ?? 0;

/**
 * What who may do with an ask reads of its record, beside its owner and audience (`Shareable`):
 * whether a hook opened it, and whether no agent hears a question back on it.
 */
export const standingOf = (
	record: Pick<AskRecord, "kind" | "hook" | "hookRequest">,
): Required<Pick<Shareable, "hook" | "unheard">> => ({
	hook: record.hook !== null,
	unheard: unheard(record),
});

/**
 * One turn of a thread as stored, with whether a human reply has been handed to an agent, or voided,
 * so it never will be.
 */
export interface EntryRecord {
	readonly askId: string;
	readonly seq: number;
	readonly entry: Entry;
	readonly deliveredAt: string | null;
	/**
	 * When the end of its agent's turn voided the reply, on a permission prompt it closed, no call
	 * having taken it: it reaches nothing after, from any reader.
	 */
	readonly voidedAt: string | null;
	/** The plugin's id of the prompt the reply was handed to, until the turn ends. */
	readonly promptId: string | null;
}

/** Whether a human reply is still its agent's to take: handed to no call, and not voided. */
export const untaken = (row: EntryRecord): boolean =>
	row.deliveredAt === null && row.voidedAt === null;

/**
 * How long a retried call may still join the ask it opened, measured from its last wait: at least
 * this long, as what is written of the last wait may lag it (`rejoinableSince`).
 */
export const REATTACH_WINDOW_MS = 60 * 60 * 1000;

/**
 * How long an ask on its agent's move, one the person asked back on, asked changes on or said they
 * can't do, stays open once its agent has gone, at least: an hour from when the agent was last
 * there, or from the person's reply when no agent was there then, and never while a call made again
 * could still rejoin it (`goneDue`). A hook's ask closes by its own hour (`HOOK_TTL_MS`).
 */
export const AGENT_GONE_MS = 60 * 60 * 1000;

/** Why the space closed an ask on its agent's move whose agent had gone, as the person sees it. */
export const AGENT_GONE = "The agent didn't respond";

/**
 * Refuses what an agent sends when it is too large to keep and show, with advice that fits what it
 * was sending: an ask can be split into several, an answer can only show less.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
export const checkSize = <A>(
	content: A,
	advice = "Show the part that matters.",
): Effect.Effect<void, ContentInvalid> => {
	const bytes = bytesOf(content);

	return bytes <= MAX_ASK_BYTES
		? Effect.void
		: Effect.fail(
				new ContentInvalid({
					reason: `This is too large to show: ${Math.ceil(bytes / 1024)} KiB, where the most is ${MAX_ASK_BYTES / 1024} KiB. ${advice}`,
				}),
			);
};

/**
 * Refuses a person's reply larger than an ask may be, measured as an ask is: the reply as JSON, its
 * comment, its answers and their words, its notes and their words together.
 */
export const checkReplySize = (reply: Reply): Effect.Effect<void, ReplyTooLarge> => {
	const bytes = bytesOf(reply);

	return bytes <= MAX_ASK_BYTES
		? Effect.void
		: Effect.fail(
				new ReplyTooLarge({
					reason: `This reply is too large to keep: ${Math.ceil(bytes / 1024)} KiB, where the most is ${MAX_ASK_BYTES / 1024} KiB. Shorten it.`,
				}),
			);
};

/**
 * Why the questions can't be asked together, if they can't: two questions named alike, or a
 * recommendation that isn't among its question's options. The contract holds the rest: how many
 * questions, how many options, and how long a header may be.
 */
const questionsProblem = (questions: ReadonlyArray<Question>): string | undefined => {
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
		? Effect.succeed(
				input.context === undefined
					? { questions: input.questions }
					: { questions: input.questions, context: input.context },
			)
		: Effect.fail(new ContentInvalid({ reason: problem }));
};

/** The pictures a question ask's choices show. */
export const choiceImages = (questions: ReadonlyArray<Question>): Array<Shows> =>
	questions.flatMap((question) =>
		(question.options ?? []).flatMap((option): Array<Shows> =>
			option.image === undefined ? [] : [{ uploadId: option.image, kind: "image" }],
		),
	);

export const reviewPrompt = (
	input: Pick<ReviewInput, "title" | "content" | "summary">,
): ReviewPrompt =>
	input.summary === undefined
		? { title: input.title, content: input.content }
		: { title: input.title, content: input.content, summary: input.summary };

/** An action as it opens, or as a move changes it: what to do, and how, when it says. */
export const actionPrompt = (input: Pick<ActionInput, "title" | "steps">): ActionPrompt =>
	input.steps === undefined ? { title: input.title } : { title: input.title, steps: input.steps };

/** An update as it is sent, or as a move changes it: its line, and its body and content when given. */
export const updatePrompt = (
	input: Pick<UpdateInput, "title" | "body" | "content">,
): UpdatePrompt => {
	const told =
		input.body === undefined ? { title: input.title } : { title: input.title, body: input.body };

	return input.content === undefined ? told : { ...told, content: input.content };
};

/** What an ask shows, by its kind: what a move on it may change. */
export type Shown =
	| { readonly kind: "question"; readonly prompt: QuestionPrompt }
	| { readonly kind: "review"; readonly prompt: ReviewPrompt }
	| { readonly kind: "action"; readonly prompt: ActionPrompt }
	| { readonly kind: "update"; readonly prompt: UpdatePrompt };

/**
 * The kinds of ask each field of a move is for. Every field but the ask's id and the message is
 * listed, so a field added to `UpdateAskInput` is refused on every kind until it is placed here.
 */
const FIELD_KINDS = {
	questions: ["question"],
	context: ["question"],
	title: ["review", "action", "update"],
	summary: ["review"],
	content: ["review", "update"],
	steps: ["action"],
	body: ["update"],
	blocking: ["question", "review", "action"],
	notes: ["question", "review", "update"],
} as const satisfies Readonly<
	Record<Exclude<keyof UpdateAskInput, "askId" | "message">, ReadonlyArray<AskKind>>
>;

/** Whether a name is one of the fields of a move that `FIELD_KINDS` places. */
const isMoveField = (name: string): name is keyof typeof FIELD_KINDS =>
	Object.hasOwn(FIELD_KINDS, name);

/** A kind of ask with its article, as a refusal names it: "a question", "an action". */
const aKind = (kind: AskKind): string => `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind}`;

/** Kinds of ask named in the plural, as a refusal lists them: "questions and reviews". */
const kindsNamed = (kinds: ReadonlyArray<AskKind>): string => {
	const plural = kinds.map((kind) => `${kind}s`);

	return plural.length <= 1
		? (plural[0] ?? "")
		: `${plural.slice(0, -1).join(", ")} and ${plural.at(-1)}`;
};

/** What an agent's move may carry on a hook's ask: words, and moves on a plan's notes. */
const HOOK_FIELDS: ReadonlySet<string> = new Set(["askId", "message", "notes"]);

/**
 * Why an agent's move doesn't fit a hook's ask, if it doesn't: the first field that would change
 * what the ask shows, or what blocks the agent. What a hook's ask shows is the hook's, as Claude Code
 * gave it, so the person decides on the plan or the tool call Claude Code will act on: a plan's next
 * round comes through ExitPlanMode, and a permission prompt never changes.
 */
export const hookFieldsProblem = (
	record: Pick<AskRecord, "kind" | "hook" | "hookRequest">,
	input: UpdateAskInput,
): string | undefined => {
	const { hook } = record;

	// An update telling of a call auto mode blocked shows that call, as a hook's ask does.
	if (hook === null && !unheard(record)) {
		return undefined;
	}

	const given = Object.entries(input).find(
		([name, value]) => value !== undefined && !HOOK_FIELDS.has(name),
	)?.[0];

	if (given === undefined) {
		return undefined;
	}

	if (hook === null) {
		return `"${given}" isn't for an update auto mode's block told: it shows the call as Claude Code passed it.`;
	}

	return hook === "plan"
		? `"${given}" isn't for a plan's review: revise the plan and call ExitPlanMode again.`
		: `"${given}" isn't for a permission prompt: its question is the tool call's own.`;
};

/** Why a move doesn't fit the kind of ask it is on, if it doesn't: the first field for another kind. */
export const fieldsProblem = (kind: AskKind, input: UpdateAskInput): string | undefined => {
	for (const [field, kinds] of Object.entries<ReadonlyArray<AskKind>>(FIELD_KINDS)) {
		if (isMoveField(field) && input[field] !== undefined && !kinds.includes(kind)) {
			return `"${field}" is for ${kindsNamed(kinds)}, and this ask is ${aKind(kind)}.`;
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
			const questions = input.questions ?? shown.prompt.questions;

			return Effect.map(
				questionPrompt(context === undefined ? { questions } : { questions, context }),
				(prompt): Shown => ({ kind: "question", prompt }),
			);
		}

		case "review": {
			const summary = input.summary ?? shown.prompt.summary;
			const title = input.title ?? shown.prompt.title;
			const content = input.content ?? shown.prompt.content;

			return Effect.succeed({
				kind: "review",
				prompt: reviewPrompt(
					summary === undefined ? { title, content } : { title, content, summary },
				),
			});
		}

		case "action": {
			const steps = input.steps ?? shown.prompt.steps;
			const title = input.title ?? shown.prompt.title;

			return Effect.succeed({
				kind: "action",
				prompt: actionPrompt(steps === undefined ? { title } : { title, steps }),
			});
		}

		case "update": {
			const body = input.body ?? shown.prompt.body;
			const content = input.content ?? shown.prompt.content;
			const title = input.title ?? shown.prompt.title;
			const told = body === undefined ? { title } : { title, body };

			return Effect.succeed({
				kind: "update",
				prompt: updatePrompt(content === undefined ? told : { ...told, content }),
			});
		}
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

	if (record.kind === "review" && shown.kind === "review") {
		return { ...record, prompt: shown.prompt };
	}

	if (record.kind === "action" && shown.kind === "action") {
		return { ...record, prompt: shown.prompt };
	}

	if (record.kind === "update" && shown.kind === "update") {
		return { ...record, prompt: shown.prompt };
	}

	return record;
};

/** The ask as it stood at its version `version`, as a move that replaces it keeps it. */
export const replacedOf = (shown: Shown, version: number): Revised => {
	switch (shown.kind) {
		case "question":
			return { kind: "question", version, prompt: shown.prompt };
		case "review":
			return { kind: "review", version, prompt: shown.prompt };
		case "action":
			return { kind: "action", version, prompt: shown.prompt };
		case "update":
			return { kind: "update", version, prompt: shown.prompt };
	}
};

/** An upload an ask shows, and the kind of upload what shows it takes. */
export interface Shows {
	readonly uploadId: string;
	readonly kind: "image" | "video";
}

/** The uploads a set of blocks shows: images in image blocks, and videos in video blocks. */
export const uploadsIn = (blocks: ReadonlyArray<Block>): Array<Shows> =>
	blocks.flatMap((block): Array<Shows> =>
		block.type === "image" || block.type === "video"
			? [{ uploadId: block.uploadId, kind: block.type }]
			: [],
	);

/**
 * The uploads an ask shows, which a read of the file is tied to: a question's picture choices, and
 * a review's and an update's image and video blocks. An action shows none.
 */
export const uploadsShown = (shown: Shown): ReadonlyArray<string> => {
	switch (shown.kind) {
		case "question":
			return choiceImages(shown.prompt.questions).map((each) => each.uploadId);
		case "review":
			return uploadsIn(shown.prompt.content).map((each) => each.uploadId);
		case "update":
			return uploadsIn(shown.prompt.content ?? []).map((each) => each.uploadId);
		case "action":
			return [];
	}
};

/**
 * Why a set of blocks can't be shown, if it can't: an image that gives its width without its height,
 * or the other way round, or regions without either, which they're measured in, or whose regions
 * share an id or reach past its width or height. Without the width and height a spot can't be placed
 * in a region, nor a region checked against the image. The contract holds the rest: how many regions,
 * and how long an id or a label may be.
 */
export const blocksProblem = (blocks: ReadonlyArray<Block>): string | undefined => {
	for (const [index, block] of blocks.entries()) {
		if (block.type !== "image") {
			continue;
		}

		const number = index + 1;
		const { width, height } = block;

		if ((width === undefined) !== (height === undefined)) {
			const given = width === undefined ? "height" : "width";
			const missing = width === undefined ? "width" : "height";

			return `Block ${number} gives its ${given} without its ${missing}: give both, or neither.`;
		}

		if (width === undefined && (block.regions ?? []).length > 0) {
			return `Block ${number} gives regions without the width and height they're measured in: give both.`;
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
 * Whether an agent waits on an ask, and until when, when nothing will say it stops (`waitingUntil`):
 * none while its wait socket is open, whose close says so.
 */
export interface Presence {
	readonly waiting: boolean;
	readonly until?: string;
}

/**
 * The ask in its wire shape, as its reader reads it, their marks aside: stamped with what they may
 * do with it (`permissions`, from `permissionsOn`). `owner` is the person whose store holds it,
 * which it names.
 */
export const toAsk = (
	record: AskRecord,
	thread: ReadonlyArray<EntryRecord>,
	presence: Presence,
	owner: string,
	permissions: Permissions,
): Ask => {
	// Each part in the order the wire shape has always held them, those it lacks left out.
	const opened = { id: record.id, status: record.status, version: record.version };
	const blocked = record.blocking === null ? opened : { ...opened, blocking: record.blocking };

	const waited = { ...blocked, waiting: presence.waiting };

	const until = presence.until === undefined ? waited : { ...waited, waitingUntil: presence.until };

	const dated = {
		...until,
		thread: thread.map((row) => row.entry),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
	};

	const inProject = record.project === null ? dated : { ...dated, project: record.project };
	const fromClient = record.client === null ? inProject : { ...inProject, client: record.client };
	const { raisedBy, audience } = record;

	const shared = {
		...fromClient,
		raisedBy,
		owner,
		audience,
		permissions,
	};

	const common: AskCommon =
		record.closedAt === null ? shared : { ...shared, closedAt: record.closedAt };

	switch (record.kind) {
		case "question":
			return record.hookRequest === null
				? { kind: "question", prompt: record.prompt, ...common }
				: { kind: "question", prompt: record.prompt, permission: record.hookRequest, ...common };
		case "review":
			return { kind: "review", prompt: record.prompt, plan: record.hook === "plan", ...common };
		case "action":
			return { kind: "action", prompt: record.prompt, ...common };
		case "update":
			return unheard(record)
				? { kind: "update", prompt: record.prompt, blocked: true, ...common }
				: { kind: "update", prompt: record.prompt, ...common };
	}
};

/**
 * One person's own marks on an ask: until when they snoozed it, and when they archived it. Another
 * person reading the same ask has marks of their own, or none.
 */
export interface Marks {
	readonly snoozedUntil: string | null;
	readonly archivedAt: string | null;
}

/**
 * The ask with the marks of the person whose marks these are, from its wire shape with no one's. A
 * snooze holds back only an open ask, so a closed one shows none.
 */
export const marked = (ask: Ask, marks: Marks | undefined): Ask => {
	if (marks === undefined) {
		return ask;
	}

	const { snoozedUntil, archivedAt } = marks;

	const snoozed =
		snoozedUntil === null || ask.status === "closed" ? { ...ask } : { ...ask, snoozedUntil };

	return archivedAt === null ? snoozed : { ...snoozed, archivedAt };
};

/**
 * What each reader hears of a change to an ask, from its wire shape as some other reader read it:
 * the event, with the ask as they read it, stamped with what they may do with it (`permissionsOf`),
 * by whether a hook opened it and whether no agent hears a question back on it (`standing`), which
 * its store says, as its wire shape may not; and carrying their
 * own marks, which `marksOf` gives by their id; or nothing, for a reader who may not see it. Readers
 * it gives the same permissions and the same marks, or none, are given the one event, so a frame of
 * it is written once for them all.
 */
export const heardBy = (
	type: AskEvent["type"],
	ask: Ask,
	standing: Pick<Shareable, "hook" | "unheard">,
	marksOf: (reader: string) => Marks | undefined,
): ((reader: Me) => AskEvent | undefined) => {
	const events = new Map<string, AskEvent>();
	const shareable = { owner: ask.owner, audience: ask.audience, ...standing };

	return (reader) => {
		const permissions = permissionsOf(shareable, reader);

		if (!permissions.see) {
			return undefined;
		}

		const marks = marksOf(reader.id);
		const alike = JSON.stringify([permissions, marks ?? null]);
		const made = events.get(alike);

		if (made !== undefined) {
			return made;
		}

		const event: AskEvent = { type, ask: marked({ ...ask, permissions }, marks) };
		events.set(alike, event);

		return event;
	};
};

/**
 * Who closed a closed ask, from its thread: the agent, when its last turn is the agent's close, and
 * otherwise the person, whose reply closed it.
 */
export const closedBy = (thread: ReadonlyArray<Entry>): "human" | "agent" => {
	const last = thread.at(-1);

	return last?.author === "agent" && last.closed !== undefined ? "agent" : "human";
};

/** The refusal of anything more on a closed ask, saying what it is and who closed it. */
export const askClosed = (record: AskRecord, thread: ReadonlyArray<Entry>): AskClosed =>
	new AskClosed({ askId: record.id, kind: record.kind, closedBy: closedBy(thread) });

/**
 * Where an ask stands once a reply lands: open for the agent after a follow-up, a request for
 * changes or a can't, closed otherwise, as an update is once read.
 */
export const statusAfter = (reply: Reply): AskStatus =>
	reply.outcome === "follow_up" ||
	reply.outcome === "changes_requested" ||
	reply.outcome === "cant_do"
		? "awaiting_agent"
		: "closed";

/** The diagrams a reply carries, edited by the person: a verdict's or a question back's. */
export const diagramsIn = (reply: Reply): ReadonlyArray<EditedDiagram> =>
	reply.outcome === "approved" ||
	reply.outcome === "changes_requested" ||
	reply.outcome === "follow_up" ||
	reply.outcome === "read"
		? (reply.diagrams ?? [])
		: [];

/**
 * What the person last sent of each diagram of a review's `version`, by block: the source the
 * latest reply on that version that carries it holds (`diagramsIn`), as a question back, which
 * leaves the round open, does. What people are editing in its room is read against it, and against
 * the version's own source where they sent none (spec 5.7).
 */
export const lastSent = (
	thread: ReadonlyArray<Entry>,
	version: number,
): ReadonlyMap<number, string> =>
	new Map(
		thread.flatMap((entry) =>
			entry.author === "human" && "version" in entry.reply && entry.reply.version === version
				? diagramsIn(entry.reply).flatMap((one) =>
						// A diagram fenced in markdown has no document of its own in the room.
						one.fence === undefined ? [[one.block, one.source] as const] : [],
					)
				: [],
		),
	);

/**
 * A diagram people are editing now in a review's room (`WorkingDiagram`), as its owner's store
 * answers it, with the source the store compared it with (`from`): what the person last sent of it
 * on the version (`lastSent`), else the version's. What `read_ask` tells the agent diffs it from
 * that source, so the one thread read that kept it also decides what its edits are counted from;
 * the `working` it carries leaves `from` out (spec 5.7).
 */
export interface Working extends WorkingDiagram {
	readonly from: string;
}

const invalid = (reason: string) => Effect.fail(new ReplyInvalid({ reason }));

/** Why words on an update no agent follows (`unheard`) are refused, as the person is told. */
export const NO_AGENT_HEARS = "No agent hears replies on this update.";

/** Whether a reply says something on the ask's notes: new notes, or replies on notes made. */
const onNotes = (reply: Pick<Answered, "notes" | "replies">): boolean =>
	(reply.notes ?? []).length > 0 || (reply.replies ?? []).length > 0;

/**
 * Whether a question back or a read carries diagrams a person edited, as one on a review or an
 * update may.
 */
const onDiagrams = (reply: FollowUp | Read): boolean => (reply.diagrams ?? []).length > 0;

/**
 * Refuses words no agent would hear: a question back, or a read that says something, in a comment,
 * notes or replies on notes, on an update no agent follows (`unheard`), whoever says them. Its
 * permissions offer a question back to no one (`permissionsOf`), and this says why.
 */
export const checkHeard = (
	record: Pick<AskRecord, "kind" | "hookRequest">,
	reply: Reply,
): Effect.Effect<void, ReplyInvalid> =>
	unheard(record) &&
	(reply.outcome === "follow_up" ||
		(reply.outcome === "read" && (hasWords(reply.comment) || onNotes(reply) || onDiagrams(reply))))
		? invalid(NO_AGENT_HEARS)
		: Effect.void;

/**
 * Why notes, or replies on notes, are refused on an ask whatever they are on: an action takes none,
 * as its moves carry none (`FIELD_KINDS`), and nor does a permission prompt, whose answer reaches
 * Claude Code alone, which can't carry them. None for any other ask.
 */
const notesRefused = (record: AskRecord): string | undefined => {
	if (record.kind === "action") {
		return `Notes are for ${kindsNamed(FIELD_KINDS.notes)}, and this thread is an action.`;
	}

	return record.hook === "permission"
		? "Notes aren't for a permission prompt: its question is the tool call's own."
		: undefined;
};

/**
 * Whether a person may make this reply now. The rules the contract cannot state as a schema:
 * whose turn it is, which outcomes fit which kind, that an answer, a verdict, a done, a can't or a
 * read is to the version the ask is at, that answers fit every question, that the notes of a verdict,
 * a read or an answer fit what that version shows and its replies the notes the ask has
 * (`verdictProblem`), on any kind that takes notes (`notesRefused`), that only a plan's approval
 * chooses a mode, and that a can't says why. An update takes `read`, a question back and
 * `dismissed`: it needs no answer, but the person may still ask the agent something about it. Any ask
 * may be dismissed, and an update read, even while the agent owes a move, so one whose agent has gone
 * never stays open for good. A question back says something (`followUpProblem`).
 */
export const checkReply = (
	record: AskRecord,
	thread: ReadonlyArray<Entry>,
	reply: Reply,
): Effect.Effect<void, AskClosed | NotYourTurn | AskChanged | ReplyInvalid> => {
	if (record.status === "closed") {
		return Effect.fail(askClosed(record, thread));
	}

	// Any ask may be dismissed, and an update read, whoever's move it is.
	const anyMove =
		reply.outcome === "dismissed" || (reply.outcome === "read" && record.kind === "update");

	if (record.status === "awaiting_agent" && !anyMove) {
		return Effect.fail(new NotYourTurn({ askId: record.id, turn: "agent" }));
	}

	switch (reply.outcome) {
		case "dismissed":
			return Effect.void;
		case "follow_up":
			return followUpProblem(record, thread, reply);
		case "read": {
			if (record.kind !== "update") {
				return invalid(`"read" is a reply to an update, and this thread is ${aKind(record.kind)}.`);
			}

			if (reply.version !== record.version) {
				return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
			}

			// The version the read names is the one the ask is at, so its notes are on what it shows.
			const problem = verdictProblem(record, thread, reply);

			return problem === null ? Effect.void : invalid(problem);
		}

		case "approved":
		case "changes_requested": {
			if (record.kind !== "review") {
				return invalid(
					`"${reply.outcome}" is a reply to a review, and this thread is ${aKind(record.kind)}.`,
				);
			}

			if (reply.version !== record.version) {
				return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
			}

			if (reply.outcome === "approved" && reply.mode !== undefined && record.hook !== "plan") {
				return invalid(`"mode" is for a plan's approval, and this review isn't a plan.`);
			}

			// The version the verdict names is the one the ask is at, so its notes are on what it shows.
			const problem = verdictProblem(record, thread, reply);

			return problem === null ? Effect.void : invalid(problem);
		}

		case "answered": {
			if (record.kind !== "question") {
				return invalid(
					`"answered" is a reply to a question, and this thread is ${aKind(record.kind)}.`,
				);
			}

			if (reply.version !== record.version) {
				return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
			}

			const refused = onNotes(reply) ? notesRefused(record) : undefined;

			if (refused !== undefined) {
				return invalid(refused);
			}

			const problem =
				answersProblem(record.prompt.questions, reply.answers) ??
				verdictProblem(record, thread, reply);

			return problem === null ? Effect.void : invalid(problem);
		}

		case "done":
		case "cant_do": {
			if (record.kind !== "action") {
				return invalid(
					`"${reply.outcome}" is a reply to an action, and this thread is ${aKind(record.kind)}.`,
				);
			}

			if (reply.version !== record.version) {
				return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
			}

			return reply.outcome === "cant_do" && !hasWords(reply.reason)
				? invalid("Say why they can't.")
				: Effect.void;
		}
	}
};

/**
 * Whether a question back fits the ask: words, or notes and replies on its notes, as a request for
 * changes carries them, on any kind that takes notes (`notesRefused`), which name the version they
 * are on, the one the ask is at, and fit what it shows and the notes it has (`verdictProblem`). One
 * that says nothing is refused. A version it names is the one the ask is at.
 */
const followUpProblem = (
	record: AskRecord,
	thread: ReadonlyArray<Entry>,
	reply: Extract<Reply, { readonly outcome: "follow_up" }>,
): Effect.Effect<void, AskChanged | ReplyInvalid> => {
	const noted = onNotes(reply);
	const refused = noted ? notesRefused(record) : undefined;

	if (refused !== undefined) {
		return invalid(refused);
	}

	const diagrammed = onDiagrams(reply);

	if (record.kind === "action" && diagrammed) {
		return invalid("Diagrams are edited on a review or an update.");
	}

	if ((noted || diagrammed) && reply.version === undefined) {
		return invalid(
			diagrammed
				? "Name the version the notes and diagrams are on."
				: "Name the version the notes are on.",
		);
	}

	if (reply.version !== undefined && reply.version !== record.version) {
		return Effect.fail(new AskChanged({ askId: record.id, version: record.version }));
	}

	if (record.kind === "action") {
		return hasWords(reply.question) ? Effect.void : invalid(ASK_SOMETHING);
	}

	// The version the question names, when it has notes or diagrams, is the one the ask is at, so
	// they are on what it shows.
	const problem = verdictProblem(record, thread, reply);

	return problem === null ? Effect.void : invalid(problem);
};

/** Object keys sorted at every depth, so equal inputs serialise equally however they were built. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: it walks whatever it is handed, the contract's interfaces included, which no JSON type takes, and the parts Object.entries types any; recursing, it must declare what it takes and returns, and for any value that is unknown, or any, which no-explicit-any refuses
const canonical = (value: unknown): unknown => {
	if (Array.isArray(value)) {
		return value.map(canonical);
	}

	if (!Predicate.isObjectOrArray(value)) {
		return value;
	}

	return Object.fromEntries(
		Object.entries(value)
			.filter(([, field]) => field !== undefined)
			.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, field]) => [key, canonical(field)]),
	);
};

/** Whether two messages hold the same, however their keys are ordered. */
export const equivalent = <A>(a: A, b: A): boolean =>
	JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/**
 * What identifies a call as a retry of one already made: the hex SHA-256 of what was asked, by
 * which client, for which project. Equal inputs from another session share it too, which is why a
 * match only counts inside `REATTACH_WINDOW_MS`.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
export const fingerprint = <A>(subject: A): Effect.Effect<string> =>
	sha256(JSON.stringify(canonical(subject)));

/** The hex SHA-256 of some text: how secrets are kept at rest, and how asks are fingerprinted. */
export const sha256 = (text: string): Effect.Effect<string> =>
	Effect.promise(async () => {
		const digest = new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
		);

		return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	});

/**
 * The name a task's held checks open their wait sockets under, as a named blocking call's are
 * (`Wait.call`), so the task's cancel reaches them alone: its ask and the turn it follows.
 */
export const taskCall = (askId: string, afterSeq: number): string => `task:${askId}:${afterSeq}`;
