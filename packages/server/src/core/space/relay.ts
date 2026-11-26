import { peopleOf } from "@loopbacktools/contract";
import type { Ask, Audience } from "@loopbacktools/contract";
import { Cause, Clock, Effect, Exit, Option, Result } from "effect";
import { EVENTS } from "../../log/events.ts";
import type { Fields } from "../../log/index.ts";
import { standingOf } from "../domain/ask.ts";
import type { AskRecord } from "../domain/ask.ts";
import { bytesOf, firstBatch, retryAfter } from "../domain/batches.ts";
import { StoreOwner } from "../domain/reader.ts";
import type { Reader } from "../domain/reader.ts";
import type { AlarmJob } from "./alarm.ts";
import { findAsk, view } from "./asks.ts";
import { RelayStore } from "./outbox-store.ts";
import { Host, SpaceUnreachable, Workspace } from "./services.ts";
import type { RelayedAsk, Waiting } from "./services.ts";
import { ThreadUnreadable } from "./store.ts";
import type { AskStore, MarkStore } from "./store.ts";

/**
 * A person's store's relay of its shared asks to its workspace's store, which keeps the pointers
 * the people they are shared with find them by. A change to an ask the store's person shares, or
 * whose audience no longer reaches someone, queues the ask in the change's own transaction
 * (`relayChange`), whose last write makes the relay job due (`relayDue`), so the alarm commits with
 * the row; and the job sends each queued ask as it then stands, a batch at a time, until none is
 * left. It runs wherever the core does, whether or not its host gives the ask-events port, which it
 * is not.
 */

/** How many asks one batch to the workspace's store holds at most. */
export const RELAY_BATCH = 50;

/** How many bytes of JSON one batch holds at most, beyond its first ask, which always goes. */
export const RELAY_BATCH_BYTES = 1024 * 1024;

/**
 * How large an ask may be, as JSON, to be relayed whole: its thread keeps every version it
 * replaced, so one changed often outgrows any batch. Past it the ask goes by its head alone, which
 * moves its pointers, and the people it is shared with see the change on their next page.
 */
export const RELAY_ASK_BYTES = 1024 * 1024;

/**
 * How many batches in a row the workspace's store may refuse, by its answer, before the relay sends
 * the first ask queued alone, to find one it refuses whatever comes with it.
 */
export const RELAY_ALONE_AFTER = 3;

/**
 * How each store's relay has fared lately, by the store's host: `failed`, the batches in a row it
 * didn't send, for whatever reason, which its back-off waits on; and `refused`, the batches in a row
 * the workspace's store refused by its answer, which decide when the first ask goes alone. Kept in
 * its object's memory, so a restarted store starts both afresh.
 */
const streaks = new WeakMap<
	Host["Service"],
	{ readonly failed: number; readonly refused: number }
>();

/**
 * Whether reading a queued ask failed because this code can't read it, and never will: no row of it
 * this code reads (`AskNotFound`, as `find` leaves out one it can't), or a thread it can't
 * (`ThreadUnreadable`). Anything else, a storage error among them, may pass.
 */
const unreadable = (cause: Cause.Cause<unknown>) => {
	if (Option.isSome(Cause.findErrorOption(cause))) {
		return true;
	}

	const defect = Cause.findDefect(cause);

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	return Result.isSuccess(defect) && defect.success instanceof ThreadUnreadable;
};

/**
 * Whether the workspace's store never answered a call (`SpaceUnreachable`): every try at it met a
 * reset, an overload or a broken transport, so the store said nothing of what was sent.
 */
const unanswered = (cause: Cause.Cause<unknown>) => {
	const defect = Cause.findDefect(cause);

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	return Result.isSuccess(defect) && defect.success instanceof SpaceUnreachable;
};

/** Whether an audience reaches anyone beyond the ask's owner. */
const reachesBeyond = (audience: Audience) =>
	audience.workspace || audience.groups.length > 0 || peopleOf(audience).length > 0;

/**
 * In a person's store, inside a change's transaction: queues the ask for the relay when its
 * audience reaches beyond its owner, or when the change `dropped` principals it no longer reaches,
 * so the pointers move with the change or not at all, and answers whether it queued it. The
 * workspace's store, whose asks are no one's, queues nothing. A change to an ask shared with no one
 * reads and writes nothing of the relay.
 */
export const relayChange = (
	record: AskRecord,
	dropped: ReadonlyArray<string> = [],
): Effect.Effect<boolean, never, RelayStore | Host> =>
	Effect.gen(function* () {
		if ((yield* Host).owner() === undefined) {
			return false;
		}

		if (!reachesBeyond(record.audience) && dropped.length === 0) {
			return false;
		}

		yield* (yield* RelayStore).enqueue(record.id, dropped);

		return true;
	});

/**
 * Inside a change's transaction that queued an ask (`relayChange`), as its last write: the relay job
 * is due now, and the store's alarm is set for it in the same transaction (`Host.arm`), so a store
 * reset as the change commits still sends it. A change that queued nothing calls none of this, and
 * leaves the job's time, a back-off among them, as it was.
 */
export const relayDue: Effect.Effect<void, never, Host> = Effect.gen(function* () {
	yield* (yield* Host).arm("relay", yield* Clock.currentTimeMillis);
});

/**
 * The ask as the relay sends it: whole, or by its head alone past `RELAY_ASK_BYTES`, with whether a
 * hook opened it and whether no agent hears a question back on it, as its `record` says
 * (`standingOf`).
 */
export const relayed = (
	ask: Ask,
	record: Pick<AskRecord, "kind" | "hook" | "hookRequest">,
	dropped: ReadonlyArray<string>,
): RelayedAsk => ({
	head: {
		id: ask.id,
		owner: ask.owner,
		audience: ask.audience,
		...standingOf(record),
		createdAt: ask.createdAt,
		closedAt: ask.closedAt ?? null,
	},
	ask: bytesOf(ask) > RELAY_ASK_BYTES ? null : ask,
	dropped,
});

/**
 * The relay job: reads the queued asks in order of their ids, each as it stands now, as its owner
 * reads it with no one's marks, and sends the head of them that fits a batch (`firstBatch`) to the
 * workspace's store, which tells each sharee of it as they read it. It forgets each ask it sent only at the version it sent, so a change made
 * meanwhile is sent again. It is due again at once while any ask is left, and not until asked once
 * none is. A batch the workspace's store didn't take stays queued, and is sent again 10 s on, the
 * wait doubling with each failure in a row up to five minutes. It runs as the store's own person,
 * who sees every ask.
 *
 * Nothing queued stops the queue for good. An ask this code can't read (`unreadable`) is dropped
 * from it, logged; one it couldn't read for now stays, and the job backs off as for a batch not
 * taken. After `RELAY_ALONE_AFTER` batches in a row the workspace's store refused, the first ask
 * queued goes alone: if the workspace's store refuses that too, as it would an ask whose arguments
 * it can't read, it is logged and dropped, and the asks behind it go on. Only the store's answer is a
 * refusal: a failure it gave, or a defect it returned. A call it never answered (`unanswered`), and
 * an ask this store couldn't read for now, back off as a batch not taken does and count toward no
 * refusal, so an outage of the workspace's store drops nothing, however long it lasts. A refusal for
 * the workspace's erasure, or the person's removal (`SpaceErasing`), drops nothing either: the rows
 * wait for the store's own erasure.
 */
export const relayJob: AlarmJob<
	RelayStore | AskStore | MarkStore | Workspace | Host | Waiting | Reader | StoreOwner
> = {
	name: "relay",
	run: Effect.gen(function* () {
		const relay = yield* RelayStore;
		const host = yield* Host;
		const { person } = yield* StoreOwner;
		const now = yield* Clock.currentTimeMillis;

		if (person === null) {
			return null;
		}

		const rows = yield* relay.next(RELAY_BATCH);

		// Nothing queued, and nothing awaited that a change could land in: not until asked.
		if (rows.length === 0) {
			return null;
		}

		const { failed, refused } = streaks.get(host) ?? { failed: 0, refused: 0 };
		const alone = refused >= RELAY_ALONE_AFTER;

		// A batch not sent: the job is put off, and once more counted refused when the workspace's
		// store refused it by its answer. Each is a warning, its event and message saying why, and its
		// failure's type alone.
		const backOff = (
			why: { readonly event: string; readonly message: string; readonly fields: Fields },
			cause: Cause.Cause<unknown>,
			refusal: boolean,
		) =>
			Effect.gen(function* () {
				const streak = { failed: failed + 1, refused: refusal ? refused + 1 : refused };
				streaks.set(host, streak);
				yield* Effect.logWarning(why.message, cause).pipe(
					Effect.annotateLogs({
						event: why.event,
						...why.fields,
						"loopback.attempt": streak.failed,
					}),
				);

				return now + retryAfter(streak.failed);
			});

		// Read until what is read passes a batch's bytes: the batch can't take more than that.
		const read: Array<{
			readonly row: (typeof rows)[number];
			readonly sent: RelayedAsk;
			size: number;
		}> = [];

		let bytes = 0;

		for (const row of alone ? rows.slice(0, 1) : rows) {
			if (bytes > RELAY_BATCH_BYTES) {
				break;
			}

			const standing = yield* Effect.exit(
				Effect.flatMap(findAsk(row.askId), (found) =>
					Effect.map(view(found), (ask) => relayed(ask, found, row.dropped)),
				),
			);

			if (Exit.isFailure(standing)) {
				if (!unreadable(standing.cause)) {
					return yield* backOff(
						{
							event: EVENTS.relayAskUnavailable,
							message: "An ask couldn't be read to relay it, so the relay waits",
							fields: { "loopback.ask.id": row.askId },
						},
						standing.cause,
						false,
					);
				}

				yield* Effect.logError("An ask can't be read, so it isn't relayed", standing.cause).pipe(
					Effect.annotateLogs({ event: EVENTS.relayAskUnreadable, "loopback.ask.id": row.askId }),
				);
				yield* relay.done(row.askId, row.version);
				continue;
			}

			const sent = standing.value;
			const size = bytesOf(sent);
			bytes += size;
			read.push({ row, sent, size });
		}

		const batch = firstBatch(read, (item) => item.size, {
			count: RELAY_BATCH,
			bytes: RELAY_BATCH_BYTES,
		});

		if (batch.length > 0) {
			const sent = yield* Effect.exit(
				(yield* Workspace).applyShares(
					person,
					batch.map((item) => item.sent),
				),
			);

			if (Exit.isFailure(sent)) {
				if (unanswered(sent.cause)) {
					return yield* backOff(
						{
							event: EVENTS.relayUnanswered,
							message: "The workspace's store didn't answer the relay, so it waits",
							fields: { "loopback.asks": batch.length },
						},
						sent.cause,
						false,
					);
				}

				const erasing = Option.isSome(Cause.findErrorOption(sent.cause));
				const [only] = batch;

				if (alone && !erasing && only !== undefined) {
					yield* Effect.logError(
						"The workspace's store refused an ask sent on its own, so it isn't relayed",
						sent.cause,
					).pipe(
						Effect.annotateLogs({
							event: EVENTS.relayAskRefused,
							"loopback.ask.id": only.row.askId,
							"loopback.refused": refused,
						}),
					);
					yield* relay.done(only.row.askId, only.row.version);
					streaks.delete(host);

					return now;
				}

				return yield* backOff(
					{
						event: EVENTS.relayNotTaken,
						message: "The workspace's store didn't take the relay's batch, so it waits",
						fields: { "loopback.asks": batch.length },
					},
					sent.cause,
					true,
				);
			}

			streaks.delete(host);

			for (const { row } of batch) {
				yield* relay.done(row.askId, row.version);
			}
		}

		return (yield* relay.waiting) ? now : null;
	}),
	next: Effect.gen(function* () {
		return (yield* (yield* RelayStore).waiting) ? yield* Clock.currentTimeMillis : null;
	}),
};
