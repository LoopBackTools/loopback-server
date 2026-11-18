import {
	type Actor,
	type AgentEntry,
	type Ask,
	type Block,
	type BriefingAnswerInput,
	type BriefingInput,
	type BriefingPoint,
	answerEntries,
	answersProblem,
	type FollowUpInput,
	foldBriefing,
	type ImageType,
	type Me,
	permissionsOf,
	type Position,
	type QuestionInput,
	type Reply,
	type ReviewInput,
	type Snapshot,
	type ToolReply,
	UNSHARED,
	type UploadReceipt,
} from "@loopbacktools/contract";
import { Clock, Effect, Option } from "effect";
import {
	type AskRecord,
	briefingPrompt,
	choiceImages,
	type EntryRecord,
	checkReply,
	checkSize,
	fingerprint,
	imagesIn,
	type OpenMode,
	questionPrompt,
	REATTACH_WINDOW_MS,
	reviewPrompt,
	sha256,
	statusAfter,
	toAsk,
} from "../domain/ask.ts";
import {
	AskClosed,
	AskNotFound,
	ContentInvalid,
	NotOpened,
	NotYourTurn,
	SpaceErasing,
	TicketInvalid,
	UploadExpired,
	UploadNotFound,
	UploadRejected,
} from "../domain/errors.ts";
import {
	FOLLOW_SLACK_MS,
	POLL_INTERVALS,
	type PollIntervals,
	pollEvery,
} from "../domain/polling.ts";
import { cursorAfter, type List, PAGE_SIZE, type Paged } from "../domain/pages.ts";
import type { AlarmJob } from "./alarm.ts";
import { PeopleStore } from "./groups-store.ts";
import { Host } from "./services.ts";
import { AskStore, TicketStore, UploadStore } from "./store.ts";

/** How long an upload ticket stays usable. */
export const UPLOAD_TTL_MS = 15 * 60 * 1000;

/** How long an event ticket stays usable: long enough to open a socket, too short to be worth stealing. */
export const TICKET_TTL_MS = 60 * 1000;

/** The largest image an upload ticket accepts. */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** A question, review or briefing an agent is opening, with the MCP client that sent it when known. */
export type OpenRequest = (
	| { readonly kind: "question"; readonly input: QuestionInput }
	| { readonly kind: "review"; readonly input: ReviewInput }
	| { readonly kind: "briefing"; readonly input: BriefingInput }
) & {
	readonly client?: string;
	/** Whose agent is asking. A retried call is only recognised as the same person's. */
	readonly actor: Actor;
	/** Whether the call may open a new ask, or only continue what is started: `"open"` when absent. */
	readonly mode?: OpenMode;
};

/**
 * An upload ticket as a person's store issues it. The worker turns `token` into a URL. `spaceId` is
 * the store's ref, which the URL names it by.
 */
export interface IssuedUpload {
	readonly uploadId: string;
	readonly spaceId: string;
	readonly token: string;
	readonly contentType: ImageType;
	readonly expiresAt: string;
	readonly maxBytes: number;
}

/** A reply the space holds for an agent, with the thread entry it is, so the agent can take it. */
export interface Delivery extends ToolReply {
	readonly seq: number;
}

/** An upload ticket that has been claimed for one upload. */
export interface ClaimedUpload {
	readonly uploadId: string;
	readonly contentType: ImageType;
	readonly maxBytes: number;
}

const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** A fresh 256-bit secret, URL- and subprotocol-safe. */
const secret = () =>
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

const findAsk = Effect.fnUntraced(function* (askId: string) {
	const store = yield* AskStore;
	const found = yield* store.find(askId);
	if (Option.isNone(found)) return yield* new AskNotFound({ askId });
	return found.value;
});

/**
 * How often an agent's waiting is written down: the reattach window is an hour, so ten minutes is
 * often enough, and a rejoin or a poll in between writes nothing.
 */
export const NOTE_WAITING_EVERY_MS = 10 * 60_000;

/** Writes down that an agent is waiting on the ask, unless that was done in the last ten minutes. */
const noteWaiting = Effect.fnUntraced(function* (record: AskRecord, at: string) {
	const since =
		record.lastWaitedAt === null ? Infinity : Date.parse(at) - Date.parse(record.lastWaitedAt);
	if (since < NOTE_WAITING_EVERY_MS) return;
	const store = yield* AskStore;
	yield* store.touchWaited(record.id, at);
});

/**
 * How far ahead of a follow's lease its end is written to storage: a poll that falls inside it
 * writes nothing. A restarted store, which has no lease, goes by the stored end, so it shows an
 * agent following for up to this long after the agent has gone.
 */
const FOLLOW_STORED_AHEAD_MS = 60_000;

/**
 * Whether an agent polling the ask as a background task still shows as following it at `at`. The
 * lease the store holds in memory says, and the stored end when it holds none.
 */
const followed = (host: Host["Service"], record: AskRecord, at: string) => {
	const lease = host.leases.get(record.id);
	return lease !== undefined
		? lease > Date.parse(at)
		: record.followedUntil !== null && record.followedUntil > at;
};

/**
 * Whether an agent is waiting on the ask: blocked on it over a wait socket, or polling it as a task.
 * Both are read from what survives the space hibernating: its open sockets, and its storage.
 */
const isWaiting = Effect.fnUntraced(function* (record: AskRecord) {
	const host = yield* Host;
	return host.waiters(record.id) > 0 || followed(host, record, yield* now);
});

/** The ask in its wire shape, with its thread, its owner and whether an agent is waiting on it. */
const view = Effect.fnUntraced(function* (record: AskRecord) {
	const store = yield* AskStore;
	const host = yield* Host;
	return toAsk(record, yield* store.thread(record.id), yield* isWaiting(record), host.owner());
});

/** The asks in their wire shape, leaving out any whose thread can't be read. */
const views = Effect.fnUntraced(function* (records: readonly AskRecord[]) {
	const store = yield* AskStore;
	const host = yield* Host;
	const at = yield* now;
	const threads = yield* store.threads(records.map((record) => record.id));
	return records.flatMap((record) => {
		const thread = threads.get(record.id);
		const waiting = host.waiters(record.id) > 0 || followed(host, record, at);
		return thread === undefined ? [] : [toAsk(record, thread, waiting, host.owner())];
	});
});

const announce = Effect.fnUntraced(function* (type: "ask.opened" | "ask.updated", ask: Ask) {
	const host = yield* Host;
	yield* host.broadcast({ type, ask });
});

/** Every inbox hears the ask as it now stands, since an agent started or stopped following it. */
const announceFollowing = (askId: string) =>
	Effect.flatMap(findAsk(askId), view).pipe(
		Effect.flatMap((ask) => announce("ask.updated", ask)),
		Effect.ignoreCause({ log: true }),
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
	const host = yield* Host;
	const at = yield* now;
	const already = followed(host, record, at);
	const lease = Date.parse(at) + followForMs;
	host.leases.set(record.id, lease);
	const stored = record.followedUntil === null ? 0 : Date.parse(record.followedUntil);
	if (stored < lease) {
		yield* store.followUntil(record.id, new Date(lease + FOLLOW_STORED_AHEAD_MS).toISOString());
		yield* dueFollows;
	}
	if (!already && host.waiters(record.id) === 0) yield* announceFollowing(record.id);
});

/** Sets the follows job's time to the store's next stored end, or none. */
const dueFollows = Effect.gen(function* () {
	const next = yield* (yield* AskStore).nextFollowEnd;
	yield* (yield* Host).due("follows", Option.isSome(next) ? Date.parse(next.value) : null);
});

/**
 * An agent's following of the ask is over, whether it cancelled the task or took its reply: the
 * lease goes, and so does the stored end, and the store is set to wake for what is left. Inboxes
 * hear it when the ask was followed.
 */
const stopFollowing = Effect.fnUntraced(function* (record: AskRecord, at: string) {
	const store = yield* AskStore;
	const host = yield* Host;
	const was = followed(host, record, at);
	host.leases.delete(record.id);
	if (record.followedUntil !== null) {
		yield* store.followUntil(record.id, null);
		yield* dueFollows;
	}
	if (was && host.waiters(record.id) === 0) yield* announceFollowing(record.id);
});

/**
 * The follows job: ends every following that ran out, tells inboxes about each, and answers when
 * the next one runs out. It never ends a following the store holds a live lease for, since `follow`
 * writes a stored end past every lease it takes, so by the time a stored end has come, the lease
 * behind it has run out.
 */
export const followsJob: AlarmJob<AskStore | Host> = {
	name: "follows",
	run: Effect.gen(function* () {
		const store = yield* AskStore;
		const host = yield* Host;
		for (const askId of yield* store.endFollows(yield* now)) {
			host.leases.delete(askId);
			if (host.waiters(askId) === 0) yield* announceFollowing(askId);
		}
		const next = yield* store.nextFollowEnd;
		return Option.isSome(next) ? Date.parse(next.value) : null;
	}),
};

/** Every image an ask shows, in its blocks or as a picture choice, must be an upload this space holds. */
const checkUploads = Effect.fnUntraced(function* (uploadIds: readonly string[]) {
	const uploads = yield* UploadStore;
	for (const uploadId of uploadIds) {
		const upload = yield* uploads.find(uploadId);
		if (Option.isNone(upload) || upload.value.status !== "stored") {
			return yield* new ContentInvalid({
				reason: `No uploaded image "${uploadId}". Upload it with create_image_upload first.`,
			});
		}
	}
});

/** Every image the blocks show must be an upload this space holds. */
const checkImages = (blocks: readonly Block[]) => checkUploads(imagesIn(blocks));

/** Everything a set of briefing points shows. */
const blocksOf = (points: readonly BriefingPoint[]): Block[] =>
	points.flatMap((point) => point.content ?? []);

/**
 * Whether a call that may only continue opens the review it asks for: the revision of a review its
 * caller raised and the person asked changes on, which has no revision yet. Each request for changes
 * is answered once. Anything else would be a new ask.
 */
const revisesOnRequest = Effect.fnUntraced(function* (request: OpenRequest) {
	if (request.kind !== "review" || request.input.revises === undefined) return false;
	const store = yield* AskStore;
	const revised = yield* store.find(request.input.revises);
	if (Option.isNone(revised)) return false;
	const review = revised.value;
	if (review.kind !== "review" || review.raisedBy?.id !== request.actor.id) return false;
	const last = (yield* store.thread(review.id)).at(-1)?.entry;
	if (last?.author !== "human" || last.reply.outcome !== "changes_requested") return false;
	return !(yield* store.hasRevision(review.id));
});

/**
 * Opens an ask, or rejoins the one a retried call opened. A retry is the same question or review,
 * from the same client and project, while the ask is still open or holds a reply that never
 * reached the agent, and only if an agent waited on it within the reattach window.
 *
 * A call that may only continue (`mode: "continue"`) rejoins as any call does, and otherwise opens
 * only the revision of a review the person asked changes on. Any other such call fails `NotOpened`,
 * having written nothing: it is told so before its content is checked, since it opens nothing.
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
	const since = new Date(Date.parse(at) - REATTACH_WINDOW_MS).toISOString();
	const retried = yield* store.findRetry(key, since);
	if (Option.isSome(retried)) {
		yield* noteWaiting(retried.value, at);
		return yield* view(retried.value);
	}
	if (request.mode === "continue" && !(yield* revisesOnRequest(request))) {
		return yield* new NotOpened();
	}
	// A call this large opened nothing a retry could rejoin, so it is checked once no retry matched.
	yield* checkSize(
		request.input,
		`Show the part that matters, or split it into several ${request.kind}s.`,
	);
	if (request.kind === "review") {
		yield* checkImages(request.input.content);
		if (request.input.revises !== undefined) {
			const revised = yield* store.find(request.input.revises);
			if (Option.isNone(revised) || revised.value.kind !== "review") {
				return yield* new ContentInvalid({
					reason: `"revises" names no review: "${request.input.revises}".`,
				});
			}
		}
	}
	// The store draws the ask's id as it keeps it.
	const head = (id: string) =>
		({
			id,
			key,
			status: "awaiting_human",
			version: 1,
			blocking: (request.kind === "question" ? request.input.blocking : undefined) ?? null,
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
			const revises = request.input.revises ?? null;
			draft = (id) => ({ ...head(id), kind: "review", prompt, revises });
			break;
		}
		case "briefing": {
			const prompt = yield* briefingPrompt(request.input);
			yield* checkImages(blocksOf(request.input.sections.flatMap((section) => section.points)));
			draft = (id) => ({ ...head(id), kind: "briefing", prompt });
			break;
		}
	}
	const record = yield* store.insert(draft);
	const ask = yield* view(record);
	yield* announce("ask.opened", ask);
	return ask;
});

/**
 * Whether an answer to a follow-up repeats the agent's latest move on the ask: that move is this same
 * answer, and nothing the person sent since has reached the agent. Once a reply after the move has
 * reached it, the agent has seen past the move, so the same words again are a new move.
 */
const repeatsAnswer = (thread: readonly EntryRecord[], input: FollowUpInput): boolean => {
	const last = thread.findLastIndex((row) => row.entry.author === "agent");
	const move = thread[last]?.entry;
	return (
		move?.author === "agent" &&
		move.answer === input.answer &&
		JSON.stringify(move.content ?? []) === JSON.stringify(input.content ?? []) &&
		thread.slice(last + 1).every((row) => row.deliveredAt === null)
	);
};

/**
 * Records the agent's answer to a question the person asked back, and hands the move back to them.
 * Sending the same answer again before any reply to it reached the agent is a retry: it changes
 * nothing, and rejoins the move, so the call takes the reply to it, whether the person has given it
 * yet or not, and even if that reply closed the ask.
 */
export const answerFollowUp = Effect.fn("Space.answerFollowUp")(function* (input: FollowUpInput) {
	const store = yield* AskStore;
	const record = yield* findAsk(input.askId);
	if (record.kind === "briefing") {
		return yield* new ContentInvalid({
			reason: "This is a briefing: answer it with answer_briefing, on each point.",
		});
	}
	const thread = yield* store.thread(record.id);
	if (repeatsAnswer(thread, input)) {
		return toAsk(record, thread, yield* isWaiting(record), (yield* Host).owner());
	}
	if (record.status === "closed") return yield* new AskClosed({ askId: record.id });
	if (record.status === "awaiting_human") {
		return yield* new NotYourTurn({ askId: record.id, turn: "human" });
	}
	yield* checkSize({ answer: input.answer, content: input.content });
	yield* checkImages(input.content ?? []);
	const at = yield* now;
	yield* store.transaction(
		Effect.gen(function* () {
			// Answering the person's question shows the agent had it.
			yield* store.markAllDelivered(record.id, at);
			yield* store.move(
				record.id,
				[
					{
						author: "agent",
						answer: input.answer,
						...(input.content === undefined ? {} : { content: input.content }),
						at,
					},
				],
				"awaiting_human",
				at,
				true,
			);
		}),
	);
	const ask = yield* view({ ...record, status: "awaiting_human", updatedAt: at });
	yield* announce("ask.updated", ask);
	return ask;
});

/** Whether a recorded agent entry is this answer, as a retried move would send it again. */
const sameAnswer = (entry: AgentEntry, answer: BriefingAnswerInput["answers"][number]) =>
	entry.point === answer.point &&
	entry.answer === answer.answer &&
	JSON.stringify(entry.content ?? []) === JSON.stringify(answer.content ?? []) &&
	JSON.stringify((entry.points ?? []).map(({ id: _, ...point }) => point)) ===
		JSON.stringify(answer.points ?? []);

/** The agent's move on a briefing as recorded, and its turn: the thread entry the move ended with. */
export interface BriefingMove {
	readonly ask: Ask;
	readonly turn: number;
}

/**
 * The turn a retried move rejoins, if it is one: the agent's latest move is this same move, and
 * nothing the person sent since has reached the agent. Once any reply after the move has reached it,
 * the agent has seen past the move, so the same words again are a new move, never a retry.
 */
const rejoins = (
	thread: readonly EntryRecord[],
	answers: BriefingAnswerInput["answers"],
): number | undefined => {
	const last = thread.findLastIndex((row) => row.entry.author === "agent");
	if (last + 1 < answers.length) return undefined;
	const move = thread.slice(last + 1 - answers.length, last + 1);
	const same = move.every((row, n) => {
		const answer = answers[n];
		return row.entry.author === "agent" && answer !== undefined && sameAnswer(row.entry, answer);
	});
	if (!same) return undefined;
	const since = thread.slice(last + 1);
	return since.every((row) => row.deliveredAt === null) ? thread[last]?.seq : undefined;
};

/**
 * Records the agent's answers on a briefing, one thread entry per point, numbering any sub-points,
 * and hands the move back to the person. A move sent again before its reply reached the agent is a
 * retry: it rejoins the move it repeats, and changes nothing.
 */
export const answerBriefing = Effect.fn("Space.answerBriefing")(function* (
	input: BriefingAnswerInput,
) {
	const store = yield* AskStore;
	const at = yield* now;
	const { record, turn, made } = yield* store.transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(input.askId);
			if (found.kind !== "briefing") {
				return yield* new ContentInvalid({
					reason: `This is a ${found.kind}, not a briefing: answer_briefing answers only briefings.`,
				});
			}
			const thread = yield* store.thread(found.id);
			const rejoined = rejoins(thread, input.answers);
			if (rejoined !== undefined) return { record: found, turn: rejoined, made: false };
			if (found.status === "closed") return yield* new AskClosed({ askId: found.id });
			if (found.status === "awaiting_human") {
				return yield* new NotYourTurn({ askId: found.id, turn: "human" });
			}
			yield* checkSize(input.answers);
			yield* checkImages(
				input.answers.flatMap((answer) => [
					...(answer.content ?? []),
					...blocksOf(answer.points ?? []),
				]),
			);
			const tree = foldBriefing(
				found.prompt,
				thread.map((row) => row.entry),
			);
			const problem = answersProblem(tree, input.answers);
			if (problem !== null) return yield* new ContentInvalid({ reason: problem });
			// Answering the person's replies shows the agent had them.
			yield* store.markAllDelivered(found.id, at);
			const moved = yield* store.move(
				found.id,
				answerEntries(tree, input.answers, at),
				"awaiting_human",
				at,
				true,
			);
			const last = moved.at(-1)?.seq ?? 0;
			const updated: AskRecord = { ...found, status: "awaiting_human", updatedAt: at };
			return { record: updated, turn: last, made: true };
		}),
	);
	const ask = yield* view(record);
	if (made) yield* announce("ask.updated", ask);
	const move: BriefingMove = { ask, turn };
	return move;
});

/**
 * The person's reply to the agent's turn `afterSeq` (0 for opening the ask), or `null` while there
 * is none: the first one the agent hasn't been handed yet, or else the last one it has. A reply
 * stays the agent's to take until `markDelivered` says it reached them, so a wait whose caller has
 * gone loses nothing; and a second call waiting on the same turn, a retry that rejoined while the
 * first still waited, gets it too, though the first was handed it a moment before.
 */
export const takeReply = Effect.fn("Space.takeReply")(function* (askId: string, afterSeq: number) {
	const store = yield* AskStore;
	yield* findAsk(askId);
	let handed: Delivery | null = null;
	for (const row of yield* store.thread(askId)) {
		if (row.seq <= afterSeq || row.entry.author !== "human") continue;
		const delivery: Delivery = { askId, reply: row.entry.reply, seq: row.seq };
		if (row.deliveredAt === null) return delivery;
		handed = delivery;
	}
	return handed;
});

/**
 * An agent has started waiting on the ask: its wait socket is open, and counted. It is written down
 * for the reattach window, and inboxes hear it when that starts the ask being followed. True when a
 * reply is already there for it to take.
 */
export const startWaiting = Effect.fn("Space.startWaiting")(function* (
	askId: string,
	afterSeq: number,
) {
	const host = yield* Host;
	const record = yield* findAsk(askId);
	const at = yield* now;
	yield* noteWaiting(record, at);
	if (host.waiters(askId) === 1 && !followed(host, record, at)) yield* announceFollowing(askId);
	return (yield* takeReply(askId, afterSeq)) !== null;
});

/**
 * An agent's wait socket has closed. When none is left and no task follows the ask, inboxes hear at
 * once that no agent is waiting. An ask erased meanwhile has no one left to tell.
 */
export const stopWaiting = Effect.fn("Space.stopWaiting")(
	function* (askId: string) {
		const host = yield* Host;
		const record = yield* findAsk(askId);
		const at = yield* now;
		yield* noteWaiting(record, at);
		if (host.waiters(askId) === 0 && !followed(host, record, at)) yield* announceFollowing(askId);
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
	return yield* store.transaction(
		Effect.gen(function* () {
			if (call !== undefined && (yield* store.callCancelled(call))) return false;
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
	const host = yield* Host;
	const at = yield* now;
	const cancelledAt = Date.parse(at);
	const forgetBefore = new Date(cancelledAt - REATTACH_WINDOW_MS).toISOString();
	const handedSince = new Date(cancelledAt - TAKE_BACK_WINDOW_MS).toISOString();
	yield* store.transaction(
		Effect.gen(function* () {
			yield* store.cancelCall(call, at, forgetBefore);
			yield* store.takeBack(call, handedSince);
		}),
	);
	yield* host.leave(call);
	return null;
});

/**
 * Where an agent's background task stands. A task follows one of the agent's turns, numbered by
 * the thread entry it ended with (0 for opening the ask), and completes with the first reply the
 * person gives after it.
 */
export interface TaskState {
	readonly status: "working" | "completed" | "cancelled";
	readonly createdAt: string;
	readonly lastUpdatedAt: string;
	readonly reply: Delivery | null;
}

/** The task for turn `afterSeq` of an ask: when it started, and the reply that ends it, if given. */
const locateTask = Effect.fnUntraced(function* (askId: string, afterSeq: number) {
	const store = yield* AskStore;
	const record = yield* findAsk(askId);
	const thread = yield* store.thread(askId);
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
		if (row.seq === afterSeq && row.entry.author === "agent") startedAt = row.entry.at;
		if (answer === undefined && row.seq > afterSeq && row.entry.author === "human") {
			answer = {
				seq: row.seq,
				at: row.entry.at,
				reply: { askId, reply: row.entry.reply, seq: row.seq },
				delivered: row.deliveredAt !== null,
			};
		}
	}
	// A turn this ask never had names no task.
	if (startedAt === undefined) return yield* new AskNotFound({ askId });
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
 * A task the agent cancelled reads cancelled instead.
 */
export const followTask = Effect.fn("Space.followTask")(function* (
	askId: string,
	afterSeq: number,
	intervals: PollIntervals = POLL_INTERVALS,
) {
	const store = yield* AskStore;
	const { record, startedAt, answer } = yield* locateTask(askId, afterSeq);
	const cancelled = yield* cancelledTask(askId, afterSeq, startedAt);
	if (Option.isSome(cancelled)) return cancelled.value;
	if (answer !== undefined) {
		const at = yield* now;
		if (!answer.delivered) yield* store.markDelivered(askId, answer.seq, at, null);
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
	return state;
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
	if (Option.isSome(cancelled)) return cancelled.value;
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

/** Records a person's reply, wakes the agent waiting for it, and tells every inbox. */
export const reply = Effect.fn("Space.reply")(function* (askId: string, answer: Reply, by: Actor) {
	const store = yield* AskStore;
	const host = yield* Host;
	const at = yield* now;
	const { record, status } = yield* store.transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);
			const thread = (yield* store.thread(askId)).map((row) => row.entry);
			yield* checkReply(found, thread, answer);
			const next = statusAfter(found, thread, answer);
			yield* store.move(askId, [{ author: "human", reply: answer, by, at }], next, at, false);
			return { record: found, status: next };
		}),
	);
	yield* host.wake(askId);
	const ask = yield* view({
		...record,
		status,
		updatedAt: at,
		closedAt: status === "closed" ? at : null,
	});
	yield* announce("ask.updated", ask);
	return ask;
});

export const get = (askId: string) => Effect.flatMap(findAsk(askId), view);

/** A page of a list, newest first: the asks that come before `before`, or the newest when null. */
export const page = Effect.fn("Space.page")(function* (
	list: List,
	before: Position | null,
	limit: number,
) {
	const store = yield* AskStore;
	const { items, more } = yield* store.page(list, before, limit);
	const asks: Paged<Ask> = { items: yield* views(items), more };
	return asks;
});

/**
 * What an inbox's socket starts from: the store's newest open asks and its most recently closed,
 * those of them `reader` may see, and where each list carries on.
 */
export const snapshot = Effect.fnUntraced(function* (reader: Me) {
	const opened = yield* page("open", null, PAGE_SIZE);
	const recent = yield* page("recent", null, PAGE_SIZE);
	const nextOpen = cursorAfter(opened, "open");
	const nextRecent = cursorAfter(recent, "recent");
	const sees = (ask: Ask) => permissionsOf(ask, reader).see;
	const current: Snapshot = {
		open: opened.items.filter(sees),
		recent: recent.items.filter(sees),
		...(nextOpen === undefined ? {} : { nextOpen }),
		...(nextRecent === undefined ? {} : { nextRecent }),
	};
	return current;
});

/** Issues a single-use ticket to upload one image. */
export const createUpload = Effect.fn("Space.createUpload")(function* (contentType: ImageType) {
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
		maxBytes: UPLOAD_MAX_BYTES,
		status: "pending",
		size: null,
		createdAt: at,
		expiresAt: new Date(Date.parse(at) + UPLOAD_TTL_MS).toISOString(),
	}));
	const issued: IssuedUpload = {
		uploadId: kept.id,
		spaceId: host.ref,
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
	if (Option.isNone(found)) return yield* new UploadNotFound();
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

/** Records that a claimed upload's bytes are stored. */
export const completeUpload = Effect.fn("Space.completeUpload")(function* (
	uploadId: string,
	size: number,
) {
	const uploads = yield* UploadStore;
	const found = yield* uploads.find(uploadId);
	if (Option.isNone(found) || found.value.status !== "claimed") return yield* new UploadNotFound();
	yield* uploads.setStatus(uploadId, "stored", size);
	const receipt: UploadReceipt = { uploadId, contentType: found.value.contentType, size };
	return receipt;
});

/** A stored upload's type and size. */
export const findUpload = Effect.fn("Space.findUpload")(function* (uploadId: string) {
	const uploads = yield* UploadStore;
	const found = yield* uploads.find(uploadId);
	if (Option.isNone(found) || found.value.status !== "stored") return yield* new UploadNotFound();
	const receipt: UploadReceipt = {
		uploadId,
		contentType: found.value.contentType,
		size: found.value.size ?? 0,
	};
	return receipt;
});

/** A one-time pass onto a store's event socket, for the actor named; `spaceId` is its ref. */
export interface IssuedTicket {
	readonly spaceId: string;
	readonly secret: string;
	readonly expiresAt: string;
}

/** Issues a one-time pass onto the event socket, held only as its hash. */
export const issueTicket = Effect.fn("Space.issueTicket")(function* (actorId: string) {
	const tickets = yield* TicketStore;
	const host = yield* Host;
	const at = yield* now;
	yield* tickets.purge(at);
	const issued: IssuedTicket = {
		spaceId: host.ref,
		secret: secret(),
		expiresAt: new Date(Date.parse(at) + TICKET_TTL_MS).toISOString(),
	};
	yield* tickets.insert(yield* sha256(issued.secret), actorId, issued.expiresAt);
	return issued;
});

/**
 * Spends an event ticket, as the store that issued it opens its socket: who it was issued to, or
 * `TicketInvalid` when it is unknown here, used or expired.
 */
export const redeemTicket = Effect.fn("Space.redeemTicket")(function* (ticketSecret: string) {
	const tickets = yield* TicketStore;
	const at = yield* now;
	const taken = yield* tickets.take(yield* sha256(ticketSecret));
	if (Option.isNone(taken) || taken.value.expiresAt <= at) return yield* new TicketInvalid();
	return { actorId: taken.value.actorId };
});

/**
 * Adds a person to the workspace's registry of its people's stores, and answers null, as JSON can;
 * or, once the workspace's erasure has begun, refuses them as `SpaceErasing`, so their store learns
 * nothing it would keep past the erasure.
 */
export const register = Effect.fn("Space.register")(function* (person: string) {
	const { erasing } = yield* (yield* PeopleStore).register(person);
	if (erasing) return yield* new SpaceErasing();
	return null;
});

/** Everyone the workspace's registry names: each person whose store has taken a call. */
export const people = Effect.fn("Space.people")(function* () {
	return yield* (yield* PeopleStore).list;
});

/**
 * Begins the workspace's erasure: records it, so the registry takes no one new, and answers
 * everyone it holds, whose stores the erasure must erase. Beginning again answers the same.
 */
export const beginErase = Effect.fn("Space.beginErase")(function* () {
	return yield* (yield* PeopleStore).beginErase(yield* now);
});
