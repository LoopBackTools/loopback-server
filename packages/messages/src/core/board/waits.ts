import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { WaitInput } from "../../contract/schema.ts";
import { checkHolder } from "../../domain/claims.ts";
import { reaches } from "../../domain/delivery.ts";
import { CursorAhead, NameNotHeld } from "../../domain/errors.ts";
import {
	MAX_READ_PAGE,
	READ_PAGE,
	REMOVED_KEEP_MS,
	WAIT_TASK_KEEP_MS,
} from "../../domain/limits.ts";
import { EVENTS } from "../../log/index.ts";
import { stored, transaction } from "../storage.ts";
import { Waiting } from "../waiting.ts";
import type { Opening, WaitFor } from "../waiting.ts";
import { deliveredUpTo, Entries } from "./entries.ts";
import type { Filter, StoredEntry } from "./entries.ts";
import { handingOver } from "./handovers.ts";
import { Following } from "./live.ts";
import { indexedOf, keptFilterOf, Keys, openPage, readOnAfter } from "./keys.ts";
import type { Indexed, SealedPage } from "./keys.ts";
import { Listing } from "./listing.ts";
import {
	authorOf,
	Caller,
	hearFrom,
	Host,
	Names,
	newToken,
	ThisBoard,
	tokenHash,
	WriteRate,
} from "./names.ts";
import type { TokenHash } from "./names.ts";
import { Threads } from "./threads.ts";
import type { StoredThread } from "./threads.ts";

/**
 * A board's waits (docs/messages.md, "Waking"), which its operations table serves (operations.ts):
 * what a wait waits for and the page it takes, as a held wait looks (`waited`) and as a wait task is
 * started, checked and answered (`startWait`, `checkWait`, `waitResult`), with the tasks the board
 * keeps (`WaitTasks`); what a wait's socket finds as the board opens it (`opening`); and the waking
 * of every open wait, and the sending of every live socket, that what a write added matches
 * (`woken`).
 */

/** A wait task as it is stored. */
interface TaskRow {
	readonly id: string;
	readonly person: string;
	readonly name: string | null;
	readonly epoch: number;
	readonly after: number;
	/** 1 for a wait on everything, 0 for one on what reaches its name. */
	readonly everything: number;
	readonly label: string | null;
	/** The head when something it waited for came; none while it works on. */
	readonly upTo: number | null;
	/** When it was started, in ms since the epoch. */
	readonly createdAt: number;
	/** When it completed, in ms since the epoch; none while it works on. */
	readonly completedAt: number | null;
	/** When its caller cancelled it, in ms since the epoch; none unless they did. */
	readonly cancelledAt: number | null;
}

/**
 * A wait task: what it waits for, the head when something it waited for came, and when it was
 * started, completed and cancelled.
 */
export interface WaitTask {
	readonly waitFor: WaitFor;
	/** The head when something it waited for came; none while it works on. */
	readonly upTo: number | null;
	/** When it was started, in ms since the epoch. */
	readonly createdAt: number;
	/**
	 * When it completed, in ms since the epoch; none while it works on, and for a task completed
	 * before the board kept it, which says it last changed as it was started.
	 */
	readonly completedAt: number | null;
	/** When its caller cancelled it, in ms since the epoch; none unless they did. */
	readonly cancelledAt: number | null;
}

/**
 * A board's wait tasks, each a wait an agent started to follow as a task rather than be held on
 * (docs/messages.md, "Waking"), kept for a day from when it was started (`WAIT_TASK_KEEP_MS`).
 */
export class WaitTasks extends Context.Service<
	WaitTasks,
	{
		/** Keeps the task `id`, waiting for `waitFor`, started at `at`, in ms since the epoch. */
		readonly start: (id: string, waitFor: WaitFor, at: number) => Effect.Effect<void>;
		/** The person `person`'s task `id`, if it was started after `since`; none for any other. */
		readonly find: (
			id: string,
			person: string,
			since: number,
		) => Effect.Effect<Option.Option<WaitTask>>;
		/**
		 * Writes that what the task `id` waited for came by the head `upTo`, at `at`, in ms since the
		 * epoch, unless it was written, or the task was cancelled.
		 */
		readonly complete: (id: string, upTo: number, at: number) => Effect.Effect<void>;
		/**
		 * Writes that the task `id`'s caller cancelled it at `at`, in ms since the epoch, unless it
		 * completed or was cancelled already.
		 */
		readonly cancel: (id: string, at: number) => Effect.Effect<void>;
		/**
		 * Deletes every task started at `before` or earlier, and answers when the oldest left was
		 * started; none with none left.
		 */
		readonly expire: (before: number) => Effect.Effect<number | null>;
		/** Deletes every task of the person `person`'s. */
		readonly forget: (person: string) => Effect.Effect<void>;
	}
>()("loopback/messages/WaitTasks") {
	static readonly layer = Layer.effect(
		WaitTasks,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return WaitTasks.of({
				start: (id, { name, epoch, person, after, everything, label }, at) =>
					sql`
						INSERT INTO wait_tasks ${sql.insert({
							id,
							person,
							name,
							epoch,
							after,
							everything: everything ? 1 : 0,
							label,
							created_at: at,
						})}
					`.pipe(Effect.asVoid, stored),
				find: (id, person, since) =>
					sql<TaskRow>`
						SELECT id, person, name, epoch, after, everything, label, up_to AS upTo,
							created_at AS createdAt, completed_at AS completedAt, cancelled_at AS cancelledAt
						FROM wait_tasks WHERE id = ${id} AND person = ${person} AND created_at > ${since}
					`.pipe(
						Effect.map((rows) =>
							Option.map(Option.fromNullishOr(rows[0]), (row) => ({
								waitFor: {
									name: row.name,
									epoch: row.epoch,
									person: row.person,
									after: row.after,
									everything: row.everything === 1,
									label: row.label,
								},
								upTo: row.upTo,
								createdAt: row.createdAt,
								completedAt: row.completedAt,
								cancelledAt: row.cancelledAt,
							})),
						),
						stored,
					),
				complete: (id, upTo, at) =>
					sql`
						UPDATE wait_tasks SET up_to = ${upTo}, completed_at = ${at}
						WHERE id = ${id} AND up_to IS NULL AND cancelled_at IS NULL
					`.pipe(Effect.asVoid, stored),
				cancel: (id, at) =>
					sql`
						UPDATE wait_tasks SET cancelled_at = ${at}
						WHERE id = ${id} AND up_to IS NULL AND cancelled_at IS NULL
					`.pipe(Effect.asVoid, stored),
				expire: (before) =>
					Effect.andThen(
						sql`DELETE FROM wait_tasks WHERE created_at <= ${before}`.pipe(stored),
						sql<{ readonly oldest: number | null }>`
							SELECT MIN(created_at) AS oldest FROM wait_tasks
						`.pipe(
							Effect.map((rows) => rows[0]?.oldest ?? null),
							stored,
						),
					),
				forget: (person) =>
					sql`DELETE FROM wait_tasks WHERE person = ${person}`.pipe(Effect.asVoid, stored),
			});
		}),
	);
}

/**
 * Whether the claim a wait waits as holds at `now`, for its own person, as the domain decides
 * (`checkHolder`): refused `ClaimLost` once its epoch has ended, taken over, released or lapsed, and
 * `NameNotHeld` once its name is no longer its person's. A wait as no name holds no claim to end.
 */
const claimOf = ({ name, epoch, person }: WaitFor, now: number) =>
	name === null
		? Effect.void
		: Effect.gen(function* () {
				const state = yield* (yield* Names).find(name);

				yield* checkHolder(
					Option.getOrUndefined(state),
					{ epoch, person },
					person,
					now,
					(yield* Host).lease,
				);
			});

/** The label a wait's thread must carry, as the wait keeps it (`keptLabel`). */
const labelOf = ({ label }: WaitFor) => (label === null ? undefined : indexedOf(label));

/**
 * Which entries a wait takes, after its cursor and up to `upTo`, if given: in threads carrying its
 * label, if it gives one, and anything written on a wait on everything, or what reaches its name on
 * any other.
 */
const takenBy = (waitFor: WaitFor, label: Indexed | undefined, upTo?: number): Filter => {
	const taken: Filter = {
		after: waitFor.after,
		thread: undefined,
		label,
		author: undefined,
		reaching: waitFor.everything || waitFor.name === null ? undefined : waitFor.name,
	};

	return upTo === undefined ? taken : { ...taken, upTo };
};

/** Whether anything the wait waits for has been written after its cursor. */
const matched = (waitFor: WaitFor) =>
	Effect.gen(function* () {
		const count = yield* (yield* Entries).count(takenBy(waitFor, labelOf(waitFor)));

		return count > 0;
	});

/**
 * What the wait `input` asks for waits for, on this board, for the caller: as the name its holder
 * token `as` holds (`authorOf`), after `after` or, with none, the name's cursor, on what reaches the
 * name, or with `everything`, on anything written; or, with no token, on everything, after `after`
 * or, with none, the board's head. A wait as no name that isn't on everything waits for nothing,
 * and is `NameNotHeld`; a cursor beyond the head is `CursorAhead`, naming the head, as a read's is.
 * A wait as a name acts as the name, so it is an agent's, which the edge holds it to. Its label, if
 * it gives one, is `label`, as the wait keeps it (`keptFilterOf`), and its token, if it gives one,
 * is hashed to `held` (`tokenHash`), both before the transaction of what it begins, which it runs
 * in.
 */
const waitOf = (input: typeof WaitInput.Type, label: string | null, held: TokenHash | undefined) =>
	Effect.gen(function* () {
		const { person } = yield* Caller;
		const newest = yield* (yield* Entries).head;

		/** The wait, once its cursor is checked against the head. */
		const after = (waitFor: WaitFor) =>
			waitFor.after > newest
				? Effect.fail(new CursorAhead({ head: newest }))
				: Effect.succeed(waitFor);

		if (held === undefined) {
			if (input.everything !== true) {
				return yield* new NameNotHeld();
			}

			return yield* after({
				name: null,
				epoch: 0,
				person: person.id,
				after: input.after ?? newest,
				everything: true,
				label,
			});
		}

		const { name, state } = yield* authorOf(held);

		return yield* after({
			name,
			epoch: state.epoch,
			person: person.id,
			after: input.after ?? (yield* (yield* Names).cursorOf(name)),
			everything: input.everything ?? false,
			label,
		});
	});

/**
 * The page a wait takes, oldest first, as it is stored (`openPage`): what it waits for after its
 * cursor, up to the head, or to `upTo`, which a wait task's page ends at, and is its head. A page
 * that ran straight on from its name's cursor, with no label, is delivered, as a read for the name
 * is (`read`): the cursor moves on to its last entry when more follow it, and otherwise to its head,
 * the page empty or not (`deliveredUpTo`), as a wait whose budget ran out answers. Run it in a
 * transaction.
 */
const pageOf = (waitFor: WaitFor, upTo?: number) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const names = yield* Names;
		const label = labelOf(waitFor);
		const newest = upTo ?? (yield* entries.head);
		const found = yield* entries.page(takenBy(waitFor, label, upTo), READ_PAGE);

		if (
			waitFor.name !== null &&
			label === undefined &&
			waitFor.after <= (yield* names.cursorOf(waitFor.name))
		) {
			yield* names.deliver(waitFor.name, deliveredUpTo(found, newest));
		}

		const page: SealedPage = {
			found,
			threads: yield* (yield* Threads).standing(found.threads),
			head: newest,
		};

		return page;
	});

/** What a look for a held wait takes: the wait, and the call its edge named, as the core hashes it. */
export const WaitedArguments = Schema.Struct({
	...WaitInput.fields,
	call: Schema.optionalKey(Schema.String),
});

/**
 * A look for a held wait (`MessagesCore.wait`): what the wait waits for (`waitOf`), and the page it
 * takes now (`pageOf`), empty while nothing it waits for has come. The core gives the cursor it
 * answered first with every look after it, so the wait's cursor stays where it began. A wait whose
 * call its edge named is handed what comes as a cancel of the call can take back (`handingOver`). A
 * page with more after it that opening leaves with nothing, as a removal landing mid-look does, is
 * looked on from its last entry (`readOnAfter`), and the wait answered is that look's.
 */
export const waited = Effect.fn("Board.waited")(function* (input: typeof WaitedArguments.Type) {
	const label = yield* keptFilterOf(input.label);
	const held = input.as === undefined ? undefined : yield* tokenHash(input.as);
	const keys = yield* Keys;
	let begin = input.after;

	for (;;) {
		const open = yield* keys.opener;
		const given = begin === undefined ? input : { ...input, after: begin };

		const looked = yield* transaction(
			Effect.gen(function* () {
				const waitFor = yield* waitOf(given, label, held);

				return { waitFor, page: yield* handingOver(input.call, waitFor, pageOf) };
			}),
		);

		const page = yield* openPage(looked.page, open);
		const on = readOnAfter(looked.page, page);

		if (on === undefined) {
			return { waitFor: looked.waitFor, page };
		}

		begin = on;
	}
});

/**
 * Starts the wait `input` asks for as a task, to complete once something it waits for has come
 * (`checkWait`), and answers its id, the board's name, a dot, and 32 random bytes, as a holder
 * token's (`newToken`), so the core finds its board by it, and when it was started, in ms since the
 * epoch. It is kept a day, which the alarm is set for, unless it fires sooner already. The task
 * holds its person's id, and a wait as no name may start one where no name was ever taken, so the
 * board tells the directory first, as a claim does (`Listing`): a person whose removal is under way,
 * or reached the board less than `REMOVED_KEEP_MS` ago, is `NameNotHeld`, as their claim is. Each
 * start writes a task the board keeps a day, so it is
 * counted as one of its name's writes, `WRITES_PER_MINUTE`, or for a wait as no name, as one of its
 * person's (`rateKeyOf`), and refused `RateLimited` past them.
 */
export const startWait = Effect.fn("Board.startWait")(function* (input: typeof WaitInput.Type) {
	const { person } = yield* Caller;
	const rate = yield* WriteRate;

	if (!(yield* (yield* Listing).reached(person.id))) {
		return yield* new NameNotHeld();
	}

	const id = newToken((yield* ThisBoard).board);
	const tasks = yield* WaitTasks;
	const host = yield* Host;
	const label = yield* keptFilterOf(input.label);
	const held = input.as === undefined ? undefined : yield* tokenHash(input.as);

	return yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			// The directory let the task before the transaction: a removal of the person that reached the
			// board since is refused as a claim of theirs is (`claimName`).
			if (yield* (yield* Names).removedAfter(person.id, now - REMOVED_KEEP_MS)) {
				return yield* new NameNotHeld();
			}

			const waitFor = yield* waitOf(input, label, held);

			yield* rate.admit(rateKeyOf(waitFor), now);
			yield* tasks.start(id, waitFor, now);
			yield* host.arm(now + WAIT_TASK_KEEP_MS);

			return { taskId: id, createdAt: now };
		}),
	);
});

/**
 * Whose writes a wait task's start is counted among: its name's, or for a wait as no name, its
 * person's, under a key no name can be, as a name never holds a colon (`NAME_PATTERN`).
 */
const rateKeyOf = (waitFor: WaitFor): string => waitFor.name ?? `person:${waitFor.person}`;

/** What `checkWait` and `waitResult` take: the task's id. */
export const TaskArguments = Schema.Struct({ taskId: Schema.String });

/**
 * The caller's person's wait task `taskId`, started less than a day ago; none for any other, as one
 * of another person's, which no one is told is there.
 */
const taskOf = (taskId: string, now: number) =>
	Effect.flatMap(Caller, ({ person }) =>
		Effect.flatMap(WaitTasks, (tasks) => tasks.find(taskId, person.id, now - WAIT_TASK_KEEP_MS)),
	);

/**
 * Checks the caller's wait task `taskId` as it stands: `completed` once something it waited for
 * came, or once its claim has ended, which its result says, written as the head then, once;
 * `cancelled` once its caller cancelled it (`cancelWait`); `working` otherwise, with what it waits
 * for, for the core to wait on. Each says when the task was started, `createdAt`, a completed one
 * when it completed, `completedAt`, as it was written: for one whose claim has ended, as the first
 * check found it ended; and a cancelled one when it was cancelled, `cancelledAt`. A check of a task
 * still working hears from the name the task waits as, as a call presenting its token would
 * (`hearFrom`). None for no such task.
 */
export const checkWait = Effect.fn("Board.checkWait")(function* ({
	taskId,
}: typeof TaskArguments.Type) {
	const entries = yield* Entries;
	const tasks = yield* WaitTasks;

	return yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const task = yield* taskOf(taskId, now);

			if (Option.isNone(task)) {
				return null;
			}

			const { waitFor, upTo, createdAt, completedAt, cancelledAt } = task.value;

			if (upTo !== null) {
				return { status: "completed" as const, createdAt, completedAt: completedAt ?? createdAt };
			}

			if (cancelledAt !== null) {
				return { status: "cancelled" as const, createdAt, cancelledAt };
			}

			if (!(yield* Effect.isSuccess(claimOf(waitFor, now)))) {
				yield* tasks.complete(taskId, yield* entries.head, now);

				return { status: "completed" as const, createdAt, completedAt: now };
			}

			if (waitFor.name !== null) {
				yield* hearFrom({ name: waitFor.name, epoch: waitFor.epoch, person: waitFor.person }, now);
			}

			if (yield* matched(waitFor)) {
				yield* tasks.complete(taskId, yield* entries.head, now);

				return { status: "completed" as const, createdAt, completedAt: now };
			}

			return { status: "working" as const, waitFor, createdAt };
		}),
	);
});

/**
 * The caller stops following their wait task `taskId`, as an MCP client's `tasks/cancel` says: one
 * still working is cancelled, now, and every wait open as the name it waits as, or as none, is woken
 * (`Waiting.wakeAs`), so a check held on it checks it again and answers it cancelled, as the server's
 * cancel of a task wakes its held check. One that completed stays completed, and one cancelled
 * stays cancelled. It answers the task as it then stands, as a check does (`checkWait`), without
 * hearing from its name, and none for no such task. Nothing is handed over: what it waited for stays
 * for the name's next wait or read.
 */
export const cancelWait = Effect.fn("Board.cancelWait")(function* ({
	taskId,
}: typeof TaskArguments.Type) {
	const tasks = yield* WaitTasks;

	const { state, woken } = yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const task = yield* taskOf(taskId, now);

			if (Option.isNone(task)) {
				return { state: null, woken: undefined };
			}

			const { waitFor, upTo, createdAt, completedAt, cancelledAt } = task.value;

			if (upTo !== null) {
				const completed = {
					status: "completed" as const,
					createdAt,
					completedAt: completedAt ?? createdAt,
				};

				return { state: completed, woken: undefined };
			}

			if (cancelledAt !== null) {
				return {
					state: { status: "cancelled" as const, createdAt, cancelledAt },
					woken: undefined,
				};
			}

			yield* tasks.cancel(taskId, now);

			return {
				state: { status: "cancelled" as const, createdAt, cancelledAt: now },
				woken: waitFor,
			};
		}),
	);

	// Once the cancel is written, so the check it wakes finds it.
	if (woken !== undefined) {
		yield* (yield* Waiting).wakeAs(woken.name);
	}

	return state;
});

/**
 * What the caller's completed wait task `taskId` came to: the page of what it waited for after its
 * cursor up to the head it completed at, the same each time it is read while its threads stand as
 * they did, delivered as a held wait's is (`pageOf`). A task whose claim has ended is refused as the
 * claim is (`claimOf`). None for no such task, or one still working. A page with more after it that
 * opening leaves with nothing, as a removal landing mid-read does, is read on from its last entry
 * (`readOnAfter`).
 */
export const waitResult = Effect.fn("Board.waitResult")(function* ({
	taskId,
}: typeof TaskArguments.Type) {
	const keys = yield* Keys;
	let begin: number | undefined;

	for (;;) {
		const open = yield* keys.opener;
		const after = begin;

		const sealed = yield* transaction(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const task = yield* taskOf(taskId, now);

				if (Option.isNone(task)) {
					return null;
				}

				const { waitFor, upTo } = task.value;

				yield* claimOf(waitFor, now);

				return upTo === null
					? null
					: yield* pageOf(after === undefined ? waitFor : { ...waitFor, after }, upTo);
			}),
		);

		if (sealed === null) {
			return null;
		}

		const page = yield* openPage(sealed, open);
		const on = readOnAfter(sealed, page);

		if (on === undefined) {
			return page;
		}

		begin = on;
	}
});

/**
 * What a wait's socket finds as the board opens it (`Waits.accept`): its claim ended, or its cursor
 * beyond the head, as after an erasure, so it waits for nothing; something it waits for there
 * already, so it is woken at once; or neither.
 */
export const opening = (waitFor: WaitFor) =>
	transaction<Opening, never, Entries | Names | Host>(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const newest = yield* (yield* Entries).head;

			if (waitFor.after > newest || !(yield* Effect.isSuccess(claimOf(waitFor, now)))) {
				return "ended" as const;
			}

			return (yield* matched(waitFor)) ? ("matched" as const) : ("waiting" as const);
		}),
	);

/**
 * An entry a write appended, and the thread it is in as it stands now, if it is in one, both as they
 * are stored: a wait is matched by what is plain, and a label's value by its index.
 */
interface News {
	readonly entry: StoredEntry;
	readonly thread: StoredThread | undefined;
}

/** Every entry written after the seq `before`, oldest first, each with its thread as it stands. */
const newsAfter = (before: number) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const written: Array<StoredEntry> = [];
		const threads = new Set<number>();
		let after = before;
		let more = true;

		while (more) {
			const found = yield* entries.page(
				{ after, thread: undefined, label: undefined, author: undefined, reaching: undefined },
				MAX_READ_PAGE,
			);

			written.push(...found.rows);

			for (const thread of found.threads) {
				threads.add(thread);
			}

			after = found.rows.at(-1)?.seq ?? after;
			more = found.more;
		}

		const standing = new Map(
			(yield* (yield* Threads).standing([...threads])).map((thread) => [thread.id, thread]),
		);

		return written.map((entry): News => ({
			entry,
			thread: entry.thread === null ? undefined : standing.get(entry.thread),
		}));
	});

/**
 * Whether the entry `entry` matches the wait `waitFor`, its label `label`: its thread carries the
 * label, if the wait gives one, and the wait is on everything, or the entry reaches its name, as the
 * domain decides (`reaches`).
 */
const matches = (waitFor: WaitFor, label: Indexed | undefined, { entry, thread }: News) => {
	if (label !== undefined) {
		const carried = thread?.labels.get(label.key);

		if (carried === undefined || (label.index !== undefined && carried.index !== label.index)) {
			return false;
		}
	}

	if (waitFor.everything) {
		return true;
	}

	return (
		waitFor.name !== null &&
		thread !== undefined &&
		reaches(entry, waitFor.name, {
			startedBy: thread.startedBy,
			heldBy: thread.heldBy,
			to: thread.to,
		})
	);
};

/**
 * Wakes every open wait that something written after the seq `before` matches (`matches`). What was
 * written is read once, and only when a wait is open.
 */
const wakeAfter = (before: number) =>
	Effect.gen(function* () {
		if ((yield* (yield* Entries).head) <= before) {
			return;
		}

		const news = yield* Effect.cached(newsAfter(before));

		yield* (yield* Waiting).wake((waitFor) =>
			Effect.map(news, (written) =>
				written.some((each) => matches(waitFor, labelOf(waitFor), each)),
			),
		);
	});

/**
 * Sends the board's live sockets what was written after the seq `before` (`Following.push`): nothing
 * is asked of them when nothing was.
 */
const followedAfter = (before: number) =>
	Effect.gen(function* () {
		if ((yield* (yield* Entries).head) <= before) {
			return;
		}

		yield* (yield* Following).push;
	});

/**
 * Wakes the waits what was written after the seq `before` matches (`wakeAfter`), and sends the live
 * sockets what it added (`followedAfter`), once it is written: either that can't is logged here,
 * once, and the write stands. A wait it missed answers what came once its budget runs out, and a
 * task's next check finds it; a live socket is sent it with the next write's.
 */
export const woken = (before: number) =>
	Effect.andThen(
		wakeAfter(before).pipe(
			Effect.catchCause((cause) =>
				Effect.logError("A board couldn't wake the waits a write matched", cause).pipe(
					Effect.annotateLogs({ event: EVENTS.wakeFailed }),
				),
			),
		),
		followedAfter(before).pipe(
			Effect.catchCause((cause) =>
				Effect.logError("A board couldn't send its live sockets what a write added", cause).pipe(
					Effect.annotateLogs({ event: EVENTS.liveFailed }),
				),
			),
		),
	);
