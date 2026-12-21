import { bytesOf, peopleOf } from "@loopbacktools/contract";
import type { Ask } from "@loopbacktools/contract";
import { Cause, Clock, Effect, Exit, Option, Result } from "effect";
import { EVENTS } from "../../log/events.ts";
import type { Fields } from "../../log/index.ts";
import { epochOf, standingOf } from "../domain/ask.ts";
import type { AskRecord } from "../domain/ask.ts";
import { drawRetryAfter, firstBatch } from "../domain/batches.ts";
import { StoreOwner } from "../domain/reader.ts";
import type { Reader } from "../domain/reader.ts";
import { ANSWER_MS } from "./alarm.ts";
import type { AlarmJob } from "./alarm.ts";
import { findAsk, view } from "./asks.ts";
import { letGo } from "./audience.ts";
import { RelayStore } from "./outbox-store.ts";
import type { IdentityStore, OutboxStore } from "./outbox-store.ts";
import type { Rooms } from "./rooms.ts";
import { JobStreaks } from "./job-streaks.ts";
import { SpaceUnreachable, Workspace } from "./services.ts";
import type { Host } from "./services.ts";
import type { RelayedAsk, Waiting } from "./services.ts";
import type { Transactions } from "./storage.ts";
import { ThreadUnreadable } from "./store.ts";
import type { AskStore, MarkStore } from "./store.ts";
import type { AttentionStore } from "./attention.ts";

/**
 * A person's store's relay of its shared asks to its workspace's store, which keeps the pointers
 * the people they are shared with find them by. A change to an ask the store's person shares, or
 * whose audience no longer reaches someone, queues the ask in the change's own transaction
 * (`relayChange`, relay-queue.ts), whose last write makes the relay job due (`relayDue`), so the
 * alarm commits with the row; and the job sends each queued ask as it then stands, a batch at a
 * time, until none is left. It runs wherever the core does, whether or not its host gives the
 * ask-events port, which it is not.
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
 * How the relay has fared lately (`JobStreaks`, kept with the store so a restart carries it on):
 * `failed`, the batches in a row it didn't send, for whatever reason, which its back-off waits on;
 * and `refused`, the batches in a row the workspace's store refused by its answer, which decide when
 * the first ask goes alone.
 */
const RELAY_JOB = "relay";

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
 * Whether the workspace's store never answered a call: every try at it met a reset, an overload or
 * a broken transport (`SpaceUnreachable`), or its time was up (`ANSWER_MS`), so the store said
 * nothing of what was sent.
 */
const unanswered = (cause: Cause.Cause<unknown>) => {
	if (Option.exists(Cause.findErrorOption(cause), Cause.isTimeoutError)) {
		return true;
	}

	const defect = Cause.findDefect(cause);

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	return Result.isSuccess(defect) && defect.success instanceof SpaceUnreachable;
};

/**
 * The ask as the relay sends it, from its read numbered `version` (`RelayStore.readNumber`): whole, or
 * by its head alone past `RELAY_ASK_BYTES`, with whether a hook opened it and whether no agent hears a
 * question back on it, as its `record` says (`standingOf`), and, when its audience names people, what
 * each was stamped with as it was shared with them (`audienceEpochs`), which only its head carries.
 */
export const relayed = (
	ask: Ask,
	record: Pick<AskRecord, "kind" | "hook" | "hookRequest" | "audienceEpochs">,
	dropped: ReadonlyArray<string>,
	version: number,
	turns = true,
): RelayedAsk => {
	const people = peopleOf(ask.audience);

	const head = {
		id: ask.id,
		owner: ask.owner,
		audience: ask.audience,
		...standingOf(record),
		createdAt: ask.createdAt,
		closedAt: ask.closedAt ?? null,
		version,
	};

	const epochs = Object.fromEntries(
		people.map((person) => [person, epochOf(record.audienceEpochs, person)]),
	);

	const sent: RelayedAsk = {
		head: people.length === 0 ? head : { ...head, epochs },
		ask: bytesOf(ask) > RELAY_ASK_BYTES ? null : ask,
		dropped,
	};

	return turns ? sent : { ...sent, turns: false };
};

/**
 * The relay job: reads the queued asks in order of their ids, each as it stands now, as its owner
 * reads it with no one's marks, and sends the head of them that fits a batch (`firstBatch`) to the
 * workspace's store, which tells each sharee of it as they read it. Before it reads any, it takes
 * the read's number (`RelayStore.readNumber`), which each head carries, so the workspace's store,
 * which takes no head of an ask below the highest it took, never lets a batch that lands late, as one
 * whose wait ran out before it landed, put back what a later read sent. The workspace's store answers
 * whom the batch's asks name that it set no pointer for, with the asks naming them so: someone
 * whose removal from the workspace has begun, or someone an ask was shared with before they last
 * left, whose stamp in it isn't how many times they have left now (`applyShares`). Before the job
 * forgets the batch, each of those asks lets them go (`letGo`), as their removal does, so a share
 * relayed while the removal is under way ends as one made before it, and so does one made before
 * it whose relay lands only once it is done, whoever has joined by their id since; but only an ask
 * that still stamps them as the batch carried it, so a share its owner made anew with them while
 * the batch was sent stands. It forgets each ask it sent only at the version it sent, so a change
 * made meanwhile, letting someone go among them, is sent again. It is due again at once while any
 * ask is left, and not until asked once none is. A batch the workspace's store didn't take stays
 * queued, and is sent again 5 to 10 s on, the wait doubling with each failure in a row up to five
 * minutes (`retryAfter`). It runs as the store's own person, who sees every ask.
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
	| RelayStore
	| AskStore
	| MarkStore
	| OutboxStore
	| IdentityStore
	| AttentionStore
	| Transactions
	| Workspace
	| JobStreaks
	| Host
	| Waiting
	| Rooms
	| Reader
	| StoreOwner
> = {
	name: "relay",
	run: Effect.gen(function* () {
		const relay = yield* RelayStore;
		const streaks = yield* JobStreaks;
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

		const { failed, refused } = yield* streaks.of(RELAY_JOB);
		const alone = refused >= RELAY_ALONE_AFTER;
		// Taken before any ask is read, so every head read after it carries a higher one.
		const version = yield* relay.readNumber;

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
				const dueAt = now + (yield* drawRetryAfter(streak.failed));
				yield* streaks.keep(RELAY_JOB, { ...streak, dueAt });
				yield* Effect.logWarning(why.message, cause).pipe(
					Effect.annotateLogs({
						event: why.event,
						...why.fields,
						"loopback.attempt": streak.failed,
					}),
				);

				return dueAt;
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
					Effect.map(view(found), (ask) => relayed(ask, found, row.dropped, version, row.turns)),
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
				(yield* Workspace)
					.applyShares(
						person,
						batch.map((item) => item.sent),
					)
					.pipe(Effect.timeout(ANSWER_MS)),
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
					yield* streaks.end(RELAY_JOB);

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

			yield* streaks.end(RELAY_JOB);

			// Before the batch is forgotten, so a job that dies letting someone go sends it again; each
			// from those asks alone that still stamp them as the batch did.
			const heads = new Map(batch.map(({ sent: { head } }) => [head.id, head]));

			for (const { person: sharee, asks } of sent.value) {
				const stamped = new Map(
					asks.flatMap((id): Array<[string, number]> => {
						const head = heads.get(id);

						return head === undefined ? [] : [[id, epochOf(head.epochs ?? {}, sharee)]];
					}),
				);

				yield* letGo(sharee, stamped);
			}

			for (const { row } of batch) {
				yield* relay.done(row.askId, row.version);
			}
		}

		return (yield* relay.waiting) ? now : null;
	}),
	next: Effect.gen(function* () {
		if (!(yield* (yield* RelayStore).waiting)) {
			return null;
		}

		// A store that wakes is told when the job's last try put it off to, not that it is due now.
		return Math.max(
			yield* Clock.currentTimeMillis,
			(yield* (yield* JobStreaks).of(RELAY_JOB)).dueAt,
		);
	}),
};
