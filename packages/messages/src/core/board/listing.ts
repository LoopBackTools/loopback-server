import { Context } from "effect";
import type { Effect } from "effect";
import type { KeptWord } from "../pause-words.ts";
import type { LetIn } from "./people.ts";

/**
 * The workspace's directory, as a board tells it of itself (src/core/directory.ts). A call it can't
 * make is a defect: the board writes nothing it would have told it of.
 */
export class Listing extends Context.Service<
	Listing,
	{
		/**
		 * The board may hold something of the person `person`'s from now on: whether the directory let
		 * it, as it refuses a person whose removal from the workspace is under way; the host's last word on
		 * the person, for the board to keep; and what it notes of them as they are let in (`LetIn`).
		 */
		readonly reachedWith: (
			person: string,
		) => Effect.Effect<LetIn & { readonly reached: boolean; readonly word: KeptWord | null }>;
		/** The board opened at `at`, in ms since the epoch, with its first post. */
		readonly opened: (at: number) => Effect.Effect<void>;
	}
>()("loopback/messages/Listing") {}
