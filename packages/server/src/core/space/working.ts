import { Effect } from "effect";
import { EVENTS } from "../../log/events.ts";
import { lastSent } from "../domain/ask.ts";
import type { Working } from "../domain/ask.ts";
import { findAsk } from "./asks.ts";
import { Rooms } from "./rooms.ts";
import { AskStore } from "./store.ts";

/** Nothing being edited: what a thread with no room, or none edited, answers. */
const NONE: ReadonlyArray<Working> = [];

/**
 * What people are editing now in a review's diagrams, in its thread's room, before a reply carries
 * it (spec 5.7), for `read_ask`, at the `version` its read read the review at: each Mermaid diagram
 * block of that version whose document the room holds at that version, at a revision past the
 * agent's own text (`rev` 1 or more), with a source that isn't empty and differs byte for byte, its
 * positions included, from what the person last sent of it on that version, on a question back
 * (`lastSent`), or, where they sent none, from the version's; in block order. A source edited and
 * edited back is not among them, nor one as they sent it, and nor is anything the room holds of
 * another version, or of a block that is no Mermaid diagram of this one. The thread is read only
 * when the room holds such a diagram at all. Each names the source it was compared with (`from`),
 * which `read_ask`'s text diffs it from, so this one read of the thread decides both what is told
 * and what its edits are counted from, even when a reply lands after `read_ask` read the review.
 *
 * None while its room isn't live (`Rooms.live`), read before the review itself, so a read of a
 * thread with no room reads only that, and never makes one. None for any ask but a review or an
 * update, nor once it is closed, nor once it is at another version than the read's: that round is
 * over. A room that
 * can't say what it holds is logged as a failed room call is, and answers none: the read it serves
 * answers without it.
 */
export const workingOf = Effect.fn("Space.workingOf")(function* (askId: string, version: number) {
	const rooms = yield* Rooms;

	if (!(yield* rooms.live(askId))) {
		return NONE;
	}

	const record = yield* findAsk(askId);

	if (
		(record.kind !== "review" && record.kind !== "update") ||
		record.status === "closed" ||
		record.version !== version
	) {
		return NONE;
	}

	const held = yield* Effect.tryPromise(() => rooms.of(askId).documents()).pipe(
		Effect.catchCause((cause) =>
			Effect.as(
				Effect.logWarning("A thread's room couldn't say what people are editing in it", cause),
				[],
			),
		),
		Effect.annotateLogs({ event: EVENTS.roomUnmoved, "loopback.ask.id": askId }),
	);

	const blocks = record.prompt.content ?? [];

	const diagrams = held.flatMap((doc) => {
		const block = blocks[doc.block - 1];

		return doc.version === version &&
			doc.rev >= 1 &&
			doc.source !== "" &&
			block?.type === "diagram" &&
			block.syntax === "mermaid"
			? [{ doc, shown: block.source }]
			: [];
	});

	if (diagrams.length === 0) {
		return NONE;
	}

	const thread = yield* (yield* AskStore).thread(record);
	const entries = thread.map((row) => row.entry);
	const sent = lastSent(entries, version);

	return diagrams
		.flatMap(({ doc, shown }): ReadonlyArray<Working> => {
			const from = sent.get(doc.block) ?? shown;

			return doc.source === from
				? []
				: [{ block: doc.block, rev: doc.rev, source: doc.source, from }];
		})
		.toSorted((a, b) => a.block - b.block);
});
