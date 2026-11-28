import { foldNotes, hasWords, movesProblem } from "@loopbacktools/contract";
import type {
	AgentEntry,
	Ask,
	AskStatus,
	CloseOrigin,
	NoteMove,
	UpdateAskInput,
} from "@loopbacktools/contract";
import { Effect, Option } from "effect";
import {
	askClosed,
	blockingAfter,
	choiceImages,
	checkSize,
	equivalent,
	fieldsProblem,
	hookFieldsProblem,
	replacedOf,
	shownAfter,
	statusAfter,
	untaken,
	uploadsShown,
	withShown,
} from "../domain/ask.ts";
import type { AskRecord, EntryRecord, Hook, Shown } from "../domain/ask.ts";
import { AskMoved, ContentInvalid } from "../domain/errors.ts";
import {
	announce,
	awaitsItsAgent,
	checkBlocks,
	checkUploads,
	dueGone,
	findAsk,
	now,
	shownNow,
	view,
} from "./asks.ts";
import { outboxDue, recordChanges } from "./events.ts";
import { relayChange, relayDue } from "./relay-queue.ts";
import { roomClosed, roomRevised } from "./rooms.ts";
import { Waiting } from "./services.ts";
import { transaction } from "./storage.ts";
import { AskStore, UploadStore } from "./store.ts";

/**
 * The agent's own moves on an ask it opened, after opening it: `update`, which answers what the
 * person asked back or changes what the ask shows, and `close`.
 */

/**
 * An ask as a hook's call read it before deciding its round on it: whose move it was and the
 * version it showed, from its record, and the thread entry it ended with, 0 for none, from its
 * thread. The two are read apart, so the compare holds each: what the ask shows never changes
 * without its version, and a thread only grows, so an ask that matches all three is the one the
 * call decided on.
 */
export interface AsRead {
	readonly status: AskStatus;
	readonly version: number;
	readonly turn: number;
}

/** An agent's move on an ask, as recorded: the ask, its turn, and whether it handed the move back. */
export interface Move {
	readonly ask: Ask;
	/** The thread entry the move is. */
	readonly turn: number;
	/**
	 * Whether the move handed the ask back to the person, made on the agent's own move: its reply to
	 * the move is what the agent now waits for. A move on the person's move leaves their reply to the
	 * task or call waiting on the ask.
	 */
	readonly handsBack: boolean;
	/** The hook that opened the ask, when one did, whose call alone takes the person's decision. */
	readonly hook: Hook | null;
}

/** What the agent said in a move, if it said anything: a message of only spaces says nothing. */
const said = (input: UpdateAskInput): string | undefined =>
	hasWords(input.message) ? input.message : undefined;

/**
 * The moves on notes a move makes, as sent and as they are kept: once checked (`movesProblem`), each
 * is done or a reply. A retry is matched against them as sent, so a move that isn't one never passes
 * as a retry of one that was.
 */
const notesMoved = (input: UpdateAskInput): Array<NoteMove> =>
	(input.notes ?? []).map(({ id, done, reply }) => {
		const marked = done === undefined ? { id } : { id, done };

		return reply === undefined ? marked : { ...marked, reply };
	});

/**
 * Whether the agent's move at `index` of the thread handed the ask back: the entry before it is a
 * reply of the person's that left the move with the agent.
 */
const handedBack = (thread: ReadonlyArray<EntryRecord>, index: number): boolean => {
	const before = thread[index - 1]?.entry;

	return before?.author === "human" && statusAfter(before.reply) === "awaiting_agent";
};

/**
 * The move a retried `update_ask` repeats, if it repeats one: one of the agent's moves since the last
 * reply of the person's that reached it, which this one would have made. It said the same, and the
 * ask as it stood before it, changed by these fields, is the ask as it stood right after it: the
 * version the next move replaced, or the ask as it stands for the latest move, and it moved on the
 * same notes the same way. What blocks the agent isn't kept per move, so only the latest move is held
 * to it. The latest such move is the one rejoined, so the call takes the reply to it, even after the
 * agent changed the ask on the person's move since. Once a reply after a move has reached the agent,
 * it has seen past the move, so the same move again is a new one, and a close of the agent's own ends
 * every move before it.
 */
const repeats = Effect.fnUntraced(function* (
	record: AskRecord,
	thread: ReadonlyArray<EntryRecord>,
	input: UpdateAskInput,
) {
	if (fieldsProblem(record.kind, input) !== undefined) {
		return undefined;
	}

	const message = said(input);
	const moved = notesMoved(input);
	// What the ask showed right after the move looked at: as it stands, for the latest.
	let after: Shown = record;
	let latest = true;

	for (let index = thread.length - 1; index >= 0; index--) {
		const row = thread[index];

		if (row === undefined) {
			continue;
		}

		const { entry } = row;

		if (entry.author === "human") {
			if (row.deliveredAt !== null) {
				return undefined;
			}

			continue;
		}

		if (entry.closed !== undefined) {
			return undefined;
		}

		// What the ask showed before the move: the version it replaced, or else what it showed after.
		const before: Shown = entry.replaced ?? after;
		const made = yield* Effect.option(shownAfter(before, input));
		const blocks = !latest || blockingAfter(record.blocking, input) === record.blocking;

		if (
			entry.message === message &&
			equivalent(entry.notes ?? [], moved) &&
			blocks &&
			Option.isSome(made) &&
			equivalent(made.value.prompt, after.prompt)
		) {
			return { turn: row.seq, handsBack: handedBack(thread, index) };
		}

		after = before;
		latest = false;
	}

	return undefined;
});

/**
 * Fails `AskMoved` unless the ask is as a hook's call `read` it, whose move it is, the version it
 * shows and the turn it ended with: the compare of a compare and set.
 */
const asRead =
	(read: AsRead) =>
	(found: AskRecord, thread: ReadonlyArray<EntryRecord>): Effect.Effect<void, AskMoved> =>
		found.status === read.status &&
		found.version === read.version &&
		(thread.at(-1)?.seq ?? 0) === read.turn
			? Effect.void
			: Effect.fail(new AskMoved({ askId: found.id }));

/**
 * A move on an ask, by the agent through `update_ask`, or by the hook that opened it. It is made
 * only if `unmoved` passes the open ask as the move finds it, and otherwise fails as that does,
 * having written nothing. A new version records the uploads it shows, as a new ask does. A move on
 * a shared ask queues its relay in the same transaction, which sets the alarm that sends it. So
 * are its changes for the host's ask-events port, made by whose agent raised the ask: `answered`,
 * with the move, and `revised`, with the ask as it now shows, when it made a new version. A retry,
 * which writes nothing, records nothing.
 */
const moveOn = Effect.fnUntraced(function* <E>(
	input: UpdateAskInput,
	by: "agent" | "hook",
	unmoved: (found: AskRecord, thread: ReadonlyArray<EntryRecord>) => Effect.Effect<void, E>,
) {
	const store = yield* AskStore;
	const uploads = yield* UploadStore;
	const at = yield* now;

	const { record, turn, handsBack, made, revised } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(input.askId);
			const hooked = by === "agent" ? hookFieldsProblem(found.hook, input) : undefined;

			if (hooked !== undefined) {
				return yield* new ContentInvalid({ reason: hooked });
			}

			const thread = yield* store.thread(found);
			// A hook's round is never a retry: its call rejoins an unchanged plan before it gets here,
			// so a plan changed back to an earlier round's text is the next round, not that one again.
			const repeated = by === "agent" ? yield* repeats(found, thread, input) : undefined;

			if (repeated !== undefined) {
				return { record: found, ...repeated, made: false, revised: false };
			}

			if (found.status === "closed") {
				return yield* askClosed(
					found,
					thread.map((row) => row.entry),
				);
			}

			yield* unmoved(found, thread);
			const misfit = fieldsProblem(found.kind, input);

			if (misfit !== undefined) {
				return yield* new ContentInvalid({ reason: misfit });
			}

			const message = said(input);
			const moved = notesMoved(input);
			const shown = yield* shownAfter(found, input);
			const blocking = blockingAfter(found.blocking, input);
			const changed = !equivalent(shown.prompt, found.prompt);
			// On their own move the agent owes what the person's last reply asked of it: an answer to
			// what they asked back in words, a move on every note they wrote, a question back's among
			// them, or another way to do an action they can't: new steps or a new title, as its next
			// version, or a message.
			const theirsNext = found.status === "awaiting_agent";
			const asked = thread.findLast((row) => row.entry.author === "human")?.entry;
			const owedReply = asked?.author === "human" ? asked.reply : undefined;
			const owed = owedReply?.outcome;
			const tree = foldNotes(thread.map((row) => row.entry));

			// A question back said in notes alone is answered by the moves on them; one whose notes
			// leave none with the agent, all resolved, is answered in words all the same.
			const worded =
				owedReply?.outcome !== "follow_up" ||
				hasWords(owedReply.question) ||
				tree.owed.length === 0;

			if (theirsNext && owed === "follow_up" && worded && message === undefined) {
				return yield* new ContentInvalid({ reason: "Answer what they asked in message." });
			}

			if (theirsNext && owed === "cant_do" && !changed && message === undefined) {
				return yield* new ContentInvalid({
					reason: "Give them another way: new steps or a new title, or say it in message.",
				});
			}

			const misplaced = movesProblem(found.kind, tree, input.notes ?? [], theirsNext);

			if (misplaced !== null) {
				return yield* new ContentInvalid({ reason: misplaced });
			}

			if (!changed && blocking === found.blocking && message === undefined && moved.length === 0) {
				return yield* new ContentInvalid({
					reason: "This move changes nothing and says nothing: send what changed, or a message.",
				});
			}

			yield* checkSize({ prompt: shown.prompt, message, notes: moved });

			if (shown.kind === "question") {
				yield* checkUploads(choiceImages(shown.prompt.questions));
			}

			if (shown.kind === "review") {
				yield* checkBlocks(shown.prompt.content);
			}

			if (shown.kind === "update") {
				yield* checkBlocks(shown.prompt.content ?? []);
			}

			const replaced = changed ? replacedOf(found, found.version) : undefined;

			const told =
				message === undefined
					? { author: "agent" as const }
					: { author: "agent" as const, message };

			const noting = moved.length === 0 ? told : { ...told, notes: moved };
			const replacing = replaced === undefined ? noting : { ...noting, replaced };
			const entry: AgentEntry = { ...replacing, at };

			// Answering what the person asked, or the changes they asked for, shows the agent had it.
			if (theirsNext) {
				yield* store.markAllDelivered(found.id, at);
			}

			const version = changed ? found.version + 1 : found.version;

			// The move, what it made of the ask and, on the agent's own move, its waiting, in one write.
			const [kept] = yield* store.move(found.id, [entry], "awaiting_human", at, theirsNext, {
				prompt: shown.prompt,
				version,
				blocking,
			});

			// What the ask shows changed: the uploads its new version shows are recorded with it.
			if (changed) {
				yield* uploads.show(uploadsShown(shown), found.id);
			}

			const updated: AskRecord = {
				...withShown(found, shown),
				version,
				blocking,
				status: "awaiting_human",
				updatedAt: at,
			};

			const change = { at, askId: found.id, actor: found.raisedBy } as const;
			yield* recordChanges([
				{ ...change, type: "answered", entry },
				...(changed
					? [{ ...change, type: "revised" as const, ask: yield* shownNow(updated) }]
					: []),
			]);

			if (yield* relayChange(updated)) {
				yield* relayDue;
			}

			yield* outboxDue;

			return {
				record: updated,
				turn: kept?.seq ?? 0,
				handsBack: theirsNext,
				made: true,
				revised: changed,
			};
		}),
	);

	// A new version starts its thread's room afresh, from what it shows.
	if (revised) {
		yield* roomRevised(record);
	}

	// Off its agent's move, the ask no longer comes due for the gone job.
	if (made && handsBack && record.hook === null) {
		yield* dueGone;
	}

	const ask = yield* view(record);

	if (made) {
		yield* announce("ask.updated", ask, record);
	}

	const move: Move = { ask, turn, handsBack, hook: record.hook };

	return move;
});

/**
 * Makes the agent's next move on an ask it opened: an answer to what the person asked back, a
 * change to what the ask shows, or both, and a change to what blocks the agent.
 *
 * On the agent's own move, it must answer what it owes, and it hands the move back to the person: the
 * agent waits for their reply to it. After they asked something back it answers in `message`; after
 * they asked for changes, or asked back with notes, it moves on every note with it, done or with a
 * reply (`movesProblem`), and a change to the content is the review's next round; after they said
 * they can't do an action, it gives another way, in new steps or a new title, or in `message`. On
 * the person's move it changes the ask, or moves on notes the person has, and leaves the move
 * theirs, and their reply goes to the task or call waiting on the ask. An update is on the person's move but while the agent owes an
 * answer to what they asked back about it, and is changed in place until they read it; then it is
 * closed, as one they dismissed is. A change to what the ask shows makes its next version, and the
 * thread keeps the version it replaced, so a reply to it is refused and can still be read.
 *
 * A move that repeats the agent's latest, before any reply to it reached the agent, is a retry: it
 * changes nothing, and rejoins that move, so the call takes the reply to it, whether the person has
 * given it yet or not, and even if that reply closed the ask.
 *
 * On an ask a hook opened, what it shows is the hook's: the agent's move may only say something, or
 * move on a plan's notes (`hookFieldsProblem`).
 */
export const update = Effect.fn("Space.update")(function* (input: UpdateAskInput) {
	// The agent moves on the ask as it stands.
	return yield* moveOn(input, "agent", () => Effect.void);
});

/**
 * The next round of a plan's review, from plan mode's hook: the plan Claude Code would now leave
 * with, made as the agent's move on the review (`update`), which only the hook may make. It is
 * never read as a retry of an earlier round: the hook's call rejoins the review when the plan is
 * the one it shows, so a plan it reaches here with is always a new round, even one an earlier round
 * showed word for word.
 *
 * The call decided the round on the review as it `read` it, and it is made only on that: a compare
 * and set. If the person replied, the agent moved, or a twin of the call sent the round, in
 * between, it fails `AskMoved` and writes nothing, so it never refuses a round for notes or a
 * question the call never saw, nor marks a reply delivered that no call was handed. A review
 * decided in between fails `AskClosed`, as before.
 */
export const hookRound = Effect.fn("Space.hookRound")(function* (
	input: UpdateAskInput,
	read: AsRead,
) {
	return yield* moveOn(input, "hook", asRead(read));
});

/**
 * Closes an ask the agent opened that no longer needs the person, with the reason they see: the
 * agent's own close, `close_ask`'s, which can record no other origin (`closeAs`).
 */
export const close = Effect.fn("Space.close")(function* (askId: string, reason: string) {
	return yield* closeAs(askId, reason, "agent");
});

/**
 * Closes an ask with no one's decision, with the reason the person sees and who closed it
 * (`origin`): its agent, the hooks job's expiry, or Claude Code's own prompt answering a hook's ask
 * first. Every agent waiting on one of its turns that the person hasn't replied to is woken, and
 * told it closed. Closing it again with the same reason and origin is a retry, and answers the ask
 * as it was closed; any other move on a closed ask is refused. A close of a shared ask queues its
 * relay in the same transaction, which sets the alarm that sends it. So is its `closed` change for
 * the host's ask-events port, with the reason and the origin, made by whose agent raised the ask; a
 * retried close records nothing.
 */
export const closeAs = Effect.fn("Space.closeAs")(function* (
	askId: string,
	reason: string,
	origin: CloseOrigin,
) {
	const closed = yield* closing(askId, reason, origin, "delivered");

	// Refused only for a reply owed, which this close never asks about.
	if (closed === undefined) {
		return yield* Effect.die(new Error(`The close of ${askId} was refused.`));
	}

	return closed;
});

/**
 * `closeAs`, unless the ask owes its agent a reply no call has taken, as a request for changes on a
 * plan, or a question asked back, that came after the call waiting on it left: then it closes
 * nothing, and answers nothing. The agent's next call is handed that reply (`plan`'s owed answer,
 * `findRetry`). It is decided inside the close's own transaction, so a reply that lands after the
 * ask was found open, and before it would close, is never marked delivered and lost by the close.
 */
export const closeUnlessOwed = Effect.fn("Space.closeUnlessOwed")(function* (
	askId: string,
	reason: string,
	origin: CloseOrigin,
) {
	return yield* closing(askId, reason, origin, "unlessOwed");
});

/**
 * `closeAs` for a close the server makes, not the agent: the terminal's, for a plan approved there or
 * a permission prompt at the end of its turn, and the hooks job's expiry. A reply on the ask no call
 * has taken, such as a question asked back, is voided in the close's own transaction (`voided_at`),
 * not marked delivered, as nothing delivered it: it reaches nothing after. Only the agent's own close
 * (`close`) shows the agent had every reply, and marks them delivered.
 */
export const closeVoiding = Effect.fn("Space.closeVoiding")(function* (
	askId: string,
	reason: string,
	origin: CloseOrigin,
) {
	const closed = yield* closing(askId, reason, origin, "voided");

	// Refused only for a reply owed, which this close never asks about.
	if (closed === undefined) {
		return yield* Effect.die(new Error(`The close of ${askId} was refused.`));
	}

	return closed;
});

/**
 * `closeVoiding`, made only while `still` holds of the open ask as the close's own transaction finds
 * it: otherwise it closes nothing, and answers nothing. The gone job closes so (`goneJob`), so an ask
 * whose agent answered it, or came back to it, after the job read it is never closed for its agent
 * having gone. The person's words stay in the thread as they gave them: what is voided is only that a
 * reply no call took will reach a call.
 */
export const closeVoidingIf = Effect.fn("Space.closeVoidingIf")(function* (
	askId: string,
	reason: string,
	origin: CloseOrigin,
	still: (found: AskRecord) => boolean,
) {
	return yield* closing(askId, reason, origin, "voided", still);
});

/**
 * Closes an ask as `closeAs` does, with what becomes of a reply on it no call has taken: marked
 * delivered, as the agent's own close shows it had every reply (`"delivered"`); voided, as at the
 * end of a permission prompt's turn (`"voided"`); or, while there is one, no close at all, answering
 * nothing (`"unlessOwed"`). Given `still`, it closes only an ask it holds of, and otherwise nothing,
 * answering nothing. A close of an ask on its agent's move sets the gone job's time anew, as that ask
 * no longer comes due; but for the gone job's own (`still`), as that job answers its time as it ends.
 */
const closing = Effect.fnUntraced(function* (
	askId: string,
	reason: string,
	origin: CloseOrigin,
	replies: "delivered" | "voided" | "unlessOwed",
	still?: (found: AskRecord) => boolean,
) {
	const store = yield* AskStore;
	const at = yield* now;

	const { record, made, left, awaited } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);

			if (found.status === "closed") {
				const thread = (yield* store.thread(found)).map((row) => row.entry);
				const last = thread.at(-1);

				if (
					last?.author === "agent" &&
					last.closed === reason &&
					(last.origin ?? "agent") === origin
				) {
					return { record: found, made: false, left: false, awaited: false };
				}

				return yield* askClosed(found, thread);
			}

			// No longer as the close needs it: it closes nothing.
			if (still !== undefined && !still(found)) {
				return { record: found, made: false, left: true, awaited: false };
			}

			if (replies === "unlessOwed") {
				const rows = yield* store.thread(found);

				if (rows.some((row) => row.entry.author === "human" && untaken(row))) {
					return { record: found, made: false, left: true, awaited: false };
				}
			}

			// A turn's end voids what no call took; otherwise closing the ask shows the agent had every
			// reply on it. Delivered, but for what was voided.
			if (replies === "voided") {
				yield* store.voidUntakenOn(found.id, at);
			}

			yield* store.markAllDelivered(found.id, at);
			yield* store.move(
				found.id,
				[{ author: "agent", closed: reason, origin, at }],
				"closed",
				at,
				false,
			);

			const closed: AskRecord = { ...found, status: "closed", updatedAt: at, closedAt: at };
			yield* recordChanges([
				{ type: "closed", at, askId: found.id, actor: found.raisedBy, reason, origin },
			]);

			if (yield* relayChange(closed)) {
				yield* relayDue;
			}

			yield* outboxDue;

			return { record: closed, made: true, left: false, awaited: awaitsItsAgent(found) };
		}),
	);

	if (left) {
		return undefined;
	}

	if (made) {
		yield* (yield* Waiting).wake(askId);
		// Closed, its thread's room is finished.
		yield* roomClosed(askId);
	}

	if (awaited && still === undefined) {
		yield* dueGone;
	}

	const ask = yield* view(record);

	if (made) {
		yield* announce("ask.updated", ask, record);
	}

	return ask;
});
