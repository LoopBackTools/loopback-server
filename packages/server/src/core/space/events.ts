import { bytesOf } from "@loopbacktools/contract";
import { Clock, Effect, Exit, Option } from "effect";
import { EVENTS } from "../../log/events.ts";
import { drawRetryAfter, firstBatch } from "../domain/batches.ts";
import { AskEvents } from "../domain/events.ts";
import type { ChangeDraft } from "../domain/events.ts";
import type { AlarmJob } from "./alarm.ts";
import { attentionDue } from "./attention.ts";
import type { AttentionStore } from "./attention.ts";
import { IdentityStore, OutboxStore } from "./outbox-store.ts";
import { Host } from "./services.ts";

/**
 * A person's store's outbox to its host's ask-events port. Each change to an ask is written to it in
 * the change's own transaction (`recordChanges`), so a change is never lost and never handed over
 * without having happened; the same transaction, as its last write, makes the outbox job due
 * (`outboxDue`), so the alarm commits with the rows; and the job hands the outbox to the port a
 * batch at a time, in the order the changes were made, deleting each batch once the port takes it.
 * A store whose host gives no port, and the workspace's store, whose asks are no one's, write
 * nothing. See docs/architecture.md, "The ask-events port".
 */

/** How many changes one batch to the port holds at most: one outbox row each. */
export const OUTBOX_BATCH = 100;

/** How many bytes of JSON one batch holds at most, beyond its first change, which always goes. */
export const OUTBOX_BATCH_BYTES = 1024 * 1024;

/**
 * How many batches in a row each store's port has refused, by the store's host: kept in its object's
 * memory, so a restarted store starts its back-off afresh.
 */
const failures = new WeakMap<Host["Service"], number>();

/** Whether the store hands its changes to a port: a person's store, whose host gave it one. */
const handsOver = Effect.gen(function* () {
	if ((yield* Host).owner() === undefined) {
		return false;
	}

	return Option.isSome(yield* Effect.serviceOption(AskEvents));
});

/**
 * Inside a change's transaction, after the write it describes: one outbox row for each draft, in
 * order, when the store hands its changes to a port, and nothing otherwise (RV-20); and the store's
 * person due for the attention port (`attentionDue`), which writes nothing where it isn't given. Each is stamped
 * with an id of its own and the store's workspace and person, from the name it recorded.
 */
export const recordChanges = (
	drafts: ReadonlyArray<ChangeDraft>,
): Effect.Effect<void, never, OutboxStore | IdentityStore | AttentionStore | Host> =>
	Effect.gen(function* () {
		const owner = (yield* Host).owner();

		if (drafts.length === 0 || owner === undefined) {
			return;
		}

		// A change to an ask may change its owner's Your turn; those it is shared with hear of it
		// from the workspace's store, as the change reaches it (`applyShares`).
		yield* attentionDue([owner]);

		if (!(yield* handsOver)) {
			return;
		}

		const name = yield* (yield* IdentityStore).read;

		if (Option.isNone(name) || name.value.person === undefined) {
			return yield* Effect.die(
				new Error("A person's store recorded a change before it knew whose store it is."),
			);
		}

		const { space, person } = name.value;
		yield* (yield* OutboxStore).append(
			drafts.map((draft) => ({ ...draft, id: crypto.randomUUID(), workspace: space, person })),
		);
	});

/**
 * Inside a change's transaction that recorded changes (`recordChanges`), as its last write: the
 * outbox job is due now, and the store's alarm is set for it in the same transaction (`Host.arm`),
 * so a store reset as the change commits still hands the changes over. A port that refused the last
 * batch is tried again at its back-off's time, which the new change waits for too, rather than each
 * change trying it again at once: the alarm already set for that time commits as it is.
 */
export const outboxDue: Effect.Effect<void, never, Host> = Effect.gen(function* () {
	const host = yield* Host;

	if (!(yield* handsOver) || failures.has(host)) {
		return;
	}

	yield* host.arm("outbox", yield* Clock.currentTimeMillis);
});

/**
 * The outbox job: reads the oldest changes and hands the head of them that fits a batch
 * (`firstBatch`: the first always, then up to `OUTBOX_BATCH` changes and `OUTBOX_BATCH_BYTES`) to
 * the port; the outbox forgets them once it takes them (`done`). It is due again at once while any
 * change is left, and not until asked once none is. A batch the port refuses stays, and is handed
 * over again 5 to 10 s on, the wait doubling with each refusal in a row up to five minutes
 * (`retryAfter`). A store whose host gives no port has nothing to do.
 */
export const outboxJob: AlarmJob<OutboxStore | Host> = {
	name: "outbox",
	run: Effect.gen(function* () {
		const port = yield* Effect.serviceOption(AskEvents);

		if (Option.isNone(port)) {
			return null;
		}

		const outbox = yield* OutboxStore;
		const host = yield* Host;
		const now = yield* Clock.currentTimeMillis;
		const rows = yield* outbox.next(OUTBOX_BATCH, OUTBOX_BATCH_BYTES);

		const batch = firstBatch(rows, (row) => bytesOf(row.change), {
			count: OUTBOX_BATCH,
			bytes: OUTBOX_BATCH_BYTES,
		});

		const last = batch.at(-1);

		if (last === undefined) {
			return null;
		}

		const sent = yield* Effect.exit(port.value.publish(batch.map((row) => row.change)));

		if (Exit.isFailure(sent)) {
			const failed = (failures.get(host) ?? 0) + 1;
			failures.set(host, failed);
			yield* Effect.logWarning(
				"The ask-events port didn't take a batch, so it's tried again",
				sent.cause,
			).pipe(
				Effect.annotateLogs({
					event: EVENTS.askEventsRefused,
					"loopback.changes": batch.length,
					"loopback.attempt": failed,
				}),
			);

			return now + (yield* drawRetryAfter(failed));
		}

		failures.delete(host);
		yield* outbox.done(last.seq);

		return (yield* outbox.waiting) ? now : null;
	}),
	next: Effect.gen(function* () {
		if (Option.isNone(yield* Effect.serviceOption(AskEvents))) {
			return null;
		}

		return (yield* (yield* OutboxStore).waiting) ? yield* Clock.currentTimeMillis : null;
	}),
};
