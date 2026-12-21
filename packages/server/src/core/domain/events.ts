import type { AskChange, UnknownChange } from "@loopbacktools/contract/schema";
import { Context, Schema } from "effect";
import type { Effect } from "effect";

/**
 * The core's first outward port: every change to an ask, handed to whatever its host does with them,
 * which the core knows nothing of (counting, a permanent record). A host gives it to the stores
 * (`withPorts`), and the people's stores write their changes to it; one that gives none has no
 * change written down at all. See docs/architecture.md, "The ask-events port".
 */

/** The port can't take a batch now: it is kept, and handed over again later. */
export class AskEventsUnavailable extends Schema.TaggedError<AskEventsUnavailable>()(
	"AskEventsUnavailable",
	{ reason: Schema.String },
) {}

/**
 * The port (RV-24): it takes every change the core writes, in `seq` order, at least once. One it
 * can't deliver is the adapter's to dead-letter; `AskEventsUnavailable` is only for now. A batch it
 * hasn't answered for in 30 seconds is handed over again later, with the same ids.
 */
export class AskEvents extends Context.Service<
	AskEvents,
	{
		/** Takes a batch of at most OUTBOX_BATCH changes and OUTBOX_BATCH_BYTES, all or none. */
		readonly publish: (
			changes: ReadonlyArray<AskChange>,
		) => Effect.Effect<void, AskEventsUnavailable>;
	}
>()("loopback/AskEvents") {}

/** `Omit` over each member of a union, keeping it a union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * A change as an operation knows it: the store stamps its id, workspace and person, and its outbox
 * numbers it (`seq`).
 */
export type ChangeDraft = DistributiveOmit<
	Exclude<AskChange, UnknownChange>,
	"id" | "seq" | "workspace" | "person"
>;
