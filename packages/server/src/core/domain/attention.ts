import { Context, Schema } from "effect";
import type { Effect } from "effect";

/**
 * The core's second outward port: these people's Your turn may have changed in this workspace. It
 * carries no state, so a hint handed over twice, late or out of order is harmless: whatever takes it
 * reads the truth when it wants it (`attention`, a host call). A host gives it to either kind of
 * store (`withPorts`); one that gives none has nothing written down. See docs/architecture.md, "The
 * attention port".
 */

/** The port can't take a batch now: it is kept, and handed over again later. */
export class AttentionUnavailable extends Schema.TaggedError<AttentionUnavailable>()(
	"AttentionUnavailable",
	{ reason: Schema.String },
) {}

/**
 * The port: it takes the people whose Your turn may have changed, each at least once, in no order.
 * It answers the people of a batch it couldn't take now (`untaken`), whom the store keeps and hands
 * over again, each after a back-off of their own, from 5 to 10 s up to five minutes, so one it can't
 * take never holds anyone else back, nor their next hint; `AttentionUnavailable` refuses the batch
 * whole, for now, and the store hands nothing over until a back-off as long has passed, as it does
 * for a batch the port hasn't answered for in 30 seconds. Each is for someone, or a batch, the port
 * expects to take later: a person it never will is its own to drop, as the store keeps handing over
 * whoever it answers until it takes them or is erased.
 */
export class Attention extends Context.Service<
	Attention,
	{
		/**
		 * Takes a batch of at most ATTENTION_BATCH people's ids, and answers those of them it couldn't
		 * take now, `untaken`: none where it took them all.
		 */
		readonly publish: (
			people: ReadonlyArray<string>,
		) => Effect.Effect<{ readonly untaken: ReadonlyArray<string> }, AttentionUnavailable>;
	}
>()("loopback/Attention") {}
