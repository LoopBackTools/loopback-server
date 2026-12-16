import { Context, Schema } from "effect";
import type { Effect } from "effect";
import type { CountedThread } from "../rpc/types.ts";

/** The port can't take a batch now: it is kept, and handed over again later. */
export class ThreadCountsRefused extends Schema.TaggedError<ThreadCountsRefused>()(
	"ThreadCountsRefused",
	{ reason: Schema.String },
) {}

/**
 * The count port a host may give its boards (`withThreadCounts` in board/ports.ts): it takes the new
 * threads a board has opened, to count them, as a host that bills by the thread does
 * (docs/messages.md, "Counting and pausing"), as the server's ask-events port takes its changes
 * (`AskEvents` in packages/server/src/core/domain/events.ts). A batch it refuses, or dies of, stays on the board and
 * is handed over again, so it may be handed a thread twice, with the same id. A board given none
 * writes nothing down to count, as self-hosted boards do.
 */
export class ThreadCounts extends Context.Service<
	ThreadCounts,
	{
		/** Takes `threads`, oldest first, all or none of them. */
		readonly publish: (
			threads: ReadonlyArray<CountedThread>,
		) => Effect.Effect<void, ThreadCountsRefused>;
	}
>()("loopback/messages/ThreadCounts") {}
