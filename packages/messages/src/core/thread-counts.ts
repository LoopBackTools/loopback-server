import { Context } from "effect";
import type { Effect } from "effect";
import type { CountedThread } from "../rpc/types.ts";

/** What a host's count port answers a batch: it took it all, or none of it, saying why in fixed text. */
export type ThreadsPublished =
	| { readonly taken: true }
	| { readonly taken: false; readonly refused: string };

/**
 * The count port a host may give its boards (`withThreadCounts` in board/ports.ts): it takes the new
 * threads a board has opened, to count them, as a host that bills by the thread does
 * (docs/messages.md, "Counting and pausing"). A batch it refuses, or dies of, stays on the board and
 * is handed over again, so it may be handed a thread twice, with the same id. A board given none
 * writes nothing down to count, as self-hosted boards do.
 */
export class ThreadCounts extends Context.Service<
	ThreadCounts,
	{
		/** Takes `threads`, oldest first, all or none of them. */
		readonly publish: (threads: ReadonlyArray<CountedThread>) => Effect.Effect<ThreadsPublished>;
	}
>()("loopback/messages/ThreadCounts") {}
