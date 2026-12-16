import { Effect, Fiber, Match, Predicate, Schema } from "effect";
import type {
	Person,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "../../src/contract/index.ts";
import { Claimed, Page, Posted, Released } from "../../src/contract/schema.ts";
import { NAME_LEASE_MS, RECEIPT_KEEP_MS } from "../../src/domain/limits.ts";
import type { MessagesCaller, Wait } from "../../src/rpc/index.ts";
import { ADA, BO } from "../core/board.ts";
import { holdWorkspace } from "../core/clock.ts";
import { answered, core, recording, until } from "../core/messages.ts";
import type { Answered } from "../core/messages.ts";
import { boardOf, query, r1In, r2In, refusedWith, runAlarm } from "../core/owed.ts";

/**
 * The invariant of what a name is owed, as a property (the design's T9): agents follow the moves
 * the answers name, from each claim's receipt on, through sequences of calls and client faults a
 * generator draws, against a plain reference of whom each entry reaches (the design's section 3.1),
 * and six invariants are checked of what they were handed, acknowledged and shown. The same
 * sequences run against 0.9.1's core (test/core-091/invariant-091.test.ts) through a driver of its
 * own, where the agents follow 0.9.1's moves.
 */

/** The names the agents under test hold, by index: each its own person's. */
export const SUBJECTS = ["implementer", "alchemy"] as const;

/** The names that only write, by index after the subjects'. */
const WRITERS = ["atmos", "beta"] as const;

const PEOPLE = new Map<string, Person>([
	["implementer", ADA],
	["alchemy", BO],
	["atmos", BO],
	["beta", ADA],
]);

/** The label a labelled post sets, and a label wait or read narrows to. */
const LABEL = "area=auth";

/** Which of the two subjects a command is for. */
const Who = Schema.Literals([0, 1]);

/** Who writes: a subject, or a writer. */
const By = Schema.Literals([0, 1, 2, 3]);

/** An index into the threads written so far, taken modulo their number. */
const ThreadAt = Schema.Literals([0, 1, 2, 3, 4, 5]);

/** What befalls a wait's or a read's answer on its way to the agent. */
const Fault = Schema.Literals(["none", "none", "none", "lost"]);

/** What befalls a wait task's result. */
const TaskFault = Schema.Literals(["none", "none", "neverFetched", "neverShown", "late"]);

/** A post or a reply, by a subject or a writer, addressing subjects or not. */
const Post = Schema.TaggedStruct("post", {
	by: By,
	to: Schema.Array(Who).check(Schema.isMaxLength(2)),
	reply: Schema.Boolean,
	thread: ThreadAt,
	labelled: Schema.Boolean,
});

/** A held wait, its answer taken, lost, or taken while its agent is still handling an earlier one. */
const Held = Schema.TaggedStruct("held", {
	who: Who,
	label: Schema.Boolean,
	fault: Fault,
	midTask: Schema.Boolean,
});

/** A wait as a task, checked once, its result fetched, or not, and shown, late, or never. */
const Task = Schema.TaggedStruct("task", { who: Who, label: Schema.Boolean, fault: TaskFault });

/** A read for the name, filtered or not. */
const Read = Schema.TaggedStruct("read", {
	who: Who,
	filter: Schema.Literals(["none", "thread", "label"]),
	thread: ThreadAt,
	fault: Fault,
	midTask: Schema.Boolean,
});

/**
 * One step of a sequence. Posts, waits and reads are drawn more often than the rest, by appearing
 * more than once, so most sequences have something to deliver.
 */
/** The rest of the steps, each drawn once. */
const BoardRead = Schema.TaggedStruct("boardRead", { who: Who, thread: ThreadAt });
const Check = Schema.TaggedStruct("check", { who: Who });
const Cancel = Schema.TaggedStruct("cancel", { who: Who });
const Finish = Schema.TaggedStruct("finish", { who: Who });
const ShowLate = Schema.TaggedStruct("showLate", { who: Who });
const ClaimThread = Schema.TaggedStruct("claimThread", { who: Who, thread: ThreadAt });
const ReleaseName = Schema.TaggedStruct("releaseName", { who: Who });
const Lapse = Schema.TaggedStruct("lapse", {});
const ExpireReceipts = Schema.TaggedStruct("expireReceipts", {});

const ReleaseThread = Schema.TaggedStruct("releaseThread", {
	who: Who,
	thread: ThreadAt,
	text: Schema.Boolean,
	leave: Schema.Boolean,
});

const TakeOver = Schema.TaggedStruct("takeOver", {
	who: Who,
	kind: Schema.Literals(["acking", "acking", "never", "r1"]),
});

const Overlap = Schema.TaggedStruct("overlap", {
	who: Who,
	label: Schema.Boolean,
	second: Schema.Boolean,
});

export const Command = Schema.Union([
	Post,
	Post,
	Post,
	Post,
	Post,
	Held,
	Held,
	Held,
	Task,
	Task,
	Read,
	Read,
	Check,
	Cancel,
	BoardRead,
	Finish,
	ShowLate,
	ClaimThread,
	ReleaseThread,
	ReleaseName,
	Lapse,
	TakeOver,
	ExpireReceipts,
	Overlap,
]);

export type Command = typeof Command.Type;

/** How a subject's client behaves: one that acknowledges as the moves say, one that never sends `ack`, or an r1 caller. */
export const Kind = Schema.Literals(["acking", "acking", "never", "r1"]);

export type Kind = typeof Kind.Type;

/** A sequence: the subjects' clients, and the calls they and the writers make. */
export const Sequence = Schema.Struct({
	kinds: Schema.Tuple([Kind, Kind]),
	commands: Schema.Array(Command).check(Schema.isMinLength(8), Schema.isMaxLength(24)),
});

export type Sequence = typeof Sequence.Type;

/**
 * Sequences the property always plays beside those it draws: the steps of the scenarios the reviews
 * raised, each of which one of the rules the design rejected breaks, so the property is seen to fail
 * on each, as the design says (T9).
 */
export const EXAMPLES: ReadonlyArray<{ readonly scenario: string; readonly sequence: Sequence }> = [
	{
		// T1, the incident: a board read's `after`, taken for a wait's, skips the reply in X.
		scenario: "T1",
		sequence: {
			kinds: ["acking", "acking"],
			commands: [
				Post.make({ by: 0, to: [], reply: false, thread: 0, labelled: false }),
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Held.make({ who: 0, label: false, fault: "none", midTask: false }),
				Post.make({ by: 1, to: [], reply: true, thread: 0, labelled: false }),
				BoardRead.make({ who: 0, thread: 1 }),
				Held.make({ who: 0, label: false, fault: "none", midTask: false }),
			],
		},
	},
	{
		// F1 (a): a session's first wait, with the claim's receipt, answers 22 and 25; it reads t25 while
		// it works on 22, and its context is cleared before its next wait: a take-over gets both.
		scenario: "F1",
		sequence: {
			kinds: ["acking", "acking"],
			commands: [
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Held.make({ who: 0, label: false, fault: "none", midTask: true }),
				Read.make({ who: 0, filter: "thread", thread: 1, fault: "none", midTask: true }),
				TakeOver.make({ who: 0, kind: "acking" }),
			],
		},
	},
	{
		// F2: A never sends `ack` and is answered 40; B takes the name, acknowledges, waits on a label
		// 40's thread doesn't carry, and releases the name with `ack`: 40 is owed to the next holder.
		scenario: "F2",
		sequence: {
			kinds: ["never", "acking"],
			commands: [
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Held.make({ who: 0, label: false, fault: "none", midTask: false }),
				TakeOver.make({ who: 0, kind: "acking" }),
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: true }),
				Held.make({ who: 0, label: true, fault: "none", midTask: false }),
				ReleaseName.make({ who: 0 }),
			],
		},
	},
	{
		// T8: an answer lost, and its retry lost too; the next wait shows only what is new, which is
		// acknowledged: the twice-lost row stays owed.
		scenario: "T8",
		sequence: {
			kinds: ["acking", "acking"],
			commands: [
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Held.make({ who: 0, label: false, fault: "lost", midTask: false }),
				Held.make({ who: 0, label: false, fault: "lost", midTask: false }),
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Held.make({ who: 0, label: false, fault: "none", midTask: false }),
				Read.make({ who: 0, filter: "none", thread: 0, fault: "none", midTask: false }),
			],
		},
	},
	{
		// A task's answer its agent hasn't finished, and the wait it makes again at once: what it was
		// handed doesn't complete the new one.
		scenario: "task made again",
		sequence: {
			kinds: ["acking", "acking"],
			commands: [
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Task.make({ who: 0, label: false, fault: "late" }),
				Task.make({ who: 0, label: false, fault: "none" }),
				Post.make({ by: 2, to: [0], reply: false, thread: 0, labelled: false }),
				Check.make({ who: 0 }),
				ShowLate.make({ who: 0 }),
			],
		},
	},
];

/** A row an answer showed: its entry, and whom it was shown to before, if it says. */
export interface Row {
	readonly seq: number;
	readonly shownBefore?: string;
}

/** An answer for a name, as both codes' agents read it. */
export interface Answer {
	readonly rows: ReadonlyArray<Row>;
	readonly receipt?: string;
	readonly reported?: number;
	readonly replaced?: boolean;
	readonly more: boolean;
	readonly head: number;
	readonly ackUnknown?: boolean;
}

/** A call a store refused, by its code. */
export interface Refused {
	readonly refused: string;
}

/** Whether an answer is a refusal. */
export const isRefused = (answer: unknown): answer is Refused =>
	Predicate.hasProperty(answer, "refused");

/** A held wait open now, and its answer once it has one. */
export interface Holding {
	readonly open: Effect.Effect<void>;
	readonly answer: Effect.Effect<Answer | Refused>;
}

/** The calls the agents make, through one code's core, and what the harness reads of its board. */
export interface Driver {
	/** Whether this code's board keeps owed rows, receipts and marks: 0.10.0's does, 0.9.1's doesn't. */
	readonly owes: boolean;
	readonly callerOf: (space: string, person: Person, kind: Kind) => MessagesCaller;
	readonly hold: (space: string, at: number) => Effect.Effect<void>;
	readonly alarm: (space: string) => Effect.Effect<void>;
	readonly claim: (
		caller: MessagesCaller,
		name: string,
		take: boolean,
	) => Effect.Effect<{ token: string; epoch: number; receipt?: string } | Refused>;
	readonly claimThread: (
		caller: MessagesCaller,
		token: string,
		thread: string,
	) => Effect.Effect<boolean | Refused>;
	readonly post: (
		caller: MessagesCaller,
		input: PostInput,
	) => Effect.Effect<{ seq: number; thread: string } | Refused>;
	readonly held: (
		caller: MessagesCaller,
		input: WaitInput,
		budgetMs: number,
	) => Effect.Effect<Answer | Refused>;
	readonly holding: (caller: MessagesCaller, input: WaitInput) => Holding;
	readonly startWait: (
		caller: MessagesCaller,
		input: WaitInput,
	) => Effect.Effect<{ readonly taskId: string } | Refused>;
	readonly checkWait: (
		caller: MessagesCaller,
		taskId: string,
		budgetMs: number,
	) => Effect.Effect<string | null>;
	readonly waitResult: (
		caller: MessagesCaller,
		taskId: string,
	) => Effect.Effect<Answer | null | Refused>;
	readonly cancelWait: (caller: MessagesCaller, taskId: string) => Effect.Effect<void>;
	readonly readFor: (caller: MessagesCaller, input: ReadInput) => Effect.Effect<Answer | Refused>;
	readonly readBoard: (caller: MessagesCaller, input: ReadInput) => Effect.Effect<Answer | Refused>;
	readonly release: (
		caller: MessagesCaller,
		input: ReleaseInput,
	) => Effect.Effect<
		{ freed?: boolean; unfollowed?: boolean; replied?: number; ackUnknown?: boolean } | Refused
	>;
	/** Every row owed to `name` on the board, by seq; none on a code that keeps none. */
	readonly owedOf: (space: string, name: string) => Effect.Effect<ReadonlyArray<number>>;
}

/** A page as both codes answer it, as far as an agent's moves read it. */
export interface PageLike {
	readonly entries: ReadonlyArray<{
		readonly kind: string;
		readonly seq: number;
		readonly reached?: { readonly shownBefore?: string };
	}>;
	readonly more: boolean;
	readonly head: number;
	readonly receipt?: string;
	readonly reported?: number;
	readonly replaced?: boolean;
	readonly ackUnknown?: boolean;
}

/** A page as an agent reads it: its rows, oldest first, and what it says. */
export const answerOf = (page: PageLike): Answer => {
	const rows = page.entries.flatMap((entry): Array<Row> =>
		entry.kind === "post" || entry.kind === "reply"
			? [
					entry.reached?.shownBefore === undefined
						? { seq: entry.seq }
						: { seq: entry.seq, shownBefore: entry.reached.shownBefore },
				]
			: [],
	);

	const shown: Answer = { rows, more: page.more, head: page.head };
	const { receipt, reported, replaced, ackUnknown } = page;
	const withReceipt: Answer = receipt === undefined ? shown : { ...shown, receipt };
	const withReported: Answer = reported === undefined ? withReceipt : { ...withReceipt, reported };

	const withReplaced: Answer =
		replaced === undefined ? withReported : { ...withReported, replaced };

	return ackUnknown === undefined ? withReplaced : { ...withReplaced, ackUnknown };
};

/** A call through a core: its answer decoded by `schema`, or the code it was refused with. */
export const refusing = <A>(call: PromiseLike<Answered>, schema: Schema.Codec<A, unknown>) =>
	answered(call, schema).pipe(
		Effect.catch((error) => Effect.succeed<Refused>({ refused: refusedWith(error).code })),
	);

/** A wait task's state as both codes answer it. */
const State = Schema.NullOr(Schema.Struct({ status: Schema.String }));

/** This code's core, through `MESSAGES_CORE`, its board's owed rows read inside it. */
export const DRIVER_010: Driver = {
	owes: true,
	callerOf: (space, person, kind) => (kind === "r1" ? r1In(space, person) : r2In(space, person)),
	hold: (space, at) => Effect.sync(() => holdWorkspace(space, at)),
	alarm: (space) => Effect.asVoid(runAlarm(boardOf(space, "b"))),
	claim: (caller, name, take) =>
		refusing(
			core().claim(caller, take ? { board: "b", name, take } : { board: "b", name }),
			Claimed,
		).pipe(
			Effect.map((claimed) =>
				isRefused(claimed)
					? claimed
					: claimed.receipt === undefined
						? { token: claimed.token, epoch: claimed.epoch }
						: { token: claimed.token, epoch: claimed.epoch, receipt: claimed.receipt },
			),
		),
	claimThread: (caller, token, thread) =>
		Effect.map(refusing(core().claim(caller, { as: token, thread }), Schema.Json), (claimed) =>
			isRefused(claimed) ? claimed : true,
		),
	post: (caller, input) => refusing(core().post(caller, input), Posted),
	held: (caller, input, budgetMs) =>
		Effect.map(
			refusing(
				core().wait(caller, input, recording(budgetMs, Math.min(budgetMs, 10_000)).wait),
				Page,
			),
			(page) => (isRefused(page) ? page : answerOf(page)),
		),
	holding: (caller, input) => holdingThrough((wait) => core().wait(caller, input, wait), Page),
	startWait: (caller, input) =>
		refusing(core().startWait(caller, input), Schema.Struct({ taskId: Schema.String })),
	checkWait: (caller, taskId, budgetMs) =>
		Effect.map(
			refusing(core().checkWait(caller, taskId, recording(budgetMs, budgetMs).wait), State),
			(state) => (state === null || isRefused(state) ? null : state.status),
		),
	waitResult: (caller, taskId) =>
		Effect.map(refusing(core().waitResult(caller, taskId), Schema.NullOr(Page)), (page) =>
			page === null || isRefused(page) ? page : answerOf(page),
		),
	cancelWait: (caller, taskId) =>
		Effect.asVoid(refusing(core().cancelWait(caller, taskId), Schema.Json)),
	readFor: (caller, input) =>
		Effect.map(refusing(core().read(caller, input), Page), (page) =>
			isRefused(page) ? page : answerOf(page),
		),
	readBoard: (caller, input) =>
		Effect.map(refusing(core().read(caller, input), Page), (page) =>
			isRefused(page) ? page : answerOf(page),
		),
	release: (caller, input) => refusing(core().release(caller, input), Released),
	owedOf: (space, name) =>
		Effect.map(
			query(boardOf(space, "b"), "SELECT seq FROM owed WHERE name = ? ORDER BY seq", name),
			(rows) => rows.map((row) => Number(row["seq"])),
		),
};

/** A held wait through a core, with a budget far longer than any correct wake takes. */
export const holdingThrough = <P extends PageLike>(
	wait: (told: Wait) => PromiseLike<Answered>,
	schema: Schema.Codec<P, unknown>,
): Holding => {
	const recorded = recording(10_000, 10_000);
	const call = wait(recorded.wait);
	let settled = false;

	// A wait whose first look answers it opens no socket, and tells its caller no lap.
	void Promise.resolve(call).finally(() => {
		settled = true;
	});

	return {
		open: until(() => settled || recorded.laps().length > 0, "told the caller the first lap"),
		answer: Effect.map(refusing(call, schema), (page) => (isRefused(page) ? page : answerOf(page))),
	};
};

/** A thread as the reference keeps it: who started it, whom it addresses, who holds it, who follows it. */
interface ThreadState {
	readonly id: string;
	readonly starter: string;
	readonly to: ReadonlyArray<string>;
	holder: string | null;
	readonly followers: Map<string, "took_part" | "unfollowed">;
}

/** A subject's agent: its client's kind, its holding, and what it keeps between calls. */
interface Session {
	readonly kind: Kind;
	token: string;
	epoch: number;
	claimReceipt?: string;
	/** The receipt of the last answer the agent finished handling. */
	finished?: string;
	/** The receipt of the answer it is handling now, finished or not. */
	current?: string;
	/** The `after` its next wait passes: from a board read, or for 0.9.1 and r1, the last move. */
	after?: number;
	readonly tasks: Array<string>;
	readonly late: Array<Answer>;
	/** The rows answers formed for its holder now, given to it or not. */
	formed: Set<number>;
}

/** An answer formed for a subject, given to its agent or not, in the order the board formed them. */
interface Formed {
	readonly name: string;
	readonly epoch: number;
	readonly rows: ReadonlyArray<Row>;
	readonly r1: boolean;
}

/** What a sequence came to: the invariants it broke, each said once, and how many answers it formed. */
export interface Played {
	readonly broken: ReadonlyArray<string>;
	readonly formed: number;
}

/**
 * How long a held wait, or a task's check, holds in a step where nothing is written while it is open:
 * it answers at its first look whatever is there, so this bounds only an answer of nothing new. A
 * wait something is written to while it is open (`overlap`) holds far longer.
 */
const IDLE_MS = 100;

const DAY = 86_400_000;

/** A post's or a read's filter, as the harness narrows it. */
interface Reading {
	readonly filter: "none" | "thread" | "label";
	readonly thread: number;
	readonly fault: "none" | "lost";
	readonly midTask: boolean;
}

/**
 * Plays `sequence` through `driver` on a board of its own, the agents following the moves the
 * answers name, then drains each subject twice: its agent following its moves until nothing is new,
 * then a fresh session taking it over and doing the same. It checks:
 *
 * - (a) every row the board no longer owes, before the drains, was named by a receipt an agent
 *   acknowledged, or is one the rules at a holder's end take: what was handed to an r1 caller, and
 *   what was handed to a client that never sends `ack` but the name's last answer as it ended;
 * - (b) every row that reached a subject was formed into an answer by the time its agent, following
 *   its moves, was told nothing is new; and by the end was in an answer an agent finished handling,
 *   or is one the rules at a holder's end take;
 * - (c) a row shown again is marked as whom it was shown to, and one never shown isn't marked;
 * - (d) a held wait open as a row it answers is written ends with a row, a report or replaced;
 * - (e) nothing is owed to, or shown to, a name the entry didn't reach;
 * - (f) a wait task isn't completed only to point out what its holder was handed already.
 */
/** The entries the first drain found never shown to an agent following its moves, by what (b) says of each. */
export const neverShownIn = (broken: ReadonlyArray<string>) =>
	broken.filter(
		(each) => each.startsWith("(b)") && each.includes("followed its moves until nothing was new"),
	);

/** `sequence` with its board reads left out: what an agent's waits are given as `after` from them, gone. */
export const withoutBoardReads = (sequence: Sequence): Sequence => ({
	kinds: sequence.kinds,
	commands: sequence.commands.filter((command) => !Predicate.isTagged(command, "boardRead")),
});

export const play = (driver: Driver, sequence: Sequence) =>
	Effect.gen(function* () {
		const space = `space-${crypto.randomUUID()}`;
		const broken = new Set<string>();
		let now = Date.now() + DAY;
		yield* driver.hold(space, now);

		const isSubject = (name: string) => SUBJECTS.some((subject) => subject === name);
		const names = [...SUBJECTS, ...WRITERS];
		const reached = new Map<string, Set<number>>(names.map((name) => [name, new Set()]));
		const threads: Array<ThreadState> = [];
		const formed: Array<Formed> = [];
		const everFormed = new Map<string, Set<number>>(SUBJECTS.map((name) => [name, new Set()]));
		const finishedRows = new Map<string, Set<number>>(SUBJECTS.map((name) => [name, new Set()]));
		const acked = new Map<string, Set<number>>(SUBJECTS.map((name) => [name, new Set()]));
		const excused = new Map<string, Set<number>>(SUBJECTS.map((name) => [name, new Set()]));
		const lastAnswer = new Map<string, ReadonlyArray<number>>();
		const sessions = new Map<string, Session>();
		const receiptRows = new Map<string, ReadonlyArray<number>>();
		const keptSince = new Map<string, number>();
		const writerTokens = new Map<string, string>();

		const initialKind = (name: string): Kind =>
			name === SUBJECTS[1] ? sequence.kinds[1] : sequence.kinds[0];

		const kindOf = (name: string): Kind => sessions.get(name)?.kind ?? initialKind(name);

		const isR1 = (kind: Kind) => kind === "r1" || !driver.owes;

		const callerOf = (name: string, kind: Kind = kindOf(name)) =>
			driver.callerOf(space, PEOPLE.get(name) ?? ADA, kind);

		const reach = (to: Iterable<string>, seq: number) => {
			for (const name of to) {
				reached.get(name)?.add(seq);
			}
		};

		const threadAt = (index: number) =>
			threads.length === 0 ? undefined : threads[index % threads.length];

		/** Whom a reply by `author` in `thread`, addressing `to`, reaches as it is written (section 3.1). */
		const writeReply = (
			thread: ThreadState,
			author: string,
			to: ReadonlyArray<string>,
			seq: number,
		) => {
			const left = (name: string) =>
				thread.followers.get(name) === "unfollowed" && !to.includes(name) && thread.holder !== name;

			const audience = new Set([
				...thread.to,
				...to,
				...(thread.holder === null ? [] : [thread.holder]),
				thread.starter,
				...[...thread.followers].flatMap(([name, standing]) =>
					standing === "took_part" ? [name] : [],
				),
			]);

			reach(
				[...audience].filter((name) => name !== author && !left(name)),
				seq,
			);
			thread.followers.set(author, "took_part");
		};

		/** Ends `name`'s holder now: the rules at its end take what its client couldn't acknowledge. */
		const endHolder = (name: string, session: Session) => {
			const last = new Set(lastAnswer.get(name) ?? []);

			for (const seq of session.formed) {
				if (isR1(session.kind) || (session.kind === "never" && !last.has(seq))) {
					excused.get(name)?.add(seq);
				}
			}

			session.formed = new Set();
			session.tasks.length = 0;
		};

		/** Writes down an answer formed for `name`'s holder now, given to its agent or not. */
		const record = (name: string, session: Session, answer: Answer) => {
			formed.push({ name, epoch: session.epoch, rows: answer.rows, r1: isR1(session.kind) });

			for (const { seq } of answer.rows) {
				session.formed.add(seq);
				everFormed.get(name)?.add(seq);
			}

			if (answer.rows.length > 0) {
				lastAnswer.set(
					name,
					answer.rows.map(({ seq }) => seq),
				);
			}

			if (answer.receipt !== undefined && answer.rows.length > 0) {
				receiptRows.set(
					answer.receipt,
					answer.rows.map(({ seq }) => seq),
				);
				keptSince.set(answer.receipt, now);
			}
		};

		/**
		 * The agent finishes handling the answer `receipt` named, as its rows. Only an agent that follows
		 * its moves counts: one that never sends `ack`, or reads r1, is held to the rules at its end.
		 */
		const finish = (name: string, session: Session, receipt: string) => {
			session.finished = receipt;

			for (const seq of session.kind === "acking" ? (receiptRows.get(receipt) ?? []) : []) {
				finishedRows.get(name)?.add(seq);
			}
		};

		/** What `ack` came to: the rows of the receipt the board took, and its keep restarted. */
		const noteAck = (name: string, ack: string | undefined, known: boolean) => {
			if (ack === undefined || !known) {
				return;
			}

			keptSince.set(ack, now);

			for (const seq of receiptRows.get(ack) ?? []) {
				acked.get(name)?.add(seq);
			}
		};

		/** Whether the board still keeps the receipt `ack`, by when it was made or last acknowledged. */
		const kept = (ack: string) => {
			const since = keptSince.get(ack);

			return since === undefined || now - since < RECEIPT_KEEP_MS;
		};

		const claimed = (name: string, kind: Kind, take: boolean) =>
			Effect.flatMap(driver.claim(callerOf(name, kind), name, take), (claim) =>
				isRefused(claim)
					? Effect.die(new Error(`${name}'s claim was refused: ${claim.refused}`))
					: Effect.succeed(claim),
			);

		/** A fresh session of `name`'s, of `kind`, taking the name over: a new holder, its agent keeping nothing. */
		const fresh = (name: string, kind: Kind) =>
			Effect.gen(function* () {
				const before = sessions.get(name);

				if (before !== undefined) {
					endHolder(name, before);
				}

				const claim = yield* claimed(name, kind, true);

				if (claim.receipt !== undefined) {
					keptSince.set(claim.receipt, now);
				}

				const session: Session = {
					kind,
					token: claim.token,
					epoch: claim.epoch,
					tasks: [],
					late: [],
					formed: new Set(),
				};

				if (claim.receipt !== undefined) {
					session.claimReceipt = claim.receipt;
				}

				sessions.set(name, session);

				return session;
			});

		const sessionOf = (name: string) => {
			const session = sessions.get(name);

			return session === undefined ? fresh(name, initialKind(name)) : Effect.succeed(session);
		};

		/** The agent claims its name again after it lapsed, keeping what it kept: a new holder. */
		const reclaim = (name: string, session: Session) =>
			Effect.gen(function* () {
				const claim = yield* claimed(name, session.kind, false);
				session.token = claim.token;
				session.epoch = claim.epoch;

				if (claim.receipt === undefined) {
					delete session.claimReceipt;
				} else {
					session.claimReceipt = claim.receipt;
					keptSince.set(claim.receipt, now);
				}
			});

		/** What the agent passes as `ack`: the last answer it finished, otherwise its claim's receipt. */
		const ackOf = (session: Session) =>
			session.kind === "acking" && driver.owes
				? (session.finished ?? session.claimReceipt)
				: undefined;

		/** Runs `call` as `name`, claiming the name again, as its agent does, when it lapsed under it. */
		const asName = <A extends object>(
			name: string,
			call: (session: Session) => Effect.Effect<A | Refused>,
		) =>
			Effect.gen(function* () {
				const session = yield* sessionOf(name);
				const first = yield* call(session);

				if (!isRefused(first) || first.refused !== "claim.lost") {
					return { session, answer: first };
				}

				yield* reclaim(name, session);

				return { session, answer: yield* call(session) };
			});

		/** The agent takes an answer it was given, as its moves say. */
		const take = (
			name: string,
			session: Session,
			answer: Answer,
			midTask: boolean,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (answer.replaced === true) {
					return;
				}

				if (answer.receipt !== undefined) {
					if (answer.rows.length === 0) {
						finish(name, session, answer.receipt);
					} else if (midTask) {
						session.current = answer.receipt;
					} else {
						session.current = answer.receipt;
						finish(name, session, answer.receipt);
					}
				}

				// 0.9.1's moves, and r1's, name the cursor to wait after next.
				if (isR1(session.kind)) {
					session.after = answer.more ? (answer.rows.at(-1)?.seq ?? answer.head) : answer.head;
				}

				// A report's move is a read for the name, which shows what it points out.
				if ((answer.reported ?? 0) > 0) {
					yield* readFor(name, { filter: "none", thread: 0, fault: "none", midTask: false });
				}
			});

		const readFor = (
			name: string,
			{ filter, thread, fault, midTask }: Reading,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				const on = threadAt(thread);

				const narrowed =
					filter === "thread" && on !== undefined
						? { thread: on.id }
						: filter === "label"
							? { label: LABEL }
							: {};

				let ack: string | undefined;

				const { session, answer } = yield* asName(name, (current) => {
					ack = ackOf(current);

					const asked: ReadInput = { for: current.token, ...narrowed };

					return driver.readFor(callerOf(name), ack === undefined ? asked : { ...asked, ack });
				});

				if (isRefused(answer)) {
					return;
				}

				noteAck(name, ack, answer.ackUnknown !== true);
				record(name, session, answer);

				if (fault === "none") {
					yield* take(name, session, answer, midTask);
				}
			});

		const waitInput = (session: Session, label: boolean): WaitInput => {
			const ack = ackOf(session);

			const named: WaitInput = label ? { as: session.token, label: LABEL } : { as: session.token };
			const passing: WaitInput = ack === undefined ? named : { ...named, ack };

			return session.after === undefined ? passing : { ...passing, after: session.after };
		};

		/** A wait task's result, fetched, and what befalls it on its way to the agent: none to fetch, none. */
		const fetchResult = (name: string, session: Session, taskId: string, fault: string) =>
			Effect.gen(function* () {
				const result = yield* driver.waitResult(callerOf(name), taskId);

				if (result === null || isRefused(result)) {
					return undefined;
				}

				record(name, session, result);

				if (fault === "late") {
					session.late.push(result);
				} else if (fault !== "neverShown") {
					yield* take(name, session, result, false);
				}

				return result;
			});

		/** A writer's post, its name claimed again whenever it lapsed. */
		const writerPost = (author: string, input: (token: string) => PostInput) =>
			Effect.gen(function* () {
				for (let tries = 0; tries < 2; tries++) {
					const token = writerTokens.get(author) ?? (yield* claimed(author, "acking", true)).token;
					writerTokens.set(author, token);
					const posted = yield* driver.post(callerOf(author, "acking"), input(token));

					if (!isRefused(posted) || posted.refused !== "claim.lost") {
						return posted;
					}

					writerTokens.delete(author);
				}

				return yield* Effect.die(new Error(`${author} couldn't post.`));
			});

		/**
		 * (d): a held wait open as a row it would answer is written ends with that row, a report or
		 * replaced. With `second`, the same holder waits again meanwhile, which replaces the first on r2.
		 */
		const overlap = (name: string, label: boolean, second: boolean) =>
			Effect.gen(function* () {
				// The name is held, its holder heard from now, before its wait opens.
				const { session } = yield* asName(name, (current) =>
					Effect.map(driver.claimThread(callerOf(name), current.token, "t0"), (heard) =>
						isRefused(heard) && heard.refused === "claim.lost" ? heard : { heard: true },
					),
				);

				const input = waitInput(session, label);
				const ack = input.ack;
				const first = driver.holding(callerOf(name), input);
				const fiber = yield* Effect.forkChild(first.answer);
				yield* first.open;
				const replacing = second && !isR1(session.kind);
				const next = replacing ? driver.holding(callerOf(name), input) : undefined;
				const nextFiber = next === undefined ? undefined : yield* Effect.forkChild(next.answer);

				if (next !== undefined) {
					yield* next.open;
				}

				const by = name === "implementer" ? "atmos" : "beta";

				const posted = yield* writerPost(by, (token) =>
					label
						? { as: token, text: "while you wait", to: [name], labels: { area: "auth" } }
						: { as: token, text: "while you wait", to: [name] },
				);

				if (!isRefused(posted)) {
					threads.push({
						id: posted.thread,
						starter: by,
						to: [name],
						holder: null,
						followers: new Map(),
					});
					reach([name], posted.seq);
				}

				const answers = [
					yield* Fiber.join(fiber),
					...(nextFiber === undefined ? [] : [yield* Fiber.join(nextFiber)]),
				];

				delete session.after;

				// Written down in the order the board formed them, before the agent takes either, whose moves
				// may form more.
				for (const answer of answers) {
					if (!isRefused(answer)) {
						noteAck(name, ack, answer.ackUnknown !== true);
						record(name, session, answer);
					}
				}

				for (const [index, answer] of answers.entries()) {
					if (isRefused(answer)) {
						continue;
					}

					if (
						answer.rows.length === 0 &&
						(answer.reported ?? 0) === 0 &&
						answer.replaced !== true
					) {
						broken.add(
							`(d) ${name}'s ${index === 0 ? "first" : "second"} held wait, open as a row it answers was written, ended with nothing new`,
						);
					}

					yield* take(name, session, answer, false);
				}
			});

		/** Every holder lapses as `ms` pass; each agent claims its name again on its next call. */
		const passTime = (ms: number, expiring: boolean) =>
			Effect.gen(function* () {
				now += ms;
				yield* driver.hold(space, now);

				if (driver.owes) {
					for (const [name, session] of sessions) {
						endHolder(name, session);
					}
				}

				if (expiring) {
					yield* driver.alarm(space);
				}
			});

		const run = (step: Command): Effect.Effect<void> =>
			Match.value(step).pipe(
				Match.tagsExhaustive({
					post: (command) =>
						Effect.gen(function* () {
							const author = names[command.by] ?? "atmos";
							const to = [...new Set(command.to.map((index) => SUBJECTS[index] ?? "implementer"))];
							const on = threadAt(command.thread);
							const reply = command.reply ? on : undefined;

							const input = (token: string): PostInput => {
								const said: PostInput =
									reply === undefined
										? { as: token, text: "a post" }
										: { as: token, thread: reply.id, text: "a reply" };

								const addressed: PostInput = to.length === 0 ? said : { ...said, to };

								return command.labelled && reply === undefined
									? { ...addressed, labels: { area: "auth" } }
									: addressed;
							};

							const posted = isSubject(author)
								? (yield* asName(author, (session) =>
										driver.post(callerOf(author), input(session.token)),
									)).answer
								: yield* writerPost(author, input);

							if (isRefused(posted)) {
								return;
							}

							if (reply === undefined) {
								threads.push({
									id: posted.thread,
									starter: author,
									to,
									holder: null,
									followers: new Map(),
								});
								reach(
									to.filter((name) => name !== author),
									posted.seq,
								);
							} else {
								// An r1 caller's `to` on a reply is passed over, as 0.9.1 passes it over.
								writeReply(
									reply,
									author,
									isSubject(author) && isR1(kindOf(author)) ? [] : to,
									posted.seq,
								);
							}

							return;
						}),
					held: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							let ack: string | undefined;

							const { session, answer } = yield* asName(name, (current) => {
								const input = waitInput(current, command.label);
								ack = input.ack;

								return driver.held(callerOf(name), input, IDLE_MS);
							});

							if (isRefused(answer)) {
								return;
							}

							delete session.after;
							noteAck(name, ack, answer.ackUnknown !== true);
							record(name, session, answer);

							if (command.fault === "none") {
								yield* take(name, session, answer, command.midTask);
							}

							return;
						}),
					task: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							let ack: string | undefined;

							const { session, answer } = yield* asName(name, (current) => {
								const input = waitInput(current, command.label);
								ack = input.ack;

								return driver.startWait(callerOf(name), input);
							});

							if (isRefused(answer)) {
								return;
							}

							delete session.after;
							noteAck(name, ack, ack !== undefined && kept(ack));
							session.tasks.push(answer.taskId);

							if (
								(yield* driver.checkWait(callerOf(name), answer.taskId, IDLE_MS)) === "completed" &&
								command.fault !== "neverFetched"
							) {
								session.tasks.pop();
								const told = yield* fetchResult(name, session, answer.taskId, command.fault);

								if (driver.owes && (told?.reported ?? 0) > 0) {
									broken.add(
										`(f) ${name}'s wait task completed only to point out what it was handed`,
									);
								}
							}

							return;
						}),
					check: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const session = sessions.get(name);
							const taskId = session?.tasks.at(-1);

							if (
								session !== undefined &&
								taskId !== undefined &&
								(yield* driver.checkWait(callerOf(name), taskId, IDLE_MS)) === "completed"
							) {
								session.tasks.pop();
								yield* fetchResult(name, session, taskId, "none");
							}

							return;
						}),
					cancel: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const taskId = sessions.get(name)?.tasks.pop();

							if (taskId !== undefined) {
								yield* driver.cancelWait(callerOf(name), taskId);
							}

							return;
						}),
					read: (command) =>
						Effect.gen(function* () {
							yield* readFor(SUBJECTS[command.who], command);

							return;
						}),
					boardRead: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const on = threadAt(command.thread);

							const page = yield* driver.readBoard(
								callerOf(name),
								on === undefined ? { board: "b" } : { board: "b", thread: on.id },
							);

							const session = sessions.get(name);

							// The incident: the agent takes the read's "read on later with after" for its next wait.
							if (!isRefused(page) && session !== undefined) {
								session.after = page.more ? (page.rows.at(-1)?.seq ?? page.head) : page.head;
							}

							return;
						}),
					finish: (command) =>
						Effect.sync(() => {
							const name = SUBJECTS[command.who];
							const session = sessions.get(name);

							if (session?.current !== undefined) {
								finish(name, session, session.current);
							}
						}),
					showLate: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const session = sessions.get(name);

							for (const answer of session?.late.splice(0) ?? []) {
								if (session !== undefined) {
									yield* take(name, session, answer, false);
								}
							}

							return;
						}),
					claimThread: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const on = threadAt(command.thread);

							if (on === undefined) {
								return;
							}

							const { answer } = yield* asName(name, (session) =>
								Effect.map(driver.claimThread(callerOf(name), session.token, on.id), (claim) =>
									isRefused(claim) ? claim : { claim },
								),
							);

							if (!isRefused(answer)) {
								on.holder = name;
							}

							return;
						}),
					releaseThread: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const on = threadAt(command.thread);

							if (on === undefined) {
								return;
							}

							let ack: string | undefined;
							const r1 = isR1(kindOf(name));

							const { answer } = yield* asName(name, (session) => {
								ack = ackOf(session);

								const letting: ReleaseInput = { as: session.token, thread: on.id };

								const said: ReleaseInput =
									command.text && !r1 ? { ...letting, text: "parting words" } : letting;

								const leaving: ReleaseInput =
									command.leave && !r1 ? { ...said, leave: true } : said;

								return driver.release(
									callerOf(name),
									ack === undefined ? leaving : { ...leaving, ack },
								);
							});

							if (isRefused(answer)) {
								return;
							}

							noteAck(name, ack, answer.ackUnknown !== true);

							if (answer.replied !== undefined) {
								writeReply(on, name, [], answer.replied);
							}

							if (answer.freed === true || (r1 && on.holder === name)) {
								on.holder = null;
							}

							if (answer.unfollowed === true) {
								on.followers.set(name, "unfollowed");
							}

							return;
						}),
					releaseName: (command) =>
						Effect.gen(function* () {
							const name = SUBJECTS[command.who];
							const session = sessions.get(name);

							if (session === undefined) {
								return;
							}

							const ack = ackOf(session);

							const released = yield* driver.release(
								callerOf(name),
								ack === undefined ? { as: session.token } : { as: session.token, ack },
							);

							if (isRefused(released)) {
								return;
							}

							noteAck(name, ack, released.ackUnknown !== true);
							endHolder(name, session);
							sessions.delete(name);

							for (const thread of threads) {
								thread.followers.delete(name);

								if (thread.holder === name) {
									thread.holder = null;
								}
							}

							return;
						}),
					takeOver: (command) =>
						Effect.gen(function* () {
							yield* fresh(SUBJECTS[command.who], command.kind);

							return;
						}),
					overlap: (command) =>
						Effect.gen(function* () {
							yield* overlap(SUBJECTS[command.who], command.label, command.second);

							return;
						}),
					lapse: () => passTime(NAME_LEASE_MS + 1, false),
					expireReceipts: () => passTime(RECEIPT_KEEP_MS + 60_000, true),
				}),
			);

		/** The agent of `session` waits as its moves say until it is told nothing is new: a drain. */
		const drain = (name: string, session: Session) =>
			Effect.gen(function* () {
				for (let calls = 0; calls < 30; calls++) {
					let ack: string | undefined;

					const { answer } = yield* asName(name, (current) => {
						const input = waitInput(current, false);
						ack = input.ack;

						return driver.held(callerOf(name), input, IDLE_MS);
					});

					if (isRefused(answer)) {
						return yield* Effect.die(new Error(`A drain's wait was refused: ${answer.refused}`));
					}

					delete session.after;
					noteAck(name, ack, answer.ackUnknown !== true);
					record(name, session, answer);
					yield* take(name, session, answer, false);

					if (answer.rows.length === 0 && (answer.reported ?? 0) === 0 && !answer.more) {
						return;
					}
				}

				return yield* Effect.die(new Error(`${name}'s drain didn't end in 30 waits.`));
			});

		for (const command of sequence.commands) {
			yield* run(command);
		}

		// (a) and (e), of the board's owed rows, before the drains acknowledge them.
		if (driver.owes) {
			for (const name of SUBJECTS) {
				const owed = new Set(yield* driver.owedOf(space, name));

				for (const seq of owed) {
					if (!reached.get(name)?.has(seq)) {
						broken.add(`(e) entry ${seq} is owed to ${name}, which it never reached`);
					}
				}

				// What an r1 holder still holding was handed goes at its next call, by the r1 rule.
				const live = sessions.get(name);
				const handedAtR1 = live !== undefined && isR1(live.kind) ? live.formed : new Set<number>();

				for (const seq of reached.get(name) ?? []) {
					if (
						!owed.has(seq) &&
						!acked.get(name)?.has(seq) &&
						!excused.get(name)?.has(seq) &&
						!handedAtR1.has(seq)
					) {
						broken.add(
							`(a) entry ${seq} is no longer owed to ${name}, and no acknowledged receipt named it`,
						);
					}
				}
			}
		}

		// The first drain: each agent, following its moves, until nothing is new. (b), its first part.
		for (const name of SUBJECTS) {
			yield* drain(name, yield* sessionOf(name));

			for (const seq of reached.get(name) ?? []) {
				if (!everFormed.get(name)?.has(seq)) {
					broken.add(
						`(b) entry ${seq} reached ${name}, whose agent followed its moves until nothing was new, and was never shown`,
					);
				}
			}
		}

		// The second: a fresh session taking each name over. (b), its second part.
		for (const name of SUBJECTS) {
			yield* drain(name, yield* fresh(name, driver.owes ? "acking" : "r1"));

			for (const seq of reached.get(name) ?? []) {
				if (!finishedRows.get(name)?.has(seq) && !excused.get(name)?.has(seq) && driver.owes) {
					broken.add(
						`(b) entry ${seq} reached ${name} and was never in an answer an agent finished handling`,
					);
				}
			}
		}

		// (c) and (e), of every answer formed, in the order the board formed them.
		for (const name of SUBJECTS) {
			const before = new Map<number, number>();

			for (const answer of formed.filter((each) => each.name === name)) {
				for (const row of answer.rows) {
					if (!reached.get(name)?.has(row.seq)) {
						broken.add(`(e) entry ${row.seq} was shown to ${name}, which it never reached`);
					}

					const epoch = before.get(row.seq);

					if (driver.owes && !answer.r1) {
						const expected =
							epoch === undefined
								? undefined
								: epoch === answer.epoch
									? "this_holder"
									: "earlier_holder";

						if (row.shownBefore !== expected) {
							broken.add(
								`(c) entry ${row.seq} was shown to ${name} marked ${row.shownBefore ?? "never shown"}, having been ${expected ?? "never shown"}`,
							);
						}
					}

					before.set(row.seq, answer.epoch);
				}
			}
		}

		return { broken: [...broken], formed: formed.length } satisfies Played;
	});
