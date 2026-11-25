import { allows, neededFor, PAGE_SIZE, readerPrincipals, UNSHARED } from "@loopbacktools/contract";
import type {
	ActionInput,
	Actor,
	Ask,
	AskPage,
	HumanEntry,
	List,
	Position,
	QuestionInput,
	Reply,
	ReviewInput,
	ServerEvent,
	UpdateInput,
	UploadReceipt,
	UploadType,
} from "@loopbacktools/contract";
import { Clock, Effect, Option } from "effect";
import { EVENTS } from "../../log/events.ts";
import {
	actionPrompt,
	choiceImages,
	checkHeard,
	checkReply,
	checkReplySize,
	checkSize,
	fingerprint,
	marked,
	questionPrompt,
	REATTACH_WINDOW_MS,
	reviewPrompt,
	sha256,
	statusAfter,
	toAsk,
	untaken,
	updatePrompt,
} from "../domain/ask.ts";
import type { AskRecord, Marks } from "../domain/ask.ts";
import {
	AskDenied,
	AskNotFound,
	NotOpened,
	SpaceErasing,
	TicketInvalid,
	UploadExpired,
	UploadNotFound,
	UploadRejected,
} from "../domain/errors.ts";
import { FOLLOW_SLACK_MS, POLL_INTERVALS, pollEvery } from "../domain/polling.ts";
import type { OpenMode, PollIntervals } from "../../rpc.ts";
import { boundedSnapshot } from "../domain/pages.ts";
import type { Pause, PauseWord } from "../domain/pause.ts";
import type { Paged } from "../domain/pages.ts";
import { marksFor, permissionsFor, Reader, StoreOwner } from "../domain/reader.ts";
import type { AlarmJob } from "./alarm.ts";
import {
	announce,
	askClock,
	askOwner,
	awaitsItsAgent,
	checkBlocks,
	checkUploads,
	dueGone,
	dueHooks,
	findAsk,
	followed,
	goneDue,
	keepNew,
	markedFor,
	noteLeaving,
	noteWaiting,
	now,
	rejoin,
	rejoinableSince,
	view,
} from "./asks.ts";
import { outboxDue, recordChanges } from "./events.ts";
import { PeopleStore } from "./groups-store.ts";
import type { RelayStore } from "./outbox-store.ts";
import { movable, PauseStore, PauseWords } from "./pauses.ts";
import { relayChange, relayDue } from "./relay.ts";
import { Host, Waiting } from "./services.ts";
import { SharedStore } from "./shared-store.ts";
import { transaction } from "./storage.ts";
import type { Transactions } from "./storage.ts";
import { AskStore, MarkStore, TicketStore, UploadStore } from "./store.ts";
import type { SearchRequest } from "./store.ts";

/** How long an upload ticket stays usable. */
export const UPLOAD_TTL_MS = 15 * 60 * 1000;

/** How long an event ticket stays usable: long enough to open a socket, too short to be worth stealing. */
export const TICKET_TTL_MS = 60 * 1000;

/** The largest image an upload ticket accepts: 10 MB. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** The largest video an upload ticket accepts: 50 MB. */
export const VIDEO_MAX_BYTES = 50 * 1024 * 1024;

/** The most an upload of this type may be: 10 MB for an image, 50 MB for a video. */
export const uploadMaxBytes = (type: string): number =>
	type.trim().toLowerCase().startsWith("video/") ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES;

/**
 * A question, a review, an action or an update an agent is opening, with the MCP client that sent it
 * when known.
 */
export type OpenRequest = (
	| { readonly kind: "question"; readonly input: QuestionInput }
	| { readonly kind: "review"; readonly input: ReviewInput }
	| { readonly kind: "action"; readonly input: ActionInput }
	| { readonly kind: "update"; readonly input: UpdateInput }
) & {
	readonly client?: string;
	/** Whose agent is asking. A retried call is only recognised as the same person's. */
	readonly actor: Actor;
	/** Whether the call may open a new ask, or only continue what is started: `"open"` when absent. */
	readonly mode?: OpenMode;
	/**
	 * Whether the call follows the reply as a task, as one given no wait does. Only such a call takes
	 * an update's reading, so only it rejoins an update read since whose reading no call has taken.
	 */
	readonly asTask?: boolean;
};

/**
 * An upload ticket as a person's store issues it. The worker turns `token` into a URL. `storeRef`
 * is the store's ref, which the URL names it by.
 */
export interface IssuedUpload {
	readonly uploadId: string;
	readonly storeRef: string;
	readonly token: string;
	readonly contentType: UploadType;
	readonly expiresAt: string;
	readonly maxBytes: number;
}

/**
 * What ends an agent's wait on one of its turns, with the thread entry it is, so the agent can take
 * it: the person's reply, or, when the agent closed the ask before any came, `null`.
 */
export interface Delivery {
	readonly askId: string;
	readonly reply: Reply | null;
	readonly seq: number;
}

/** An upload ticket that has been claimed for one upload. */
export interface ClaimedUpload {
	readonly uploadId: string;
	readonly contentType: UploadType;
	readonly maxBytes: number;
}

/** A fresh 256-bit secret, URL- and subprotocol-safe. */
const secret = () =>
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/**
 * How far ahead of a follow's lease its end is written to storage: a poll that falls inside it
 * writes nothing. A restarted store, which has no lease, goes by the stored end, so it shows an
 * agent following for up to this long after the agent has gone.
 */
export const FOLLOW_STORED_AHEAD_MS = 60_000;

/**
 * The asks in their wire shape, leaving out any whose thread can't be read, as the call's reader
 * reads them, each stamped with what they may do with it: with their own marks when `reader` names
 * them, as it must name the call's reader (`marksFor`), or with no one's when it names none.
 */
const views = Effect.fnUntraced(function* (records: ReadonlyArray<AskRecord>, reader?: string) {
	const person = yield* marksFor(reader);
	const me = yield* Reader;
	const store = yield* AskStore;
	const waiting = yield* Waiting;
	const owner = yield* askOwner;
	const at = yield* now;
	const threads = yield* store.threads(records);
	const ids = records.map((record) => record.id);

	const marks =
		person === undefined ? new Map<string, Marks>() : yield* (yield* MarkStore).of(person, ids);

	return records.flatMap((record) => {
		const thread = threads.get(record.id);
		const waited = waiting.waiters(record.id) > 0 || followed(waiting, record, at);

		return thread === undefined
			? []
			: [marked(toAsk(record, thread, waited, owner, me), marks.get(record.id))];
	});
});

/**
 * Every inbox hears the ask as it now stands, since an agent started or stopped following it, and
 * so do the people it is shared with, by the relay. Whether an agent waits on it is a hint, written
 * in no transaction, so its relay is queued after the change it tells of: after a crash between the
 * two it is stale until the ask's next change (RV-8). The relay's row and its alarm are written in
 * one transaction of their own, so neither is left without the other.
 */
const announceFollowing = (askId: string) =>
	Effect.gen(function* () {
		const record = yield* findAsk(askId);
		yield* transaction(
			Effect.gen(function* () {
				if (yield* relayChange(record)) {
					yield* relayDue;
				}
			}),
		);
		yield* announce("ask.updated", yield* view(record), record);
	}).pipe(
		Effect.ignoreCause({
			log: "Warn",
			message: "That an agent started or stopped following an ask couldn't be told to its inboxes",
		}),
		Effect.annotateLogs({ event: EVENTS.followingUnannounced, "loopback.ask.id": askId }),
	);

/**
 * A poll on the ask's background task: it shows as followed until its next poll is due, with room
 * for that poll to be late. That lease is kept in memory. Its end is written to storage only when
 * the stored one would fall short of the lease, and then `FOLLOW_STORED_AHEAD_MS` past it, so
 * polling writes about once a minute however often it comes. The store is set to wake at the stored
 * end. Inboxes hear it when that starts the ask being followed.
 */
const follow = Effect.fnUntraced(function* (record: AskRecord, followForMs: number) {
	const store = yield* AskStore;
	const waiting = yield* Waiting;
	const at = yield* now;
	const already = followed(waiting, record, at);
	const lease = Date.parse(at) + followForMs;
	waiting.leases.take(record.id, lease);
	const stored = record.followedUntil === null ? 0 : Date.parse(record.followedUntil);

	if (stored < lease) {
		yield* store.followUntil(record.id, new Date(lease + FOLLOW_STORED_AHEAD_MS).toISOString());
		yield* dueFollows;
	}

	if (!already && waiting.waiters(record.id) === 0) {
		yield* announceFollowing(record.id);
	}
});

/** When the follows job must next run: the store's next stored end, in ms since the epoch, or none. */
const nextFollowDue = Effect.map(
	Effect.flatMap(AskStore, (store) => store.nextFollowEnd),
	(next) => (Option.isSome(next) ? Date.parse(next.value) : null),
);

/** Sets the follows job's time to the store's next stored end, or none. */
const dueFollows = Effect.gen(function* () {
	yield* (yield* Host).due("follows", yield* nextFollowDue);
});

/**
 * An agent's following of the ask is over, whether it cancelled the task or took its reply: the
 * lease goes, and so does the stored end, and the store is set to wake for what is left. Inboxes
 * hear it when the ask was followed. On an ask on its agent's move, as one the agent's task just
 * took a question back on, the agent was there until now, and that is written down (`noteLeaving`).
 */
const stopFollowing = Effect.fnUntraced(function* (record: AskRecord, at: string) {
	const store = yield* AskStore;
	const waiting = yield* Waiting;
	const was = followed(waiting, record, at);
	waiting.leases.end(record.id);

	if (record.followedUntil !== null) {
		yield* store.followUntil(record.id, null);
		yield* dueFollows;
	}

	if (awaitsItsAgent(record)) {
		yield* noteLeaving(record.id, at);
	}

	if (was && waiting.waiters(record.id) === 0) {
		yield* announceFollowing(record.id);
	}
});

/**
 * The follows job: ends every following that ran out, tells inboxes about each, and answers when
 * the next one runs out. It never ends a following the store holds a live lease for, since `follow`
 * writes a stored end past every lease it takes, so by the time a stored end has come, the lease
 * behind it has run out. On an ask on its agent's move, the agent was there until the lease ran
 * out, or, for a store started since, which holds no lease, until the stored end came, and that is
 * written down (`noteLeaving`). It says its time without running (`next`), as every job of a
 * person's store does, so an alarm none of them needs, as the gone job's for an ask its agent then
 * answered, is deleted rather than kept for a job whose time the alarm can't know. It runs as the
 * store's own person, who sees every ask the store holds.
 */
export const followsJob: AlarmJob<
	| AskStore
	| MarkStore
	| RelayStore
	| PauseStore
	| Host
	| Waiting
	| Transactions
	| Reader
	| StoreOwner
> = {
	name: "follows",
	run: Effect.gen(function* () {
		const store = yield* AskStore;
		const waiting = yield* Waiting;
		const at = yield* now;

		for (const askId of yield* store.endFollows(at)) {
			const lease = waiting.leases.until(askId);
			waiting.leases.end(askId);
			yield* noteLeaving(askId, lease === undefined ? at : new Date(lease).toISOString());

			if (waiting.waiters(askId) === 0) {
				yield* announceFollowing(askId);
			}
		}

		return yield* nextFollowDue;
	}),
	next: nextFollowDue,
};

/**
 * Opens an ask, or rejoins the one a retried call opened, or that its twin, made at the same
 * moment, opened while this one looked (`keepNew`). A retry is the same question, review, action
 * or update, from the same client and project, while the ask is still open or holds a reply that
 * never reached the agent, and only if an agent waited on it within the reattach window. Only a task
 * takes an update's reading, so an update closed since is rejoined only by a call that follows it as
 * a task (`asTask`), while its reading has reached no call, as when the task's id never reached the
 * agent; to a call that waits for nothing from an update, the same update sent again once it's read
 * or closed is news, so it opens anew.
 *
 * A call that may only continue (`mode: "continue"`) rejoins as any call does, and otherwise fails
 * `NotOpened`, having written nothing: it is told so before its content is checked, since it opens
 * nothing.
 */
export const open = Effect.fn("Space.open")(function* (request: OpenRequest) {
	const store = yield* AskStore;
	const at = yield* now;

	const key = yield* fingerprint({
		kind: request.kind,
		client: request.client ?? null,
		actor: request.actor.id,
		input: request.input,
	});

	const since = rejoinableSince(at, yield* askClock);
	const readings = request.kind === "update" && request.asTask === true;
	const retried = yield* store.findRetry(key, since, readings);

	if (Option.isSome(retried)) {
		return yield* rejoin(retried.value, at);
	}

	if (request.mode === "continue") {
		return yield* new NotOpened();
	}

	// A call this large opened nothing a retry could rejoin, so it is checked once no retry matched.
	yield* checkSize(
		request.input,
		`Show the part that matters, or split it into several ${request.kind}s.`,
	);

	if (request.kind === "review") {
		yield* checkBlocks(request.input.content);
	}

	if (request.kind === "update") {
		yield* checkBlocks(request.input.content ?? []);
	}

	// The store draws the ask's id as it keeps it.
	const head = (id: string) =>
		({
			id,
			key,
			status: "awaiting_human",
			version: 1,
			// An update blocks nothing: it needs no answer.
			blocking: request.kind === "update" ? null : (request.input.blocking ?? null),
			project: request.input.project ?? null,
			client: request.client ?? null,
			raisedBy: request.actor,
			// Shared with no one until its asker says otherwise.
			audience: UNSHARED,
			createdAt: at,
			updatedAt: at,
			closedAt: null,
			lastWaitedAt: at,
			followedUntil: null,
			hook: null,
			hookRequest: null,
		}) as const;

	let draft: (id: string) => AskRecord;

	switch (request.kind) {
		case "question": {
			const prompt = yield* questionPrompt(request.input);
			yield* checkUploads(choiceImages(prompt.questions));
			draft = (id) => ({ ...head(id), kind: "question", prompt });
			break;
		}

		case "review": {
			const prompt = reviewPrompt(request.input);
			draft = (id) => ({ ...head(id), kind: "review", prompt });
			break;
		}

		case "action": {
			const prompt = actionPrompt(request.input);
			draft = (id) => ({ ...head(id), kind: "action", prompt });
			break;
		}

		case "update": {
			const prompt = updatePrompt(request.input);
			draft = (id) => ({ ...head(id), kind: "update", prompt });
			break;
		}
	}

	return yield* keepNew(draft, store.findRetry(key, since, readings));
});

/**
 * The person's reply to the agent's turn `afterSeq` (0 for opening the ask), or `null` while there
 * is none: the first one the agent hasn't been handed yet, or else the last one it has. A reply a
 * turn's end voided is none: it reaches nothing, not even a wait still open on its ask. A reply
 * stays the agent's to take until `markDelivered` says it reached them, so a wait whose caller has
 * gone loses nothing; and a second call waiting on the same turn, a retry that rejoined while the
 * first still waited, gets it too, though the first was handed it a moment before. A turn the person
 * never replied to, on an ask the agent then closed, ends with the close, whose reply is `null`.
 */
export const takeReply = Effect.fn("Space.takeReply")(function* (askId: string, afterSeq: number) {
	const store = yield* AskStore;
	const record = yield* findAsk(askId);
	let handed: Delivery | null = null;
	let closed: Delivery | null = null;

	for (const row of yield* store.thread(record)) {
		if (row.seq <= afterSeq) {
			continue;
		}

		if (row.entry.author === "agent") {
			if (row.entry.closed !== undefined) {
				closed = { askId, reply: null, seq: row.seq };
			}

			continue;
		}

		if (row.voidedAt !== null) {
			continue;
		}

		const delivery: Delivery = { askId, reply: row.entry.reply, seq: row.seq };

		if (untaken(row)) {
			return delivery;
		}

		handed = delivery;
	}

	return handed ?? closed;
});

/**
 * An agent has started waiting on the ask: its wait socket is open, and counted. It is written down
 * for the reattach window, and inboxes hear it when that starts the ask being followed. True when a
 * reply is already there for it to take, or the store is paused, which its call then learns.
 */
export const startWaiting = Effect.fn("Space.startWaiting")(function* (
	askId: string,
	afterSeq: number,
) {
	const waiting = yield* Waiting;
	const record = yield* findAsk(askId);
	const at = yield* now;
	yield* noteWaiting(record, at);

	if (waiting.waiters(askId) === 1 && !followed(waiting, record, at)) {
		yield* announceFollowing(askId);
	}

	// A pause that began before the wait opened ends it as it opens, as one that begins under it does.
	return (
		(yield* (yield* PauseStore).current) !== null || (yield* takeReply(askId, afterSeq)) !== null
	);
});

/**
 * An agent's wait socket has closed. When none is left and no task follows the ask, inboxes hear at
 * once that no agent is waiting. An ask erased meanwhile has no one left to tell.
 */
export const stopWaiting = Effect.fn("Space.stopWaiting")(
	function* (askId: string) {
		const waiting = yield* Waiting;
		const record = yield* findAsk(askId);
		const at = yield* now;
		yield* noteWaiting(record, at);

		if (waiting.waiters(askId) === 0 && !followed(waiting, record, at)) {
			yield* announceFollowing(askId);
		}
	},
	Effect.catchTag("AskNotFound", () => Effect.void),
);

/**
 * Records that the agent was handed the reply at `seq`: a retry no longer collects it. A blocking
 * call its edge named hands it over as `call`, a hash of who called and that name, so its cancel can
 * take the reply back. False, and nothing recorded, when the caller has cancelled that call: then it
 * isn't handed over at all, and stays for the retry.
 */
export const markDelivered = Effect.fn("Space.markDelivered")(function* (
	askId: string,
	seq: number,
	call?: string,
) {
	const store = yield* AskStore;

	return yield* transaction(
		Effect.gen(function* () {
			if (call !== undefined && (yield* store.callCancelled(call))) {
				return false;
			}

			yield* store.markDelivered(askId, seq, yield* now, call ?? null);

			return true;
		}),
	);
});

/** Whether the caller cancelled the blocking call `call` names: a hash of who called and its name. */
export const callCancelled = Effect.fnUntraced(function* (call: string) {
	const store = yield* AskStore;

	return yield* store.callCancelled(call);
});

/**
 * How long after a reply is handed to a named call a cancel of that call still takes it back: 30 s.
 * It covers the race between the reply going down the call's stream and the client's cancel coming in
 * on a request of its own, which a client that cancelled sends at once. A cancel later than that is of
 * a call the client may well have had its answer from, and used: the MCP spec lets a receiver ignore a
 * cancel of a request it has answered, and the person's reply mustn't come back as a new one.
 */
export const TAKE_BACK_WINDOW_MS = 30_000;

/**
 * The caller cancelled a blocking call on another request, as a 2025-era MCP client does, which goes
 * on reading the call's stream: `call` is a hash of who called and the name its edge gave the call.
 * Its waits stop at once, a wait it opens after stops as it opens, and a reply handed to it at most
 * `TAKE_BACK_WINDOW_MS` before goes back, undelivered, for the retry: a client that cancelled drops
 * whatever the call answers. The cancel is kept for the reattach window, long past any wait it could
 * still reach.
 */
export const cancelCall = Effect.fn("Space.cancelCall")(function* (call: string) {
	const store = yield* AskStore;
	const at = yield* now;
	const cancelledAt = Date.parse(at);
	const forgetBefore = new Date(cancelledAt - REATTACH_WINDOW_MS).toISOString();
	const handedSince = new Date(cancelledAt - TAKE_BACK_WINDOW_MS).toISOString();
	yield* transaction(
		Effect.gen(function* () {
			yield* store.cancelCall(call, at, forgetBefore);
			yield* store.takeBack(call, handedSince);
		}),
	);
	yield* (yield* Waiting).leave(call);

	return null;
});

/**
 * Where an agent's background task stands. A task follows one of the agent's turns, numbered by
 * the thread entry it ended with (0 for opening the ask), and completes with the first reply the
 * person gives after it, or with the agent's close of the ask when that came first.
 */
export interface TaskState {
	readonly status: "working" | "completed" | "cancelled";
	/** Why the ask is paused, while it is, in its host's words: the task works on until it isn't. */
	readonly paused?: string;
	readonly createdAt: string;
	readonly lastUpdatedAt: string;
	readonly reply: Delivery | null;
}

/** The task for turn `afterSeq` of an ask: when it started, and the reply that ends it, if given. */
const locateTask = Effect.fnUntraced(function* (askId: string, afterSeq: number) {
	const store = yield* AskStore;
	const record = yield* findAsk(askId);
	const thread = yield* store.thread(record);
	let startedAt: string | undefined = afterSeq === 0 ? record.createdAt : undefined;

	let answer:
		| {
				readonly seq: number;
				readonly at: string;
				readonly reply: Delivery;
				readonly delivered: boolean;
		  }
		| undefined;

	for (const row of thread) {
		if (row.seq === afterSeq && row.entry.author === "agent") {
			startedAt = row.entry.at;
		}

		if (answer !== undefined || row.seq <= afterSeq) {
			continue;
		}

		const { entry } = row;

		// A reply a turn's end voided ends no task: it reaches nothing.
		if (entry.author === "human" && row.voidedAt !== null) {
			continue;
		}

		// The person's reply, or the agent's close when no reply came before it.
		const reply =
			entry.author === "human" ? entry.reply : entry.closed === undefined ? undefined : null;

		if (reply === undefined) {
			continue;
		}

		answer = {
			seq: row.seq,
			at: entry.at,
			reply: { askId, reply, seq: row.seq },
			delivered: row.deliveredAt !== null,
		};
	}

	// A turn this ask never had names no task.
	if (startedAt === undefined) {
		return yield* new AskNotFound({ askId });
	}

	return { record, startedAt, answer };
});

/**
 * A task the agent cancelled stays cancelled, as MCP Tasks requires, even once the person replies.
 * The agent gets that reply by asking again with the same arguments, which rejoins the same ask.
 */
const cancelledTask = Effect.fn("Space.cancelledTask")(function* (
	askId: string,
	afterSeq: number,
	startedAt: string,
) {
	const cancelledAt = yield* (yield* AskStore).taskCancelledAt(askId, afterSeq);

	return Option.map(cancelledAt, (at): TaskState => ({
		status: "cancelled",
		createdAt: startedAt,
		lastUpdatedAt: at,
		reply: null,
	}));
});

/**
 * One poll of an agent's background task. While it is working, each poll keeps the ask showing an
 * agent following it; once the person replies, it completes with that reply, every time it is asked.
 * A task the agent cancelled reads cancelled instead. While the store is paused it works on, saying
 * why, whatever the person replied before: a reply is handed over once it isn't. A task on a permission prompt a hook put to the
 * person is `read_ask`'s, since a hook's own call never runs as a task: it takes nothing, so their
 * decision stays for the hook's call made again.
 */
export const followTask = Effect.fn("Space.followTask")(function* (
	askId: string,
	afterSeq: number,
	intervals: PollIntervals = POLL_INTERVALS,
) {
	const store = yield* AskStore;
	const { record, startedAt, answer } = yield* locateTask(askId, afterSeq);
	const cancelled = yield* cancelledTask(askId, afterSeq, startedAt);

	if (Option.isSome(cancelled)) {
		return cancelled.value;
	}

	const pause = yield* (yield* PauseStore).current;

	// A reply the agent was handed before the pause is its own already.
	if (answer !== undefined && (pause === null || answer.delivered)) {
		const at = yield* now;

		if (!answer.delivered && record.hook !== "permission") {
			yield* store.markDelivered(askId, answer.seq, at, null);
		}

		// The agent has its reply: it isn't following the ask any more.
		yield* stopFollowing(record, at);

		const state: TaskState = {
			status: "completed",
			createdAt: startedAt,
			lastUpdatedAt: answer.at,
			reply: answer.reply,
		};

		return state;
	}

	const at = yield* now;
	yield* follow(record, pollEvery(startedAt, Date.parse(at), intervals) + FOLLOW_SLACK_MS);
	yield* noteWaiting(record, at);

	const state: TaskState = {
		status: "working",
		createdAt: startedAt,
		lastUpdatedAt: startedAt,
		reply: null,
	};

	return pause === null ? state : { ...state, paused: pause.message };
});

/** Whether an ask the reader may see can't be moved on, as its store is paused: never why. */
export const pausedOn = Effect.fn("Space.pausedOn")(function* (askId: string) {
	yield* findAsk(askId);

	return (yield* (yield* PauseStore).current) !== null;
});

/** The pause the store is in, if it is in one, as an agent's reads and the inbox's address are refused. */
export const pausedNow = Effect.fn("Space.pausedNow")(function* () {
	return yield* (yield* PauseStore).current;
});

/**
 * What an inbox's own feed hears of the store's pause: that its person's asks are paused, and until
 * when, or that they carry on.
 */
const pausedEvent = (owner: string, pause: Pick<Pause, "until"> | null): ServerEvent =>
	pause === null
		? { type: "paused", owner }
		: { type: "paused", owner, until: new Date(pause.until).toISOString() };

/**
 * The host's word on the store's asks (`Pause`): paused, or, with none, carrying on. One earlier than
 * the last taken changes nothing. A pause tells every agent waiting in a call, whose call then ends
 * refused; either sets the jobs that close asks to when they next run by the store's clock
 * (`askClock`), and tells the person's inboxes.
 */
export const setPause = Effect.fn("Space.setPause")(function* (
	pause: Pause | null,
	revision: number,
) {
	const pauses = yield* PauseStore;

	const taken = yield* transaction(pauses.set(pause, revision)).pipe(
		Effect.ensuring(pauses.forget),
	);

	if (taken) {
		yield* dueGone;
		yield* dueHooks;

		if (pause !== null) {
			yield* (yield* Waiting).wakeEvery;
		}

		const { person } = yield* StoreOwner;

		if (person !== null) {
			yield* (yield* Host).tell(person, pausedEvent(person, yield* pauses.current));
		}
	}

	return null;
});

/** What an inbox of the store's own person starts with beside its asks: that they are paused, if so. */
export const pausedOwn = Effect.gen(function* () {
	const { person } = yield* StoreOwner;
	const pause = yield* (yield* PauseStore).current;

	return person === null || pause === null ? [] : [pausedEvent(person, pause)];
});

/**
 * The host's words on the workspace's people, said at one `revision`, which the workspace's store keeps:
 * each the last on its person, unless a later one is. It answers whose store there is to tell of the
 * word it kept, whom the core then tells, and whose last word is later than this. Someone whose store
 * hasn't been made is told as it registers (`register`). The inboxes their asks are shared with hear
 * that they are paused, and until when, or that they carry on. Nothing is kept of someone being removed,
 * nor once the workspace's erasure has begun. Safe to run again.
 */
export const setPauses = Effect.fn("Space.setPauses")(function* (
	said: ReadonlyArray<PauseWord>,
	revision: number,
) {
	const people = yield* PeopleStore;
	const words = yield* PauseWords;

	const kept = yield* transaction(
		Effect.gen(function* () {
			const tell: Array<string> = [];
			const older: Array<string> = [];

			if (yield* people.erasing) {
				return { tell, older };
			}

			for (const word of said) {
				if (yield* people.removing(word.person)) {
					continue;
				}

				if (!(yield* words.keep(word, revision))) {
					older.push(word.person);
				} else if (yield* people.has(word.person)) {
					tell.push(word.person);
				}
			}

			return { tell, older };
		}),
	);

	const pointers = yield* SharedStore;
	const host = yield* Host;
	const later = new Set(kept.older);
	const at = yield* Clock.currentTimeMillis;

	for (const { person, pause } of said) {
		const principals = later.has(person) ? [] : yield* pointers.principalsOf(person);

		if (principals.length > 0) {
			const event = pausedEvent(person, pause !== null && pause.until > at ? pause : null);
			yield* host.broadcast(principals, (reader) => (reader.id === person ? undefined : event));
		}
	}

	return kept;
});

/** What an inbox of the workspace's feed starts with beside its asks: whose, shared with it, are paused. */
export const pausedShared = Effect.gen(function* () {
	const reader = yield* Reader;
	const at = yield* Clock.currentTimeMillis;
	const paused = yield* (yield* PauseWords).sharedWith(readerPrincipals(reader), at);

	return paused
		.filter(({ owner }) => owner !== reader.id)
		.map((one) => pausedEvent(one.owner, one));
});

/**
 * The agent stops following a background task. The ask stays open, and the person can still
 * answer it; the inbox stops showing anyone waiting. A task that already completed stays completed,
 * and one already cancelled stays cancelled.
 */
export const cancelTask = Effect.fn("Space.cancelTask")(function* (
	askId: string,
	afterSeq: number,
) {
	const store = yield* AskStore;
	const { record, startedAt, answer } = yield* locateTask(askId, afterSeq);
	const cancelled = yield* cancelledTask(askId, afterSeq, startedAt);

	if (Option.isSome(cancelled)) {
		return cancelled.value;
	}

	if (answer !== undefined) {
		const state: TaskState = {
			status: "completed",
			createdAt: startedAt,
			lastUpdatedAt: answer.at,
			reply: answer.reply,
		};

		return state;
	}

	const at = yield* now;
	yield* store.cancelTask(askId, afterSeq, at);
	yield* stopFollowing(record, at);

	const state: TaskState = {
		status: "cancelled",
		createdAt: startedAt,
		lastUpdatedAt: at,
		reply: null,
	};

	return state;
});

/**
 * Records a person's reply, wakes the agent waiting for it, and tells every inbox. A reply that
 * closes the ask writes its row of the search index, with every turn of its thread: an open ask's
 * turns are found from its close on. A reply to a shared ask queues its relay in the same
 * transaction, which sets the alarm that sends it. So are its changes for the host's ask-events
 * port: `asked_back` for a question back, `replied` for any other reply, then `closed` when it
 * closes the ask, each made by `by`. A reply that leaves an ask with no hook on its agent's move
 * sets the alarm for when it comes due in the same transaction (`Host.arm`, `goneDue`), for the
 * gone job, which closes it then if its agent has gone, so a store reset as the reply commits still
 * does; and once committed, the gone job is set to run when the next such ask comes due, as it is
 * when a reply takes one off its agent's move.
 *
 * The person replying, `by`, is the call's reader (`marksFor`), and replies as the ask's audience
 * lets them (`allows`): someone it is shared with may ask back, and give a final answer only when
 * its asker let them decide, and never dismiss it; on an ask a hook opened they may only see it, as
 * only the person's words reach what their Claude Code runs. A reply they may not give fails
 * `AskDenied` before anything is written, whoever's turn it is. A question back on an update no
 * agent follows, which no one may give, fails `ReplyInvalid` first, saying no agent hears it
 * (`checkHeard`). A reply larger than an ask may be fails `ReplyTooLarge` before anything is read
 * or written (`checkReplySize`).
 */
export const reply = Effect.fn("Space.reply")(function* (askId: string, answer: Reply, by: Actor) {
	yield* marksFor(by.id);
	yield* checkReplySize(answer);
	const store = yield* AskStore;
	const at = yield* now;

	const { record, status } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);
			// Once they may see it, so its pause says nothing to anyone else.
			yield* movable;
			yield* checkHeard(found, answer);

			if (!allows(yield* permissionsFor(found), answer)) {
				return yield* new AskDenied({ askId: found.id, action: neededFor(answer) });
			}

			const thread = (yield* store.thread(found)).map((row) => row.entry);
			yield* checkReply(found, thread, answer);
			const next = statusAfter(answer);
			const entry: HumanEntry = { author: "human", reply: answer, by, at };
			yield* store.move(askId, [entry], next, at, false);

			if (next === "closed") {
				yield* store.index(askId);
			}

			const change = { at, askId: found.id, actor: by } as const;
			yield* recordChanges([
				{ ...change, type: answer.outcome === "follow_up" ? "asked_back" : "replied", entry },
				...(next === "closed" ? [{ ...change, type: "closed" as const }] : []),
			]);

			if (yield* relayChange(found)) {
				yield* relayDue;
			}

			yield* outboxDue;

			// When the gone job finds it due if no agent is there by then (`goneDue`): an hour after the
			// reply, once no retry could rejoin it.
			if (awaitsItsAgent({ hook: found.hook, status: next })) {
				yield* (yield* Host).arm(
					"gone",
					goneDue({ lastWaitedAt: found.lastWaitedAt, updatedAt: at }, yield* askClock),
				);
			}

			return { record: found, status: next };
		}),
	);

	yield* (yield* Waiting).wake(askId);

	if (awaitsItsAgent(record) || awaitsItsAgent({ hook: record.hook, status })) {
		yield* dueGone;
	}

	const ask = yield* view({
		...record,
		status,
		updatedAt: at,
		closedAt: status === "closed" ? at : null,
	});

	yield* announce("ask.updated", ask, record);

	return yield* markedFor(ask, by.id);
});

/**
 * One ask, as the call's reader reads it, stamped with what they may do with it: with their own
 * marks when `reader` names them, or with no one's, as an agent reads it.
 */
export const get = Effect.fn("Space.get")(function* (askId: string, reader?: string) {
	return yield* view(yield* findAsk(askId), reader);
});

/**
 * A page of a list, newest first: the asks that come before `before`, or the newest when null, of
 * those the call's reader may see, each stamped with what they may do with it. Read as the person
 * `reader` names reads them, each carries their own marks, and the closed list leaves out the asks
 * they archived; read naming no one, none carries marks. A person named must be the call's reader
 * (`marksFor`).
 */
export const page = Effect.fn("Space.page")(function* (
	list: List,
	before: Position | null,
	limit: number,
	reader?: string,
) {
	const store = yield* AskStore;
	const { items, more, stoppedAt } = yield* store.page(list, before, limit, reader);

	// `views` holds the reader to the call's, so a page naming anyone else dies, answering nothing.
	const viewed = yield* views(items, reader);

	const asks: Paged<Ask> =
		stoppedAt === undefined ? { items: viewed, more } : { items: viewed, more, stoppedAt };

	return asks;
});

/**
 * The asks named that the call's reader may see, each stamped with what they may do with it, with
 * no one's marks: what the workspace's store reads of a person's store for a page of the asks shared
 * with the reader, whose own marks on them it keeps itself. One the reader may not see, as one a
 * stale pointer names, is left out.
 */
export const findMany = Effect.fn("Space.findMany")(function* (ids: ReadonlyArray<string>) {
	return yield* views(yield* (yield* AskStore).findMany(ids));
});

/**
 * What an inbox's socket starts from: the newest open asks and the most recently closed, from the
 * store's kind's page (`pageOf`), of those the call's reader may see, with their own marks and
 * leaving out the closed asks they archived, and where each list carries on. A person's store's
 * page is its own asks; the workspace's is those shared with the reader. It is held to
 * `FIRST_FRAME_BYTES` as the socket's first frame (`boundedSnapshot`).
 */
export const snapshot = <R>(
	pageOf: (
		list: List,
		before: Position | null,
		limit: number,
		reader?: string,
	) => Effect.Effect<Paged<Ask>, never, R>,
) =>
	Effect.gen(function* () {
		const { id } = yield* Reader;
		const opened = yield* pageOf("open", null, PAGE_SIZE, id);
		const recent = yield* pageOf("recent", null, PAGE_SIZE, id);

		return boundedSnapshot(opened, recent);
	});

/**
 * Asks found by a search (`SearchRequest`): by words, the best matches first, in one page; without
 * words, the newest first, by when each last changed, with where the next page starts. Each is
 * stamped with what the call's reader may do with it: with their own marks when `reader` names them,
 * and the asks they archived among them; or with no one's, as an agent searches. What the inbox's
 * search and an agent's both run.
 */
export const search = Effect.fn("Space.search")(function* (
	request: SearchRequest,
	reader?: string,
) {
	const store = yield* AskStore;
	const { records, nextBefore } = yield* store.search(request);
	const items = yield* views(records, reader);
	const found: AskPage = nextBefore === null ? { items } : { items, nextBefore };

	return found;
});

/** Issues a single-use ticket to upload one image or video. */
export const createUpload = Effect.fn("Space.createUpload")(function* (contentType: UploadType) {
	const uploads = yield* UploadStore;
	const host = yield* Host;
	const at = yield* now;
	const token = secret();
	const tokenHash = yield* sha256(token);

	// The store draws the upload's id as it keeps the ticket.
	const kept = yield* uploads.insert((id) => ({
		id,
		tokenHash,
		contentType,
		maxBytes: uploadMaxBytes(contentType),
		status: "pending",
		size: null,
		createdAt: at,
		expiresAt: new Date(Date.parse(at) + UPLOAD_TTL_MS).toISOString(),
	}));

	const issued: IssuedUpload = {
		uploadId: kept.id,
		storeRef: host.ref,
		token,
		contentType,
		expiresAt: kept.expiresAt,
		maxBytes: kept.maxBytes,
	};

	return issued;
});

/** Uses up an upload ticket. Once claimed it is spent, whether or not the upload then succeeds. */
export const claimUpload = Effect.fn("Space.claimUpload")(function* (
	token: string,
	contentType: string,
) {
	const uploads = yield* UploadStore;
	const found = yield* uploads.findByToken(yield* sha256(token));

	if (Option.isNone(found)) {
		return yield* new UploadNotFound();
	}

	const upload = found.value;

	if (
		upload.status !== "pending" ||
		Date.parse(upload.expiresAt) <= (yield* Clock.currentTimeMillis)
	) {
		return yield* new UploadExpired();
	}

	const declared = contentType.split(";")[0]?.trim().toLowerCase();

	if (declared !== upload.contentType) {
		return yield* new UploadRejected({
			reason: `This ticket is for ${upload.contentType}, not ${declared || "an unnamed type"}.`,
		});
	}

	yield* uploads.setStatus(upload.id, "claimed", null);

	const claimed: ClaimedUpload = {
		uploadId: upload.id,
		contentType: upload.contentType,
		maxBytes: upload.maxBytes,
	};

	return claimed;
});

/**
 * Records that a claimed upload's bytes are stored. Safe to run twice: one already stored at that
 * size answers the same receipt, so a call whose answer was lost, its store reset after it
 * recorded the bytes, is tried again and finds them recorded.
 */
export const completeUpload = Effect.fn("Space.completeUpload")(function* (
	uploadId: string,
	size: number,
) {
	const uploads = yield* UploadStore;
	const found = yield* uploads.find(uploadId);

	if (Option.isNone(found)) {
		return yield* new UploadNotFound();
	}

	const upload = found.value;
	const receipt: UploadReceipt = { uploadId, contentType: upload.contentType, size };

	if (upload.status === "stored" && upload.size === size) {
		return receipt;
	}

	if (upload.status !== "claimed") {
		return yield* new UploadNotFound();
	}

	yield* uploads.setStatus(uploadId, "stored", size);

	return receipt;
});

/**
 * Whether the call's reader may read an upload's file. In the workspace's store every upload is
 * everyone's, as its asks are. In a person's store, the person may read every upload it holds,
 * one no ask shows yet among them; anyone else, only one shown by an ask they may see.
 */
const mayRead = Effect.fnUntraced(function* (uploadId: string) {
	const { person } = yield* StoreOwner;

	if (person === null || (yield* Reader).id === person) {
		return true;
	}

	const store = yield* AskStore;

	for (const askId of yield* (yield* UploadStore).asksShowing(uploadId)) {
		if (Option.isSome(yield* store.find(askId))) {
			return true;
		}
	}

	return false;
});

/**
 * A stored upload's type and size, for a reader who may read it (`mayRead`): to anyone else, it is
 * no upload.
 */
export const findUpload = Effect.fn("Space.findUpload")(function* (uploadId: string) {
	const uploads = yield* UploadStore;
	const found = yield* uploads.find(uploadId);

	if (Option.isNone(found) || found.value.status !== "stored" || !(yield* mayRead(uploadId))) {
		return yield* new UploadNotFound();
	}

	const receipt: UploadReceipt = {
		uploadId,
		contentType: found.value.contentType,
		size: found.value.size ?? 0,
	};

	return receipt;
});

/** A one-time pass onto a store's event socket, for the actor named; `storeRef` is its ref. */
export interface IssuedTicket {
	readonly storeRef: string;
	readonly secret: string;
	readonly expiresAt: string;
}

/** A one-time pass onto the event socket, drawn, and the hash it is kept by. */
const drawTicket = Effect.gen(function* () {
	const host = yield* Host;
	const at = yield* now;

	const issued: IssuedTicket = {
		storeRef: host.ref,
		secret: secret(),
		expiresAt: new Date(Date.parse(at) + TICKET_TTL_MS).toISOString(),
	};

	return { issued, at, hash: yield* sha256(issued.secret) };
});

/** Keeps a pass drawn for `actorId`, forgetting those expired before it was. */
const keepTicket = ({ at, hash, issued }: Effect.Success<typeof drawTicket>, actorId: string) =>
	Effect.gen(function* () {
		const tickets = yield* TicketStore;
		yield* tickets.purge(at);
		yield* tickets.insert(hash, actorId, issued.expiresAt);

		return issued;
	});

/** Issues a one-time pass onto the event socket, held only as its hash. */
export const issueTicket = Effect.fn("Space.issueTicket")(function* (actorId: string) {
	return yield* keepTicket(yield* drawTicket, actorId);
});

/**
 * Issues a one-time pass onto the workspace's event socket, as `issueTicket` does, but never to
 * someone whose removal has begun (`SpaceErasing`): that is checked in the transaction that keeps
 * the pass, and `beginRemoval` voids every pass issued them before in its own, so none issued to a
 * person being removed outlives the start of their removal. Once it is done, a pass needs the gate
 * to let them in, which their credentials no longer do.
 */
export const issueWorkspaceTicket = Effect.fn("Space.issueWorkspaceTicket")(function* (
	actorId: string,
) {
	const drawn = yield* drawTicket;

	return yield* transaction(
		Effect.gen(function* () {
			if (yield* (yield* PeopleStore).removing(actorId)) {
				return yield* new SpaceErasing();
			}

			return yield* keepTicket(drawn, actorId);
		}),
	);
});

/**
 * Spends an event ticket, as the store that issued it opens its socket: who it was issued to, or
 * `TicketInvalid` when it is unknown here, used or expired.
 */
export const redeemTicket = Effect.fn("Space.redeemTicket")(function* (ticketSecret: string) {
	const tickets = yield* TicketStore;
	const at = yield* now;
	const taken = yield* tickets.take(yield* sha256(ticketSecret));

	if (Option.isNone(taken) || taken.value.expiresAt <= at) {
		return yield* new TicketInvalid();
	}

	return { actorId: taken.value.actorId };
});

/**
 * Adds a person to the workspace's registry of its people's stores, and answers the last word on
 * them (`setPauses`), which their store then takes, or null for none; or, once the workspace's erasure has begun, or while the person's removal is under way, refuses
 * them as `SpaceErasing`, so their store learns nothing it would keep past the erasure or the
 * removal.
 */
export const register = Effect.fn("Space.register")(function* (person: string) {
	const { refused } = yield* (yield* PeopleStore).register(person);

	if (refused) {
		return yield* new SpaceErasing();
	}

	return yield* (yield* PauseWords).of(person);
});

/** Everyone the workspace's registry names: each person whose store has taken a call. */
export const people = Effect.fn("Space.people")(function* () {
	return yield* (yield* PeopleStore).list;
});

/**
 * Answers null, as JSON can, and reads and writes nothing more than every call does: the workspace's
 * store answering it is what the core's `ready` waits on.
 */
export const ready = () => Effect.succeed(null);

/**
 * Begins the workspace's erasure: records it, so the registry takes no one new, and answers
 * everyone it holds, whose stores the erasure must erase. Beginning again answers the same.
 */
export const beginErase = Effect.fn("Space.beginErase")(function* () {
	return yield* (yield* PeopleStore).beginErase(yield* now);
});
