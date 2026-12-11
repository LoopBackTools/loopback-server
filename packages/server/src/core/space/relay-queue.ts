import { peopleOf } from "@loopbacktools/contract";
import type { Audience } from "@loopbacktools/contract";
import { Clock, Effect } from "effect";
import type { AskRecord } from "../domain/ask.ts";
import { RelayStore } from "./outbox-store.ts";
import { Host } from "./services.ts";

/**
 * How a change in a person's store queues its ask for the relay to the workspace's store, in the
 * change's own transaction: the half of the relay every change to a shared ask writes. The job
 * that sends what is queued is the other half (`relayJob`, relay.ts), apart so it may set an
 * audience as a change does without the two importing each other.
 */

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
	turns = true,
): Effect.Effect<boolean, never, RelayStore | Host> =>
	Effect.gen(function* () {
		if ((yield* Host).owner() === undefined) {
			return false;
		}

		if (!reachesBeyond(record.audience) && dropped.length === 0) {
			return false;
		}

		yield* (yield* RelayStore).enqueue(record.id, dropped, turns);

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
