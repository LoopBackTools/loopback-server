import { type AgentEntry, type Ask, hasWords, type UpdateAskInput } from "@loopbacktools/contract";
import { Effect, Option } from "effect";
import {
	type AskRecord,
	blockingAfter,
	choiceImages,
	type EntryRecord,
	checkSize,
	equivalent,
	fieldsProblem,
	replacedOf,
	type Shown,
	shownAfter,
	statusAfter,
	withShown,
} from "../domain/ask.ts";
import { AskClosed, ContentInvalid } from "../domain/errors.ts";
import { announce, checkImages, checkUploads, findAsk, now, view } from "./asks.ts";
import { Host } from "./services.ts";
import { AskStore } from "./store.ts";

/**
 * The agent's own moves on an ask it opened, after opening it: `update`, which answers what the
 * person asked back or changes what the ask shows, and `close`.
 */

/** An agent's move on an ask, as recorded: the ask, its turn, and whether it handed the move back. */
export interface Move {
	readonly ask: Ask;
	/** The thread entry the move is. */
	readonly turn: number;
	/**
	 * Whether the move handed the ask back to the person, made on the agent's own move: its reply to
	 * the move is what the agent now waits for. A move on the person's move leaves their reply to the
	 * call already waiting for it.
	 */
	readonly handsBack: boolean;
}

/** What the agent said in a move, if it said anything: a message of only spaces says nothing. */
const said = (input: UpdateAskInput): string | undefined =>
	hasWords(input.message) ? input.message : undefined;

/**
 * Whether the agent's move at `index` of the thread handed the ask back: the entry before it is a
 * reply of the person's that left the move with the agent.
 */
const handedBack = (record: AskRecord, thread: readonly EntryRecord[], index: number): boolean => {
	const before = thread[index - 1]?.entry;
	if (before?.author !== "human") return false;
	const earlier = thread.slice(0, index - 1).map((row) => row.entry);
	return statusAfter(record, earlier, before.reply) === "awaiting_agent";
};

/**
 * The move a retried `update_ask` repeats, if it repeats one: one of the agent's moves since the last
 * reply of the person's that reached it, which this one would have made. It said the same, and the
 * ask as it stood before it, changed by these fields, is the ask as it stood right after it: the
 * version the next move replaced, or the ask as it stands for the latest move. What blocks the agent
 * isn't kept per move, so only the latest move is held to it. The latest such move is the one
 * rejoined, so the call takes the reply to it, even after the agent changed the ask on the person's
 * move since. Once a reply after a move has reached the agent, it has seen past the move, so the same
 * move again is a new one, and a close of the agent's own ends every move before it.
 */
const repeats = Effect.fnUntraced(function* (
	record: AskRecord,
	thread: readonly EntryRecord[],
	input: UpdateAskInput,
) {
	// A briefing's moves are answer_briefing's, whatever words they hold.
	if (record.kind === "briefing" || fieldsProblem(record.kind, input) !== undefined) {
		return undefined;
	}
	const message = said(input);
	// What the ask showed right after the move looked at: as it stands, for the latest.
	let after: Shown = record;
	let latest = true;
	for (let index = thread.length - 1; index >= 0; index--) {
		const row = thread[index];
		if (row === undefined) continue;
		const { entry } = row;
		if (entry.author === "human") {
			if (row.deliveredAt !== null) return undefined;
			continue;
		}
		if (entry.closed !== undefined) return undefined;
		// What the ask showed before the move: the version it replaced, or else what it showed after.
		const before: Shown = entry.replaced ?? after;
		const made = yield* Effect.option(shownAfter(before, input));
		const blocks = !latest || blockingAfter(record.blocking, input) === record.blocking;
		if (
			entry.message === message &&
			blocks &&
			Option.isSome(made) &&
			equivalent(made.value.prompt, after.prompt)
		) {
			return { turn: row.seq, handsBack: handedBack(record, thread, index) };
		}
		after = before;
		latest = false;
	}
	return undefined;
});

/**
 * Makes the agent's next move on an ask it opened: an answer to what the person asked back, a
 * change to what the ask shows, or both, and a change to what blocks the agent.
 *
 * On the agent's own move, after the person asked something back, it must answer in `message`, and
 * it hands the move back to them: the agent waits for their reply to it. On the person's move it
 * changes the ask and leaves the move theirs, and their reply goes to the call already waiting for
 * it. A change to what the ask shows makes its next version, and the thread keeps the version it
 * replaced, so a reply to it is refused and can still be read.
 *
 * A move that repeats the agent's latest, before any reply to it reached the agent, is a retry: it
 * changes nothing, and rejoins that move, so the call takes the reply to it, whether the person has
 * given it yet or not, and even if that reply closed the ask.
 */
export const update = Effect.fn("Space.update")(function* (input: UpdateAskInput) {
	const store = yield* AskStore;
	const at = yield* now;
	const { record, turn, handsBack, made } = yield* store.transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(input.askId);
			const thread = yield* store.thread(found.id);
			const repeated = yield* repeats(found, thread, input);
			if (repeated !== undefined) return { record: found, ...repeated, made: false };
			if (found.status === "closed") return yield* new AskClosed({ askId: found.id });
			if (found.kind === "briefing") {
				return yield* new ContentInvalid({
					reason: "This is a briefing: answer it with answer_briefing, on each point.",
				});
			}
			const misfit = fieldsProblem(found.kind, input);
			if (misfit !== undefined) return yield* new ContentInvalid({ reason: misfit });
			if (input.notes !== undefined && input.notes.length > 0) {
				return yield* new ContentInvalid({
					reason: 'This review has no notes to move on: leave out "notes".',
				});
			}
			const message = said(input);
			const shown = yield* shownAfter(found, input);
			const blocking = blockingAfter(found.blocking, input);
			const changed = !equivalent(shown.prompt, found.prompt);
			// On their own move the agent owes an answer to what the person asked back.
			const theirsNext = found.status === "awaiting_agent";
			if (theirsNext && message === undefined) {
				return yield* new ContentInvalid({ reason: "Answer what they asked in message." });
			}
			if (!changed && blocking === found.blocking && message === undefined) {
				return yield* new ContentInvalid({
					reason: "This move changes nothing and says nothing: send what changed, or a message.",
				});
			}
			yield* checkSize({ prompt: shown.prompt, message });
			if (shown.kind === "question") yield* checkUploads(choiceImages(shown.prompt.questions));
			if (shown.kind === "review") yield* checkImages(shown.prompt.content);
			const replaced = changed ? replacedOf(found, found.version) : undefined;
			const entry: AgentEntry = {
				author: "agent",
				...(message === undefined ? {} : { message }),
				...(replaced === undefined ? {} : { replaced }),
				at,
			};
			// Answering what the person asked shows the agent had it.
			if (theirsNext) yield* store.markAllDelivered(found.id, at);
			const version = changed ? found.version + 1 : found.version;
			// The move, what it made of the ask and, on the agent's own move, its waiting, in one write.
			const [moved] = yield* store.move(found.id, [entry], "awaiting_human", at, theirsNext, {
				prompt: shown.prompt,
				version,
				blocking,
			});
			const updated: AskRecord = {
				...withShown(found, shown),
				version,
				blocking,
				status: "awaiting_human",
				updatedAt: at,
			};
			return { record: updated, turn: moved?.seq ?? 0, handsBack: theirsNext, made: true };
		}),
	);
	const ask = yield* view(record);
	if (made) yield* announce("ask.updated", ask);
	const move: Move = { ask, turn, handsBack };
	return move;
});

/**
 * Closes an ask the agent opened that no longer needs the person, with the reason they see. Every
 * agent waiting on one of its turns that the person hasn't replied to is woken, and told the agent
 * closed it. Closing it again with the same reason is a retry, and answers the ask as it was closed;
 * any other move on a closed ask is refused.
 */
export const close = Effect.fn("Space.close")(function* (askId: string, reason: string) {
	const store = yield* AskStore;
	const host = yield* Host;
	const at = yield* now;
	const { record, made } = yield* store.transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);
			if (found.status === "closed") {
				const last = (yield* store.thread(found.id)).at(-1)?.entry;
				if (last?.author === "agent" && last.closed === reason) {
					return { record: found, made: false };
				}
				return yield* new AskClosed({ askId: found.id });
			}
			// Closing the ask shows the agent had every reply on it.
			yield* store.markAllDelivered(found.id, at);
			yield* store.move(found.id, [{ author: "agent", closed: reason, at }], "closed", at, false);
			const closed: AskRecord = { ...found, status: "closed", updatedAt: at, closedAt: at };
			return { record: closed, made: true };
		}),
	);
	if (made) yield* host.wake(askId);
	const ask = yield* view(record);
	if (made) yield* announce("ask.updated", ask);
	return ask;
});
