import { Effect } from "effect";
import { askClosed } from "../domain/ask.ts";
import type { AskRecord } from "../domain/ask.ts";
import { AskOpen, SnoozeInvalid } from "../domain/errors.ts";
import { marksFor } from "../domain/reader.ts";
import { findAsk, now, view } from "./asks.ts";
import { attentionDue } from "./attention.ts";
import { Host } from "./services.ts";
import { transaction } from "./storage.ts";
import { AskStore, MarkStore } from "./store.ts";

/**
 * A person's own snooze and archive of an ask. They belong to the person, not the ask: on a shared
 * ask, one person snoozing it or archiving it mustn't hide it from another. Each answers the ask as
 * the person now reads it, and once it changes their marks, their own inboxes hear it, and no one
 * else's. Each is safe to run again. The person must be the call's reader (`marksFor`), which is
 * held before anything is written. See docs/agent-tools.md, "The inbox API".
 */

/**
 * The ask as the person now reads it. Their inboxes hear it when `changed` says their marks on it
 * changed: anyone else's marks are as they were, so no one else's inbox has anything to hear.
 */
const marked = Effect.fnUntraced(function* (record: AskRecord, reader: string, changed: boolean) {
	// `view` holds the reader to the call's.
	const ask = yield* view(record, reader);

	if (changed) {
		yield* (yield* Host).tell(reader, { type: "ask.updated", ask });
	}

	return ask;
});

/**
 * Snoozes an open ask for the person until `until`, which must be in the future: their inbox hides it
 * until then, and the agent still waits. Snoozing it again moves the time.
 */
export const snooze = Effect.fn("Space.snooze")(function* (
	askId: string,
	reader: string,
	until: string,
) {
	yield* marksFor(reader);
	const store = yield* AskStore;
	const marks = yield* MarkStore;
	const at = yield* now;

	const { record, changed } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);

			if (found.status === "closed") {
				return yield* askClosed(
					found,
					(yield* store.thread(found)).map((row) => row.entry),
				);
			}

			const wakes = Date.parse(until);

			if (Number.isNaN(wakes) || wakes <= Date.parse(at)) {
				return yield* new SnoozeInvalid({ reason: "Snooze it until a time in the future." });
			}

			const snoozed = yield* marks.snooze(reader, found.id, new Date(wakes).toISOString());

			// Their Your turn loses it until it wakes.
			if (snoozed) {
				yield* attentionDue([reader]);
			}

			return { record: found, changed: snoozed };
		}),
	);

	return yield* marked(record, reader, changed);
});

/** Wakes an ask the person snoozed. One they haven't snoozed is answered as it is. */
export const wake = Effect.fn("Space.wake")(function* (askId: string, reader: string) {
	yield* marksFor(reader);
	const marks = yield* MarkStore;

	const { record, changed } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);
			const woke = yield* marks.wake(reader, found.id);

			// Their Your turn has it again, if it is their move.
			if (woke) {
				yield* attentionDue([reader]);
			}

			return { record: found, changed: woke };
		}),
	);

	return yield* marked(record, reader, changed);
});

/**
 * Archives a closed ask for the person: it is left out of their inbox's closed asks, the snapshot's
 * and every page after, and can still be read, and found by a search of their own asks. Archiving
 * it again keeps the first time. Only a closed ask can be archived.
 */
export const archive = Effect.fn("Space.archive")(function* (askId: string, reader: string) {
	yield* marksFor(reader);
	const marks = yield* MarkStore;
	const at = yield* now;

	const { record, changed } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);

			if (found.status !== "closed") {
				return yield* new AskOpen({ askId: found.id });
			}

			return { record: found, changed: yield* marks.archive(reader, found.id, at) };
		}),
	);

	return yield* marked(record, reader, changed);
});

/** Unarchives an ask the person archived. One they haven't archived is answered as it is. */
export const unarchive = Effect.fn("Space.unarchive")(function* (askId: string, reader: string) {
	yield* marksFor(reader);
	const marks = yield* MarkStore;
	const record = yield* findAsk(askId);

	return yield* marked(record, reader, yield* marks.unarchive(reader, record.id));
});
