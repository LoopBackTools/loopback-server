import type { WorkingDiagram } from "@loopbacktools/contract";
import { Effect } from "effect";
import { EVENTS } from "../../log/events.ts";
import { findAsk } from "./asks.ts";
import { Rooms } from "./rooms.ts";

/** Nothing being edited: what a thread with no room, or none edited, answers. */
const NONE: ReadonlyArray<WorkingDiagram> = [];

/**
 * What people are editing now in a review's diagrams, in its thread's room, before a reply carries
 * it (spec 5.7), for `read_ask`: each Mermaid diagram block of the version the review is at whose
 * document the room holds at a revision past the agent's own text (`rev` 1 or more), with a source
 * that isn't empty and differs from the version's byte for byte, its positions included, in block
 * order. A source edited and edited back is not among them, and nor is anything the room holds of
 * another version, or of a block that is no Mermaid diagram of this one.
 *
 * None for any ask but a review, nor once it is closed, and none while its room isn't live
 * (`Rooms.live`), read before the room is reached, so a read never makes one. A room that can't say
 * what it holds is logged as a failed room call is, and answers none: the read it serves answers
 * without it.
 */
export const workingOf = Effect.fn("Space.workingOf")(function* (askId: string) {
	const record = yield* findAsk(askId);

	if (record.kind !== "review" || record.status === "closed") {
		return NONE;
	}

	const rooms = yield* Rooms;

	if (!(yield* rooms.live(askId))) {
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

	const blocks = record.prompt.content;

	return held
		.flatMap((doc): ReadonlyArray<WorkingDiagram> => {
			const block = blocks[doc.block - 1];

			return doc.version === record.version &&
				doc.rev >= 1 &&
				doc.source !== "" &&
				block?.type === "diagram" &&
				block.syntax === "mermaid" &&
				doc.source !== block.source
				? [{ block: doc.block, rev: doc.rev, source: doc.source }]
				: [];
		})
		.toSorted((a, b) => a.block - b.block);
});
