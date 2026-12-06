import { Context } from "effect";
import type { Effect } from "effect";

/**
 * The workspace's directory, as a board tells it of itself (src/core/directory.ts). A call it can't
 * make is a defect: the board writes nothing it would have told it of.
 */
export class Listing extends Context.Service<
	Listing,
	{
		/**
		 * The board may hold something of the person `person`'s from now on: whether the directory let
		 * it, as it refuses a person whose removal from the workspace is under way.
		 */
		readonly reached: (person: string) => Effect.Effect<boolean>;
		/** The board opened at `at`, in ms since the epoch, with its first post. */
		readonly opened: (at: number) => Effect.Effect<void>;
	}
>()("loopback/messages/Listing") {}
