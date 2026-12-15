import { Effect } from "effect";
import { AGENT_GONE } from "../domain/ask.ts";
import type { AskRecord } from "../domain/ask.ts";
import type { Reader, StoreOwner } from "../domain/reader.ts";
import type { AlarmJob } from "./alarm.ts";
import { askClock, awaitsItsAgent, leased, goneDue, nextGoneDue, now } from "./asks.ts";
import { closeVoidingIf } from "./moves.ts";
import type { JobStreaks } from "./job-streaks.ts";
import type { IdentityStore, OutboxStore, RelayStore } from "./outbox-store.ts";
import type { PauseStore } from "./pauses.ts";
import type { Rooms } from "./rooms.ts";
import type { Host } from "./services.ts";
import { Waiting } from "./services.ts";
import type { Transactions } from "./storage.ts";
import { AskStore } from "./store.ts";
import type { MarkStore } from "./store.ts";
import type { AttentionStore } from "./attention.ts";

/**
 * The gone job: closes every ask on its agent's move (`awaitsItsAgent`), one the person asked back
 * on, asked changes on or said they can't do, whose agent has gone: no wait is open on it, and no
 * task follows it, the test of whether an agent waits on it. It comes due at least an hour after
 * its agent was last there, as written, or after the person's reply that left it so, if no agent
 * was there then, and never while a call made again with its arguments could still rejoin it, as a
 * blocking call whose wait ran out is told to (`goneDue`): an agent's wait there is written as it
 * starts and as it ends (`noteWaiting`), and a task's following as it ends (`noteLeaving`), so it
 * never comes due sooner than an hour after the agent was there, and an agent that comes back
 * starts the hour again.
 *
 * It closes as the agent's close whose reason is `AGENT_GONE`, origin `expiry`, as the hooks job
 * closes a hook's ask (`closeVoiding`): the person's reply stays in the thread as they gave it, and
 * one no call took is voided with the close, as nothing delivered it. The close is decided in its
 * own transaction (`closeVoidingIf`), so an ask whose agent answered it or came back to it since
 * the job read it stays open. One that comes due while an agent waits on it is left, and noted as
 * waited on now, so it comes due again from then, as the hooks job does. It answers when the next
 * one is due, from the asks it read and didn't try to close, as the hooks job does: one it tried
 * and couldn't, as one this code can't read, is never counted, so no such ask keeps the alarm set
 * for a time already past, which would run again at once, and again. One a later revision wrote it
 * never reads. It runs as the store's own person, who sees every ask the store holds; a hook's ask
 * is the hooks job's.
 */
export const goneJob: AlarmJob<
	| AskStore
	| MarkStore
	| RelayStore
	| OutboxStore
	| JobStreaks
	| IdentityStore
	| AttentionStore
	| PauseStore
	| Host
	| Waiting
	| Rooms
	| Transactions
	| Reader
	| StoreOwner
> = {
	name: "gone",
	run: Effect.gen(function* () {
		const store = yield* AskStore;
		const waiting = yield* Waiting;
		const stamp = yield* now;
		const at = Date.parse(stamp);
		const clock = yield* askClock;

		/** Whether an agent is there: waiting on the ask, or an older edge's poll following it as a task. */
		const there = (record: Pick<AskRecord, "id">) =>
			waiting.waiters(record.id) > 0 || leased(waiting, record.id, stamp);

		let soonest: number | null = null;

		/** Counts an ask's due time in, when it is the soonest yet. */
		const counts = (due: number) => {
			if (soonest === null || due < soonest) {
				soonest = due;
			}
		};

		for (const row of yield* store.awaitingAgent) {
			const due = goneDue(row, clock);

			if (due > at) {
				counts(due);
				continue;
			}

			if (there(row)) {
				yield* store.touchWaited(row.id, stamp);
				counts(goneDue({ ...row, lastWaitedAt: stamp }, clock));
				continue;
			}

			yield* closeVoidingIf(
				row.id,
				AGENT_GONE,
				"expiry",
				(found) => awaitsItsAgent(found) && goneDue(found, clock) <= at && !there(found),
			).pipe(Effect.catchTags({ AskNotFound: () => Effect.void, AskClosed: () => Effect.void }));
		}

		return soonest;
	}),
	next: nextGoneDue(),
};
