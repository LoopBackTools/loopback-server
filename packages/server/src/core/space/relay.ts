import { type Ask, type Audience, UNSHARED } from "@loopbacktools/contract";
import { Cause, Clock, Effect, Exit } from "effect";
import type { AskRecord } from "../domain/ask.ts";
import { firstBatch } from "../domain/batches.ts";
import { type Reader, StoreOwner } from "../domain/reader.ts";
import type { AlarmJob } from "./alarm.ts";
import { findAsk, view } from "./asks.ts";
import { RelayStore } from "./outbox-store.ts";
import { Host, type RelayedAsk, Workspace } from "./services.ts";
import type { AskStore, MarkStore } from "./store.ts";

/**
 * A person's store's relay of its shared asks to its workspace's store, which keeps the pointers
 * the people they are shared with find them by. A change to an ask the store's person shares, or
 * whose audience no longer reaches someone, queues the ask in the change's own transaction
 * (`relayChange`); once it commits, the relay job is due (`relayDue`), and sends each queued ask as
 * it then stands, a batch at a time, until none is left. It runs wherever the core does,
 * self-hosted too: it is not the ask-events port.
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

/** How long a batch the workspace's store didn't take waits before it is sent again, at first. */
const RETRY_FIRST_MS = 10_000;

/** How long it waits at most, as the wait doubles with each failure in a row. */
const RETRY_MOST_MS = 5 * 60_000;

/**
 * How many batches in a row each store's relay has failed to send, by the store's host: kept in its
 * object's memory, so a restarted store starts its back-off afresh.
 */
const failures = new WeakMap<Host["Service"], number>();

/** The bytes of a value as JSON, as it crosses to the workspace's store. */
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Whether an audience reaches anyone beyond the ask's owner. */
const reachesBeyond = (audience: Audience | null) =>
	audience !== null && (audience.workspace || audience.groups.length > 0);

/**
 * In a person's store, inside a change's transaction: queues the ask for the relay when its
 * audience reaches beyond its owner, or when the change `dropped` principals it no longer reaches,
 * so the pointers move with the change or not at all, and answers whether it queued it. The
 * workspace's store, whose asks are no one's, queues nothing. A change to an ask shared with no one
 * reads and writes nothing of the relay.
 */
export const relayChange = (
	record: AskRecord,
	dropped: readonly string[] = [],
): Effect.Effect<boolean, never, RelayStore | Host> =>
	Effect.gen(function* () {
		if ((yield* Host).owner() === undefined) return false;
		if (!reachesBeyond(record.audience) && dropped.length === 0) return false;
		yield* (yield* RelayStore).enqueue(record.id, dropped);
		return true;
	});

/**
 * Once a change that queued an ask (`relayChange`) has committed: the relay job is due now. A
 * change that queued nothing calls none of this, and leaves the job's time, a back-off among them,
 * as it was.
 */
export const relayDue: Effect.Effect<void, never, Host> = Effect.gen(function* () {
	yield* (yield* Host).due("relay", yield* Clock.currentTimeMillis);
});

/** The ask as the relay sends it: whole, or by its head alone past `RELAY_ASK_BYTES`. */
export const relayed = (ask: Ask, dropped: readonly string[]): RelayedAsk => ({
	head: {
		id: ask.id,
		owner: ask.owner ?? "",
		audience: ask.audience ?? UNSHARED,
		createdAt: ask.createdAt,
		closedAt: ask.closedAt ?? null,
	},
	ask: bytesOf(ask) > RELAY_ASK_BYTES ? null : ask,
	dropped,
});

/**
 * The relay job: reads the queued asks in order of their ids, each as it stands now, as no one in
 * particular reads it, and sends the head of them that fits a batch (`firstBatch`) to the
 * workspace's store. It forgets each ask it sent only at the version it sent, so a change made
 * meanwhile is sent again. It is due again at once while any ask is left, and not until asked once
 * none is. A batch the workspace's store didn't take stays queued, and is sent again 10 s on, the
 * wait doubling with each failure in a row up to five minutes. It runs as the store's own person,
 * who sees every ask.
 */
export const relayJob: AlarmJob<
	RelayStore | AskStore | MarkStore | Workspace | Host | Reader | StoreOwner
> = {
	name: "relay",
	run: Effect.gen(function* () {
		const relay = yield* RelayStore;
		const host = yield* Host;
		const { person } = yield* StoreOwner;
		const now = yield* Clock.currentTimeMillis;
		if (person === null) return null;
		const rows = yield* relay.next(RELAY_BATCH);
		// Nothing queued, and nothing awaited that a change could land in: not until asked.
		if (rows.length === 0) return null;
		// Read until what is read passes a batch's bytes: the batch can't take more than that.
		const read: { readonly row: (typeof rows)[number]; readonly sent: RelayedAsk; size: number }[] =
			[];
		let bytes = 0;
		for (const row of rows) {
			if (bytes > RELAY_BATCH_BYTES) break;
			// An ask this code can't read, whether its row or its thread, is nothing to send: it is
			// dropped from the queue, never left to stop the asks behind it.
			const standing = yield* Effect.exit(
				Effect.flatMap(findAsk(row.askId), (found) => view(found)),
			);
			if (Exit.isFailure(standing)) {
				yield* Effect.logError(
					`Ask ${row.askId} can't be read, so it isn't relayed: ${Cause.pretty(standing.cause)}`,
				);
				yield* relay.done(row.askId, row.version);
				continue;
			}
			const sent = relayed(standing.value, row.dropped);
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
				const failed = (failures.get(host) ?? 0) + 1;
				failures.set(host, failed);
				yield* Effect.logWarning(
					`The relay's batch of ${batch.length} wasn't taken, attempt ${failed}: ${Cause.pretty(sent.cause)}`,
				);
				return now + Math.min(RETRY_FIRST_MS * 2 ** (failed - 1), RETRY_MOST_MS);
			}
			failures.delete(host);
			for (const { row } of batch) yield* relay.done(row.askId, row.version);
		}
		return (yield* relay.waiting) ? now : null;
	}),
	next: Effect.gen(function* () {
		return (yield* (yield* RelayStore).waiting) ? yield* Clock.currentTimeMillis : null;
	}),
};
