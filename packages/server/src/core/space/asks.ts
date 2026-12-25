import { principalsOf } from "@loopbacktools/contract";
import type { Ask, Block } from "@loopbacktools/contract";
import { Clock, Effect, Option } from "effect";
import {
	AGENT_GONE_MS,
	blocksProblem,
	heardBy,
	marked,
	REATTACH_WINDOW_MS,
	standingOf,
	toAsk,
	unheard,
	uploadsIn,
	uploadsShown,
} from "../domain/ask.ts";
import type { AskRecord, Presence, Shows } from "../domain/ask.ts";
import { AskNotFound, ContentInvalid } from "../domain/errors.ts";
import { HOOK_TTL_MS } from "../domain/hooks.ts";
import { unpausedAfter, unpausedBefore } from "../domain/pause.ts";
import type { Span } from "../domain/pause.ts";
import { marksFor, permissionsOn, Reader } from "../domain/reader.ts";
import type { StoreOwner } from "../domain/reader.ts";
import { outboxDue, recordChanges } from "./events.ts";
import { PauseStore } from "./pauses.ts";
import { Host, Waiting } from "./services.ts";
import { transaction } from "./storage.ts";
import { AskStore, MarkStore, UploadStore } from "./store.ts";

/**
 * What every operation on a space's asks shares: the time, finding an ask, showing it as the wire
 * has it to the person reading it, telling every inbox it changed, and checking the uploads it shows
 * are held.
 */

export const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** The ask, as the call's reader is shown it, or why they aren't: `AskNotFound`, which says which. */
export const findAsk = Effect.fnUntraced(function* (askId: string) {
	const store = yield* AskStore;
	const found = yield* store.find(askId);

	if (Option.isSome(found)) {
		return found.value;
	}

	const heldBack = yield* store.heldBack(askId);

	return yield* new AskNotFound(
		Option.isSome(heldBack) ? { askId, heldBack: heldBack.value } : { askId },
	);
});

/** Whether an older edge's plain poll of the ask's task holds a lease on it past `at` (`Leases`). */
export const leased = (waiting: Waiting["Service"], askId: string, at: string) => {
	const lease = waiting.leases.until(askId);

	return lease !== undefined && lease > Date.parse(at);
};

/**
 * Whether an agent waits on the ask at `at` with no wait socket open on it: an older edge's plain
 * poll of its task holds a lease (`leased`); or, as a store started since a restart dropped its
 * sockets finds it, the ask is on the person's move, an agent was seen waiting on it (`leftAt`
 * clear: only a wait socket opening clears it, and an opening, a hand-back and the last wait ending
 * set it), and its wait was written down within the last ten minutes, as often as a wait is
 * (`NOTE_WAITING_EVERY_MS`). That holds until its agent's next check opens a socket, or closes one,
 * which says so again.
 */
export const followed = (
	waiting: Waiting["Service"],
	record: Pick<AskRecord, "id" | "status" | "lastWaitedAt" | "leftAt">,
	at: string,
) => leased(waiting, record.id, at) || coveredUntil(record, at) !== undefined;

/**
 * Until when a store reads an agent as still waiting on the ask with no wait socket open on it, as
 * one started since a restart does (`followed`): ten minutes past its wait was last written down, on
 * an ask on the person's move that an agent was seen waiting on. `undefined` when it doesn't.
 */
const coveredUntil = (
	record: Pick<AskRecord, "status" | "lastWaitedAt" | "leftAt">,
	at: string,
): number | undefined => {
	if (
		record.status !== "awaiting_human" ||
		record.lastWaitedAt === null ||
		record.leftAt !== null
	) {
		return undefined;
	}

	const until = Date.parse(record.lastWaitedAt) + NOTE_WAITING_EVERY_MS;

	return until > Date.parse(at) ? until : undefined;
};

/**
 * Whether an agent waits on the ask at `at`, and until when (`Presence`): on a wait socket open on
 * it, with no end, as its close tells every inbox; or with none, by an older edge's lease or as a
 * store started since a restart reads one (`followed`), until the later of their ends, which no
 * alarm tells of: an inbox stops showing it then.
 */
export const presenceOf = (
	waiting: Waiting["Service"],
	record: Pick<AskRecord, "id" | "status" | "lastWaitedAt" | "leftAt">,
	at: string,
): Presence => {
	if (waiting.waiters(record.id) > 0) {
		return { waiting: true };
	}

	const lease = leased(waiting, record.id, at) ? waiting.leases.until(record.id) : undefined;
	const covered = coveredUntil(record, at);
	const ends = [lease, covered].filter((end) => end !== undefined);

	return ends.length === 0
		? { waiting: false }
		: { waiting: true, until: new Date(Math.max(...ends)).toISOString() };
};

/**
 * Whether an agent is waiting on the ask, and until when (`presenceOf`): blocked on it over a wait
 * socket, polling it as a task over one, or as `followed` says. Each is read from what survives the
 * space hibernating: its open sockets, and its storage.
 */
const presence = Effect.fnUntraced(function* (record: AskRecord) {
	return presenceOf(yield* Waiting, record, yield* now);
});

/**
 * The ask as it now shows, as its owner reads it, with its thread empty: what an `opened` or a
 * `revised` change carries, as every turn travels as a change of its own (RV-24).
 */
export const shownNow = Effect.fnUntraced(function* (record: AskRecord) {
	const owner = yield* askOwner;

	return toAsk(
		record,
		[],
		yield* presence(record),
		owner,
		permissionsOn(record, owner, { id: owner, groups: [] }),
	);
});

/**
 * The person whose store holds the asks it shows, which every ask names as its owner. Only a
 * person's store holds asks: the workspace's holds none, and one shown there is a defect, thrown.
 */
const ownerOf = (host: Host["Service"]): string => {
	const owner = host.owner();

	if (owner === undefined) {
		throw new Error("The workspace's store holds no asks to show.");
	}

	return owner;
};

/** The person whose store holds the asks it shows (`ownerOf`), or a defect in the workspace's. */
export const askOwner = Effect.gen(function* () {
	return ownerOf(yield* Host);
});

/**
 * The ask as the person `reader` names reads it, with their own marks on it. They must be the call's
 * reader (`marksFor`).
 */
export const markedFor = Effect.fnUntraced(function* (ask: Ask, reader: string) {
	yield* marksFor(reader);
	const marks = yield* MarkStore;

	return marked(ask, (yield* marks.of(reader, [ask.id])).get(ask.id));
});

/**
 * The ask in its wire shape, with its thread, its owner and whether an agent is waiting on it, as the
 * call's reader reads it, stamped with what they may do with it: with their own marks when `reader`
 * names them, as it must name the call's reader (`marksFor`), or with no one's when it names none.
 */
export const view = Effect.fnUntraced(function* (record: AskRecord, reader?: string) {
	const person = yield* marksFor(reader);
	const store = yield* AskStore;
	const owner = yield* askOwner;

	const ask = toAsk(
		record,
		yield* store.thread(record),
		yield* presence(record),
		owner,
		permissionsOn(record, owner, yield* Reader),
	);

	return person === undefined ? ask : yield* markedFor(ask, person);
});

/**
 * Every inbox socket that may see the ask hears it, each as its own person reads it (`heardBy`):
 * with what they may do with it, whoever's call changed it, by whether a hook opened it and whether
 * no agent hears a question back on it, as its `record` says (`standingOf`); and with their own
 * marks on it, as a person's snooze or archive never shows to anyone else. Everyone it gives the
 * same permissions and no marks is given the one event, which is written once for them all.
 */
export const announce = Effect.fnUntraced(function* (
	type: "ask.opened" | "ask.updated",
	ask: Ask,
	record: Pick<AskRecord, "kind" | "hook" | "hookRequest">,
) {
	const host = yield* Host;
	const marks = yield* (yield* MarkStore).on(ask.id);
	yield* host.broadcast(
		principalsOf(ask),
		heardBy(type, ask, standingOf(record), (reader) => marks.get(reader)),
	);
});

/**
 * Every upload an ask shows, in its blocks or as a picture choice, must be one this space holds, of
 * the kind what shows it takes: an image in an image block or a choice, a video in a video block.
 */
export const checkUploads = Effect.fnUntraced(function* (shown: ReadonlyArray<Shows>) {
	const uploads = yield* UploadStore;

	for (const { uploadId, kind } of shown) {
		const upload = yield* uploads.find(uploadId);

		if (Option.isNone(upload) || upload.value.status !== "stored") {
			return yield* new ContentInvalid({
				reason: `No uploaded ${kind} "${uploadId}". Upload it with create_upload first.`,
			});
		}

		const held = upload.value.contentType.startsWith("video/") ? "video" : "image";

		if (held !== kind) {
			return yield* new ContentInvalid({
				reason: `"${uploadId}" is ${held === "video" ? "a video" : "an image"}: show it in ${held === "video" ? "a video" : "an image"} block.`,
			});
		}
	}
});

/**
 * What a set of blocks shows must be fit to show: every upload one this space holds, of the kind
 * its block takes, and every image's regions within it (`blocksProblem`).
 */
export const checkBlocks = Effect.fnUntraced(function* (blocks: ReadonlyArray<Block>) {
	const problem = blocksProblem(blocks);

	if (problem !== undefined) {
		return yield* new ContentInvalid({ reason: problem });
	}

	yield* checkUploads(uploadsIn(blocks));
});

/**
 * How often an agent's waiting is written down: the reattach window is an hour, so ten minutes is
 * often enough, and a rejoin or a poll in between writes nothing.
 */
export const NOTE_WAITING_EVERY_MS = 10 * 60_000;

/**
 * The clock a store's asks run out by, which stands still while the store is paused (`PauseStore`):
 * the stretches it was paused for, and, while it is paused, when it carries on at the latest.
 */
export interface AskClock {
	readonly spans: ReadonlyArray<Span>;
	/** Nothing runs out sooner than this, in ms since the epoch: 0 while the store isn't paused. */
	readonly held: number;
}

/** The store's clock as its asks run out by it now. */
export const askClock: Effect.Effect<AskClock, never, PauseStore> = Effect.gen(function* () {
	const pauses = yield* PauseStore;
	const pause = yield* pauses.current;

	return { spans: yield* pauses.spans, held: pause === null ? 0 : pause.until };
});

/**
 * The earliest an agent's last wait on an ask may have been written down (`last_waited_at`) for a
 * call at `at` to rejoin it: the reattach window before `at`, and as long again as what is written
 * may lag the last wait, which a wait within `NOTE_WAITING_EVERY_MS` of the one written writes
 * nothing of. So a retry within the window of its ask's last wait always rejoins it, and one up to
 * that much past the window may too. Time the store was paused counts as none of it.
 */
export const rejoinableSince = (at: string, { spans }: Pick<AskClock, "spans">): string =>
	new Date(
		unpausedBefore(Date.parse(at), REATTACH_WINDOW_MS + NOTE_WAITING_EVERY_MS, spans),
	).toISOString();

/**
 * The last moment a retry may rejoin an ask whose last wait was written down at `lastWaitedAt`, in
 * ms since the epoch: the other side of `rejoinableSince`, which takes a wait written at the
 * window's very start.
 */
export const rejoinableUntil = (lastWaitedAt: string, { spans }: Pick<AskClock, "spans">): number =>
	unpausedAfter(Date.parse(lastWaitedAt), REATTACH_WINDOW_MS + NOTE_WAITING_EVERY_MS, spans);

/**
 * How often an agent's waiting on a hook's ask is written down: it is closed an hour after it was
 * last waited on, as written, so within a minute of that hour.
 */
const NOTE_HOOK_WAITING_EVERY_MS = 60_000;

/**
 * When an open hook's ask comes due, in ms since the epoch: an hour after an agent last waited on it,
 * as written, the time the store was paused left out.
 */
export const hookDue = (
	{ lastWaitedAt }: { readonly lastWaitedAt: string | null },
	{ spans, held }: AskClock,
): number =>
	Math.max(
		held,
		lastWaitedAt === null
			? HOOK_TTL_MS
			: unpausedAfter(Date.parse(lastWaitedAt), HOOK_TTL_MS, spans),
	);

/**
 * When the hooks job must next run: when the soonest open hook's ask comes due, an hour after an
 * agent last waited on it, in ms since the epoch; or null, when none is open. One an agent waits on
 * now counts too: the job finds it waited on and puts it off, so the alarm stays set while any
 * hook's ask is open, even past a restart that lost its wait without closing it.
 */
export const nextHookDue = Effect.fnUntraced(function* () {
	const store = yield* AskStore;
	const clock = yield* askClock;
	let soonest: number | null = null;

	for (const row of yield* store.openHooks) {
		const due = hookDue(row, clock);

		if (soonest === null || due < soonest) {
			soonest = due;
		}
	}

	return soonest;
});

/** Sets the hooks job's time to when the next hook's ask comes due, or to none. */
export const dueHooks = Effect.gen(function* () {
	yield* (yield* Host).due("hooks", yield* nextHookDue());
});

/**
 * Whether the ask is one the gone job closes once its agent has gone (`goneJob`): on its agent's
 * move, which a person's question back, request for changes or can't leaves it on, and opened by no
 * hook, whose ask the hooks job closes.
 */
export const awaitsItsAgent = (record: Pick<AskRecord, "hook" | "status">): boolean =>
	record.hook === null && record.status === "awaiting_agent";

/**
 * When an ask on its agent's move comes due, in ms since the epoch: an hour after its agent was
 * last there, as written, or after the person's reply that left it so (when it last changed), if
 * that came later, as it does when no agent was there then; and never while a call made again with
 * its arguments could still rejoin it, as a blocking call whose wait ran out is told to, so that
 * call finds it open and is handed the person's reply (`rejoinableUntil`, `findRetry`). It comes
 * due the moment after: with a wait written as the agent leaves, an hour and ten minutes after it
 * left. The time the store was paused counts as none of it, and none comes due while it is.
 */
export const goneDue = (
	record: Pick<AskRecord, "lastWaitedAt" | "updatedAt">,
	clock: AskClock,
): number =>
	Math.max(
		clock.held,
		record.lastWaitedAt === null
			? 0
			: unpausedAfter(Date.parse(record.lastWaitedAt), AGENT_GONE_MS, clock.spans),
		unpausedAfter(Date.parse(record.updatedAt), AGENT_GONE_MS, clock.spans),
		record.lastWaitedAt === null ? 0 : rejoinableUntil(record.lastWaitedAt, clock) + 1,
	);

/**
 * When the gone job must next run: when the soonest ask on its agent's move comes due (`goneDue`),
 * or null, when none is. One an agent waits on now counts too: the job finds it waited on and puts it
 * off, as the hooks job does.
 */
export const nextGoneDue = Effect.fnUntraced(function* () {
	const clock = yield* askClock;
	let soonest: number | null = null;

	for (const row of yield* (yield* AskStore).awaitingAgent) {
		const due = goneDue(row, clock);

		if (soonest === null || due < soonest) {
			soonest = due;
		}
	}

	return soonest;
});

/** Sets the gone job's time to when the next ask on its agent's move comes due, or to none. */
export const dueGone = Effect.gen(function* () {
	yield* (yield* Host).due("gone", yield* nextGoneDue());
});

/**
 * Writes down that an agent is waiting on the ask, unless that was done within the last ten
 * minutes, or the last minute for a hook's ask. A hook's ask is closed an hour after this last
 * happened, so the hooks job is set to run when the next one comes due. On an ask on its agent's
 * move (`awaitsItsAgent`) it is written every time, as an agent's wait there starts and as it ends:
 * that ask closes at least an hour after its agent was last there, never sooner, and a wait on it
 * is brief, taking the person's reply at once, so writing each costs little. The gone job is set to
 * run when the next one comes due. Nothing is written of an update no agent follows (`unheard`): no
 * call waits on it, as its hook's call answers at once, so the same block sent again rejoins it
 * only within the hour and ten minutes after it opened, and no close is put off by it.
 */
export const noteWaiting = Effect.fnUntraced(function* (record: AskRecord, at: string) {
	if (unheard(record)) {
		return;
	}

	const every =
		record.hook !== null
			? NOTE_HOOK_WAITING_EVERY_MS
			: awaitsItsAgent(record)
				? 0
				: NOTE_WAITING_EVERY_MS;

	const since =
		record.lastWaitedAt === null ? Infinity : Date.parse(at) - Date.parse(record.lastWaitedAt);

	if (since >= every) {
		yield* (yield* AskStore).touchWaited(record.id, at);
	}

	if (record.hook !== null) {
		yield* dueHooks;
	} else if (awaitsItsAgent(record)) {
		yield* dueGone;
	}
});

/**
 * Writes down that a task's following of the ask ended at `at`, its agent leaving, on an ask on its
 * agent's move with nothing later written of it (`touchLeft`), and sets the gone job's time anew. Any
 * other ask is left as it is.
 */
export const noteLeaving = Effect.fnUntraced(function* (askId: string, at: string) {
	if (yield* (yield* AskStore).touchLeft(askId, at)) {
		yield* dueGone;
	}
});

/**
 * A call rejoining an ask it, or a retry or a twin of it, opened: noted as waiting on it, and the
 * ask as it stands.
 */
export const rejoin = Effect.fnUntraced(function* (record: AskRecord, at: string) {
	yield* noteWaiting(record, at);

	return yield* view(record);
});

/**
 * Keeps a new ask, which `draft` builds around the id the store draws, with the uploads it shows,
 * which a read of their files is tied to, and its `opened` change for the host's ask-events port
 * (`recordChanges`) with the alarm that hands it over (`outboxDue`), together; then tells every
 * inbox. A hook's ask is closed an hour after it opened with nothing waiting on it: the alarm is
 * set for then in the same transaction (`Host.arm`), so a store reset as the ask commits, one with
 * no outbox to wake it among them, still closes it; and once committed the hooks job is set to run
 * when the next one comes due, which finds the alarm set for it and sets nothing more.
 *
 * A call looks for the ask a retry of it would rejoin before it decides to open one, and opens one
 * in a write of its own, so an identical call made at the same moment, its twin, may have opened
 * one in between: each read before either wrote. `twin` is that lookup, by the same key a retry
 * rejoins by, made again in the same write as the new ask: when it finds one, the call rejoins it,
 * as a retry would, and keeps nothing, so twins open one ask between them and take the same reply.
 */
export const keepNew = Effect.fnUntraced(function* (
	draft: (id: string) => AskRecord,
	twin: Effect.Effect<Option.Option<AskRecord>, never, AskStore | PauseStore | Reader | StoreOwner>,
) {
	const store = yield* AskStore;
	const uploads = yield* UploadStore;
	const host = yield* Host;

	const { record, opened } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* twin;

			if (Option.isSome(found)) {
				return { record: found.value, opened: false };
			}

			const kept = yield* store.insert(draft);
			yield* uploads.show(uploadsShown(kept), kept.id);

			yield* recordChanges([
				{
					type: "opened",
					at: kept.createdAt,
					askId: kept.id,
					actor: kept.raisedBy,
					ask: yield* shownNow(kept),
				},
			]);
			yield* outboxDue;

			// When the hooks job finds it due: an hour after it was last waited on, which is its opening.
			// After the outbox's, which is sooner, so with the port this finds the alarm set already.
			if (kept.hook !== null) {
				yield* host.arm("hooks", Date.parse(kept.createdAt) + HOOK_TTL_MS);
			}

			return { record: kept, opened: true };
		}),
	);

	if (!opened) {
		return yield* rejoin(record, yield* now);
	}

	if (record.hook !== null) {
		yield* dueHooks;
	}

	const ask = yield* view(record);
	yield* announce("ask.opened", ask, record);

	return ask;
});
