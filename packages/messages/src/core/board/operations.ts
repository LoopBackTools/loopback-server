import { Clock, Effect, Option, Schema } from "effect";
import type { Page, Posted } from "../../contract/schema.ts";
import { PostInput, ReadInput, WaitInput } from "../../contract/schema.ts";
import {
	CursorAhead,
	EntryNotRemovable,
	NameNotHeld,
	Paused,
	PostEmpty,
	PostToWithoutText,
	ThreadNotFound,
} from "../../domain/errors.ts";
import type { Refusal } from "../../domain/errors.ts";
import {
	CATCH_UP_CHUNKS_PER_ALARM,
	CATCH_UP_RETRY_MS,
	MAX_READ_PAGE,
	READ_PAGE,
	RECEIPT_KEEP_MS,
	sweptAt,
	WAIT_TASK_KEEP_MS,
} from "../../domain/limits.ts";
import { reasonsAt } from "../../domain/recipients.ts";
import { upgradePost, upgradeRead, upgradeWait } from "../../contract/upgrades.ts";
import {
	checkAddressees,
	checkLabels,
	checkName,
	textOf,
	threadId,
	threadSeq,
} from "../../domain/rules.ts";
import type { BoardFailure, BoardOperation } from "../rpc.ts";
import { transaction } from "../storage.ts";
import type { Transactions } from "../storage.ts";
import { argumentsOf } from "../arguments.ts";
import { Waiting } from "../waiting.ts";
import { keepEach, KeepWordsArguments, PauseWords } from "../pause-words.ts";
import { handOver, handOverDue } from "./count-job.ts";
import { countThread } from "./count-outbox.ts";
import type { CountOutbox } from "./count-outbox.ts";
import { Entries, WriteLock } from "./entries.ts";
import type { Removed, Writing } from "./entries.ts";
import { Following } from "./live.ts";
import {
	Keys,
	lookedFilterOf,
	openPage,
	readOnAfter,
	sealing,
	sealPost,
	sealReply,
} from "./keys.ts";
import type { SealedLabels, SealedPage } from "./keys.ts";
import { Listing } from "./listing.ts";
import { People } from "./people.ts";
import type { LetIn } from "./people.ts";
import {
	appendReply,
	authorOf,
	claimName,
	ClaimNameArguments,
	claimThread,
	ClaimThreadArguments,
	leasesDue,
	letGo,
	Names,
	release,
	ReleaseArguments,
	settleLeases,
	tokenHash,
	WriteRate,
} from "./names.ts";
import { Host } from "./host.ts";
import { Caller } from "./names.ts";
import type { ThisBoard, TokenHash } from "./names.ts";
import { Owed } from "./owed.ts";
import type { Acked } from "./owed.ts";
import { noWakes, Recipients, Wakes } from "./projection.ts";
import { Threads } from "./threads.ts";
import {
	behind,
	cancelWait,
	catchUp,
	checkWait,
	drain,
	drawReceipts,
	fieldsOf,
	holdingOf,
	openedAnswer,
	pastOf,
	sealedOf,
	startWait,
	TaskArguments,
	waited,
	WaitedArguments,
	waitResult,
	WaitTasks,
	withdrawing,
} from "./waits.ts";
import type { Past, Unopened } from "./waits.ts";

/**
 * What a board does for a call: each operation checks what it was given by the domain's rules, then
 * makes its change as one transaction, appending to the history first and updating what is derived
 * from it after, or reads the history as one transaction, so its head and its page are of one moment.
 *
 * A write is made by a name, which the call's holder token establishes (`authorOf`) inside the write's
 * own transaction, so no other holder takes the name between the check and the write. The name's
 * rate is checked there too, once the write's own checks have passed and before its first entry, so
 * a refused write isn't counted and none is written past the rate.
 *
 * The operations on names and claims are kept with them (names.ts), and the waits, as calls and as
 * tasks, with theirs (waits.ts). Here are the rest: posts and reads, removal in place, the board's
 * alarm, and the table that serves every operation by its name (`operate`). Every operation, and the
 * alarm, wakes the waits that what it wrote matches, once it has written it (`woken`).
 *
 * A board tells its workspace's directory of itself (`Listing`, listing.ts): before a name is taken
 * on it, or a wait task started, so a removal or an erasure finds every board that holds anything,
 * and before its first post opens it, so it is listed once it has opened. Each comes before the board
 * writes, so no board holds what its directory doesn't know of, and before the call takes the board's
 * write lock, so a slow directory holds that call alone, never the board. A removal can then reach
 * the board between the directory's answer and the write, so the directory says how many it had begun,
 * and the board refuses a claim or a wait task that a later one has overtaken, to be made again
 * (`People`).
 */

/** What every operation runs with. */
export type BoardServices =
	| Caller
	| ThisBoard
	| Entries
	| Threads
	| Names
	| People
	| WriteRate
	| Host
	| Waiting
	| Following
	| WaitTasks
	| Listing
	| Keys
	| Transactions
	| WriteLock
	| Recipients
	| Owed
	| CountOutbox
	| PauseWords
	| Wakes;

/** Runs `effect` holding the board's one write lock (`WriteLock`). */
const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.flatMap(WriteLock, (lock) => lock.run(effect));

/**
 * Appends a change to a thread's labels, sealed (`SealedLabels`), when it changes any, and answers
 * its seq; none when it changes nothing, which is written as nothing.
 */
const relabel = (
	thread: number,
	{ set, unset, entry }: SealedLabels,
	author: string,
	person: string,
	at: number,
	accompanies: number | undefined,
) =>
	Effect.gen(function* () {
		if (entry === undefined) {
			return Option.none<number>();
		}

		// Its routing keys, plain, beside the sealed change: each key it set with its value's index, and
		// the post or reply it accompanies.
		const keys = { set: Object.entries(set).map(([key, label]) => [key, label.index] as const) };
		const routes = accompanies === undefined ? keys : { ...keys, with: accompanies };

		const seq = yield* (yield* Entries).append(
			{ kind: "labels", thread, author, person, sealed: entry, routes },
			at,
		);

		yield* (yield* Threads).label(thread, set, unset, person);

		return Option.some(seq);
	});

/**
 * Refuses `Paused` while the board's copy of the host's last word on the person `person` pauses them,
 * by the board's clock: a pause ends at its end, with no other word.
 */
const unpaused = (person: string) =>
	Effect.gen(function* () {
		const pause = (yield* (yield* PauseWords).of(person))?.pause ?? null;
		const now = yield* Clock.currentTimeMillis;

		if (pause !== null && pause.until > now) {
			const { status, code, message, until } = pause;

			return yield* new Paused({
				status,
				code,
				message,
				retryAfterSeconds: Math.ceil((until - now) / 1000),
			});
		}
	});

/**
 * A post: a new thread, or with `thread`, a reply in one, and either may change the thread's labels,
 * written by the name the holder token `as` holds (`authorOf`). Text that says nothing, blank or
 * white space alone, is no text, for either.
 *
 * - A new thread says something, its first line its title, and is for everyone or for the names in
 *   `to`; one with no text is `PostEmpty`. A board's first post appends `opened` before itself, once
 *   the board has told its directory it opened (`toldOfOpening`). Labels it gives are a change of
 *   their own, recorded after it. An agent of a person the host paused opens none, and is refused
 *   `Paused`, writing nothing; they reply as ever. It is counted, where the board's host counts
 *   threads (`countThread`).
 * - A reply says something, or changes labels alone; one that does neither is `PostEmpty`. Its
 *   labels are recorded after it. A change that changes nothing is written as nothing, and a reply
 *   with no text then answers its thread's newest entry. A reply is in its thread's audience
 *   already, so its `to` is passed over.
 *
 * It answers the post's or the reply's seq, or the label change's when it changed labels alone. What
 * it writes is sealed first, as the board stands, under its person's key (`sealing`).
 */
export const post = Effect.fn("Board.post")(function* (input: PostInput) {
	const { person, reads } = yield* Caller;
	const entries = yield* Entries;
	const threads = yield* Threads;
	const rate = yield* WriteRate;
	const text = yield* textOf(input.text);
	const held = yield* tokenHash(input.as);

	if (input.thread === undefined) {
		if (text === undefined) {
			return yield* new PostEmpty();
		}

		const to = yield* checkAddressees(input.to ?? []);
		const labels = input.labels ?? {};

		yield* checkLabels({}, labels);

		return yield* sealing(
			person.id,
			(sealer) => sealPost(sealer, { person, text, labels }),
			(sealed) =>
				Effect.gen(function* () {
					const { name: author } = yield* authorOf(held);
					const at = yield* Clock.currentTimeMillis;

					yield* unpaused(person.id);
					yield* rate.admit(author, at);

					if (!(yield* entries.opened)) {
						yield* entries.append({ kind: "opened" }, at);
					}

					const seq = yield* entries.append(
						{ kind: "post", author, person: person.id, to, sealed: sealed.post },
						at,
					);

					const labelled = yield* relabel(
						seq,
						yield* Effect.fromResult(sealed.labels),
						author,
						person.id,
						at,
						seq,
					);

					yield* threads.start({
						id: seq,
						title: sealed.title,
						startedBy: author,
						person: person.id,
						to,
						lastSeq: Option.getOrElse(labelled, () => seq),
					});

					yield* countThread(person.id, at);

					return yield* postedOf(seq, threadId(seq), author);
				}),
		);
	}

	const thread = yield* threadSeq(input.thread);
	const change = input.labels ?? {};

	if (text === undefined && Object.keys(change).length === 0) {
		return yield* new PostEmpty();
	}

	// A reply's own `to`, for that reply alone: an r1 caller's was dropped as its call was upgraded.
	const to = reads < 2 ? [] : yield* checkAddressees(input.to ?? []);

	if (to.length > 0 && text === undefined) {
		return yield* new PostToWithoutText();
	}

	return yield* sealing(
		person.id,
		(sealer) => sealReply(sealer, { person, thread, text, labels: change }),
		(sealed) =>
			Effect.gen(function* () {
				const { name: author } = yield* authorOf(held);
				const found = yield* threads.find(thread);

				if (Option.isNone(found)) {
					return yield* new ThreadNotFound({ thread: threadId(thread) });
				}

				const labels = yield* Effect.fromResult(sealed.labels);
				const at = yield* Clock.currentTimeMillis;

				yield* rate.admit(author, at);

				const replied =
					sealed.reply === undefined
						? Option.none<number>()
						: Option.some(yield* appendReply(thread, author, person.id, to, sealed.reply, at));

				const labelled = yield* relabel(
					thread,
					labels,
					author,
					person.id,
					at,
					Option.getOrUndefined(replied),
				);

				const newest = Option.orElse(labelled, () => replied);

				if (Option.isSome(newest)) {
					yield* threads.touch(thread, newest.value);
				}

				return yield* postedOf(
					Option.getOrElse(
						Option.orElse(replied, () => labelled),
						() => found.value.lastSeq,
					),
					threadId(thread),
					author,
				);
			}),
	);
});

/**
 * What a post answers: where it went, and to an r2 caller how many rows owed to its name it hasn't
 * been shown, and whether the board is still behind.
 */
const postedOf = (seq: number, thread: string, author: string) =>
	Effect.gen(function* () {
		const { person, reads } = yield* Caller;
		const posted: Posted = { seq, thread };

		if (reads < 2) {
			return posted;
		}

		const state = yield* (yield* Names).find(author);
		const epoch = Option.match(state, { onNone: () => 0, onSome: (held) => held.epoch });
		const unshown = yield* (yield* Owed).unshown({ name: author, epoch, person: person.id, reads });
		const late = yield* behind;

		const counted: Posted = unshown > 0 ? { ...posted, unshown } : posted;
		const answer: Posted = late ? { ...counted, behind: true } : counted;

		return answer;
	});

/**
 * A page of the board's entries after the cursor `after`, oldest first, filtered by thread, by label
 * (`key` or `key=value`) and by author, each narrowing the others, with the threads they are in as
 * they stand. It holds 100 entries unless `limit` says otherwise, at most 500, and says whether more
 * follow it. A cursor beyond the head is `CursorAhead`, naming the head. With no `after`, it starts
 * where `from` says. An entry stamped above the revision the caller reads is in no page of theirs. A
 * page with more after it that opening leaves with nothing, as a removal landing mid-read does, is
 * read on from its last entry (`readOnAfter`).
 */
const boardPage = (input: ReadInput, from: (head: number) => number) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const threads = yield* Threads;
		const { reads } = yield* Caller;
		const label = yield* lookedFilterOf(input.label);
		const thread = input.thread === undefined ? undefined : yield* threadSeq(input.thread);
		const limit = Math.min(input.limit ?? READ_PAGE, MAX_READ_PAGE);
		const keys = yield* Keys;
		let begin: number | undefined;

		for (;;) {
			const open = yield* keys.opener;

			const sealed = yield* transaction(
				Effect.gen(function* () {
					if (thread !== undefined && Option.isNone(yield* threads.find(thread))) {
						return yield* new ThreadNotFound({ thread: threadId(thread) });
					}

					const head = yield* entries.head;
					const after = begin ?? input.after ?? from(head);

					if (after > head) {
						return yield* new CursorAhead({ head });
					}

					const found = yield* entries.page(
						{ after, thread, label, author: input.author, reads },
						limit,
					);

					const page: SealedPage = {
						found,
						threads: yield* threads.standing(found.threads),
						head,
					};

					return page;
				}),
			);

			const page = yield* openPage(sealed, open);
			const on = readOnAfter(sealed, page);

			if (on === undefined) {
				return page;
			}

			begin = on;
		}
	});

/**
 * A read for a name, `for` its holder token (docs/messages.md, "Reading"): what the name is owed,
 * every owed row its filters keep, oldest first, marked where it was shown before, handed over as a
 * read with its own receipt, and counted; its `ack` acknowledged first. `after` is accepted and
 * ignored, and the answer says so. It acts as the name, so it is an agent's, which the edge holds it
 * to. An r1 caller is answered, after the r1 rule, what was never handed to this holder, in r1's
 * shape. An answer that opens to nothing, as a removal landing between its transaction and its
 * opening leaves one, is withdrawn, and the read forms its answer again past it (`pastOf`), until it
 * answers what is owed or truly nothing.
 */
const readFor = (input: ReadInput, held: TokenHash) =>
	Effect.gen(function* () {
		const { reads } = yield* Caller;
		const label = yield* lookedFilterOf(input.label);
		const thread = input.thread === undefined ? undefined : yield* threadSeq(input.thread);
		const limit = Math.min(input.limit ?? READ_PAGE, MAX_READ_PAGE);
		const keys = yield* Keys;
		const r1 = reads < 2;
		let past: Past | undefined;
		let acked: Acked | undefined;

		yield* catchUp;

		for (;;) {
			const receipts = yield* drawReceipts();
			const open = yield* keys.opener;
			const first = past === undefined;
			const passed = acked;

			const looked = yield* transaction(
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const { holding } = yield* holdingOf(held);

					if (thread !== undefined && Option.isNone(yield* (yield* Threads).find(thread))) {
						return yield* new ThreadNotFound({ thread: threadId(thread) });
					}

					const owed = yield* Owed;
					const ack = first ? yield* owed.begin(holding, r1 ? undefined : input.ack, now) : passed;

					const formed = yield* owed.form(
						holding,
						{ kind: "read", filter: { thread, label, author: input.author }, limit, r1 },
						"read",
						receipts,
						now,
						past?.owed,
					);

					if (formed.rows.length > 0) {
						yield* owed.handedThrough(holding.name, yield* (yield* Recipients).checkpoint);
					}

					const handBack =
						!r1 && formed.rows.length === 0 && input.ack !== undefined
							? yield* owed.handBack(holding, now)
							: undefined;

					const head = yield* (yield* Entries).head;

					const sealed = yield* sealedOf(
						formed.rows.map(({ seq }) => seq),
						undefined,
						head,
					);

					const formedFields = fieldsOf(formed);

					const handed: Partial<Page> =
						handBack === undefined ? formedFields : { ...formedFields, receipt: handBack };

					const told: Partial<Page> = !r1 && (yield* behind) ? { ...handed, behind: true } : handed;

					const acknowledged: Partial<Page> =
						ack !== undefined && !ack.known ? { ...told, ackUnknown: true } : told;

					const fields: Partial<Page> =
						!r1 && input.after !== undefined
							? { ...acknowledged, afterIgnored: true }
							: acknowledged;

					const unopened: Unopened = {
						sealed,
						rows: formed.rows,
						fields,
						boardLast: undefined,
						marked: formed.marked,
					};

					return { unopened, ack };
				}),
			);

			const page = yield* openedAnswer(looked.unopened, open, r1);
			const on = pastOf(looked.unopened, page, past);

			if (on === undefined) {
				return page;
			}

			yield* transaction(withdrawing(on));
			acked = looked.ack;
			past = on;
		}
	});

/**
 * A page of the board's entries after the cursor `after`, filtered by thread, by label and by
 * author (`boardPage`); or, `for` a holder token, what the name is owed (`readFor`). A board read with
 * no `after` reads from the board's start.
 */
export const read = Effect.fn("Board.read")(function* (input: ReadInput) {
	if (input.for !== undefined) {
		return yield* readFor(input, yield* tokenHash(input.for));
	}

	return yield* boardPage(input, () => 0);
});

/**
 * A page of the board's entries for a follower, filtered as a read's is, watching, as a live socket
 * is: it hands nothing, and is served hearing from no name, so it keeps none live. With no `after` it
 * starts at the head. With `for`, it is a watch over the name's recipients, of a reason the caller's
 * revision knows, filtered as a read is; with no `after` it starts just before the oldest row owed to
 * the name, and its cursor and head never pass the lesser of the head and the checkpoint, so it never
 * moves past an entry the catch-up hasn't reached.
 */
export const follow = Effect.fn("Board.follow")(function* (input: ReadInput) {
	if (input.for === undefined) {
		return yield* boardPage(input, (head) => head);
	}

	const held = yield* tokenHash(input.for);
	const entries = yield* Entries;
	const threads = yield* Threads;
	const { reads } = yield* Caller;
	const label = yield* lookedFilterOf(input.label);
	const thread = input.thread === undefined ? undefined : yield* threadSeq(input.thread);
	const limit = Math.min(input.limit ?? READ_PAGE, MAX_READ_PAGE);
	const open = yield* (yield* Keys).opener;

	yield* catchUp;

	const sealed = yield* transaction(
		Effect.gen(function* () {
			const { name } = yield* authorOf(held);

			if (thread !== undefined && Option.isNone(yield* threads.find(thread))) {
				return yield* new ThreadNotFound({ thread: threadId(thread) });
			}

			const head = yield* entries.head;
			const reached = Math.min(head, yield* (yield* Recipients).checkpoint);
			const after = input.after ?? (yield* (yield* Owed).oldest(name, reads)) ?? reached;

			if (after > head) {
				return yield* new CursorAhead({ head: reached });
			}

			const found = yield* entries.page(
				{
					after,
					thread,
					label,
					author: input.author,
					reads,
					recipients: { name, reasons: reasonsAt(reads), keep: "watch" },
					upTo: reached,
				},
				limit,
			);

			const page: SealedPage = {
				found,
				threads: yield* threads.standing(found.threads),
				head: reached,
			};

			return page;
		}),
	);

	return yield* openPage(sealed, open);
});

/** The seq of the board's newest entry: 0 on a board with none. */
export const head = Effect.flatMap(Entries, (entries) => entries.head);

/**
 * Tells the workspace's directory the board opened, before the post `input` writes, when it is the
 * board's first and would be let, so no board is open and unlisted: a reply, a post on a board open
 * already, and one the board will refuse tell it nothing, and the post's refusal is its own, under
 * the lock. It runs before the post takes the board's write lock, so a slow directory holds this
 * post alone. Two first posts may both tell it; the first time it is told stands.
 */
const toldOfOpening = (input: PostInput) =>
	Effect.gen(function* () {
		if (input.thread !== undefined || (yield* (yield* Entries).opened)) {
			return false;
		}

		if ((yield* textOf(input.text)) === undefined) {
			return false;
		}

		yield* checkAddressees(input.to ?? []);
		yield* checkLabels({}, input.labels ?? {});
		yield* authorOf(yield* tokenHash(input.as));
		yield* unpaused((yield* Caller).person.id);

		return true;
	}).pipe(
		Effect.orElseSucceed(() => false),
		Effect.flatMap((opens) =>
			opens
				? Effect.flatMap(Clock.currentTimeMillis, (at) =>
						Effect.flatMap(Listing, (listing) => listing.opened(at)),
					)
				: Effect.void,
		),
	);

/**
 * Asks the workspace's directory whether the board may hold something of the caller's person's,
 * before a name is taken for them (`claimName`), so a removal or an erasure finds the board: a person
 * whose removal from the workspace is under way takes none, and is refused `NameNotHeld`, as their
 * tokens are once the removal reaches the board. It runs before the claim takes the board's write
 * lock, so a slow directory holds this claim alone; what the directory told of the person it answers,
 * for the claim to note under the lock, where a removal that reached the board since stops it
 * (`People.letIn`). The board keeps the host's word on
 * the person the directory answers with, so one made after the word hears it here, before any token it
 * gives them can post.
 */
const toldOfClaim = Effect.fn("Board.toldOfClaim")(function* (
	input: typeof ClaimNameArguments.Type,
) {
	const { person } = yield* Caller;

	yield* checkName(input.name);

	const { reached, word, removal, begun } = yield* (yield* Listing).reachedWith(person.id);

	if (!reached) {
		return yield* new NameNotHeld();
	}

	if (word !== null) {
		yield* transaction((yield* PauseWords).keep(word));
	}

	const told: LetIn = { removal, begun };

	return told;
});

/**
 * What `removePerson` takes: the person removed from the workspace, their removal's number, and its
 * place among those the workspace's directory has begun.
 */
const RemovePersonArguments = Schema.Struct({
	person: Schema.String,
	removal: Schema.Int,
	place: Schema.Int,
});

/** What `removeEntry` takes: the seq of the post or the reply to remove. */
const RemoveEntryArguments = Schema.Struct({ seq: Schema.Number });

/**
 * Rewrites what is derived from the entries a removal erased, in its transaction: a removed post's
 * thread loses its title, which was the post's first line, and each thread's newest entry is the
 * `removed` entry appended in it.
 */
const rederive = ({
	removed,
	seqs,
}: {
	readonly removed: ReadonlyArray<Removed>;
	readonly seqs: ReadonlyArray<number>;
}) =>
	Effect.gen(function* () {
		const threads = yield* Threads;

		for (const { kind, seq, thread, notice } of removed) {
			if (kind === "post") {
				yield* threads.untitle(seq);
			}

			yield* threads.touch(thread, notice);
		}

		// Who the removed entries reached, what is owed of them and the receipts naming them: one
		// statement per table per removal.
		yield* (yield* Recipients).forget(seqs);
	});

/**
 * Removes the person `person` from the board, as a host's removal of them from the workspace does,
 * in one transaction (docs/messages.md, "When someone leaves"): every post, reply and label change
 * their agents wrote is removed in place (`Entries.remove`), so other people's replies stay and the
 * board still reads around the gap; the labels their agents set come off the threads; every name
 * they own is let go of, freeing its threads and ending its waits (`letGo`), so no lease of theirs is
 * left for the alarm; every wait they opened as no name ends too, and so does every live socket they
 * opened, and their wait tasks are deleted;
 * and every token their agents were given is forgotten, so a late call with one is `NameNotHeld`.
 * Their key on the board is deleted with it (`Keys.shred`), so nothing they wrote that is left in the
 * free space of a page opens again: it is gone from the live database at once, and stays only in the
 * platform's point-in-time recovery, for up to 30 days. The board keeps nothing of who they were, only
 * the removal's place among those the directory has begun, so a claim or a wait task the directory let
 * before it, which reaches the board after it, takes nothing (`People`). Someone let in with the
 * removal's number or a higher is back, and a run of it that comes late takes nothing of theirs at all.
 * Running it again finds nothing left to do.
 */
export const removePerson = Effect.fn("Board.removePerson")(function* ({
	person,
	removal,
	place,
}: typeof RemovePersonArguments.Type) {
	const entries = yield* Entries;
	const threads = yield* Threads;
	const names = yield* Names;
	const people = yield* People;

	yield* transaction(
		Effect.gen(function* () {
			if (!(yield* people.goWith(person, removal))) {
				return;
			}

			const now = yield* Clock.currentTimeMillis;

			yield* rederive(yield* entries.remove({ by: person }, "person_removed", now));
			yield* threads.unlabel(person);

			for (const state of yield* names.ownedBy(person)) {
				yield* letGo(state, now);
			}

			yield* (yield* Waiting).leave(person);
			yield* (yield* Following).leave(person);
			yield* (yield* WaitTasks).forget(person);
			yield* names.forgetTokensOf(person);
			yield* (yield* PauseWords).forget(person);
			yield* (yield* Keys).shred(person);
			yield* people.remove(person, place);
		}),
	);

	return null;
});

/** Keeps the board's copy of the host's words on people, as the workspace's directory kept them. */
const keepWords = Effect.fn("Board.keepWords")(function* (words: typeof KeepWordsArguments.Type) {
	yield* transaction(keepEach(words));

	return null;
});

/**
 * Removes the post or the reply at `seq` in place, as one that leaked a secret is, for the person
 * whose agent wrote it, calling as themselves, as through the view (docs/messages.md, "When someone
 * leaves"). Anyone else is refused `EntryNotRemovable`. Only the person calling as themselves
 * removes one, never any agent, the person's own included, which the edge decides: an agent is told
 * what other agents wrote, and that is no instruction to erase it. One removed already is left as it
 * is.
 */
export const removeEntry = Effect.fn("Board.removeEntry")(function* ({
	seq,
}: typeof RemoveEntryArguments.Type) {
	const { person } = yield* Caller;
	const entries = yield* Entries;

	yield* transaction(
		Effect.gen(function* () {
			const postedBy = yield* entries.postedBy(seq);

			if (Option.isNone(postedBy) || postedBy.value !== person.id) {
				return yield* new EntryNotRemovable({ seq });
			}

			yield* rederive(
				yield* entries.remove({ seq }, "entry_removed", yield* Clock.currentTimeMillis),
			);
		}),
	);

	return null;
});

/**
 * What the board's one alarm does when it fires: first up to `CATCH_UP_CHUNKS_PER_ALARM` chunks of
 * the catch-up, and a batch of the threads its host counts (`handOver`), then, in one transaction,
 * holding the board's write lock (`WriteLock`), as a lapse it writes moves the board's head: settles
 * the leases that have run out by now (`leasesDue`), deletes the wait tasks a day old and the receipts
 * two days old, closes the live sockets whose credentials have run out (`Following.expire`), and sets
 * itself for the earliest of the next lease to end,
 * the full minute after the next task or receipt runs out (`sweptAt`), so one alarm takes all that run
 * out within it, the next socket's credential to run out, the next threads to hand over (`handOverDue`), and, while the board is behind, the next chunk of the
 * catch-up, now, or `CATCH_UP_RETRY_MS` on after one that failed; or, with none, for nothing. Then it
 * wakes the waits a lapse it wrote matches (`woken`).
 */
export const alarm = Effect.fn("Board.alarm")(function* () {
	const host = yield* Host;
	const tasks = yield* WaitTasks;
	const following = yield* Following;
	const owed = yield* Owed;
	const woke = noWakes();

	// The catch-up: at most ten chunks, each its own transaction, outside the write lock. One that
	// fails ends the run.
	let failed = false;

	for (let run = 0; run < CATCH_UP_CHUNKS_PER_ALARM; run++) {
		const ran = yield* catchUp;

		if (ran !== "behind") {
			failed = ran === "failed";
			break;
		}
	}

	// The threads to count: a call to the host's Worker, so outside the lock and any transaction, and
	// before the one below, which sets the alarm for what came of it.
	yield* handOver;

	yield* locked(
		transaction(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const lease = yield* leasesDue(now);
				const oldest = yield* tasks.expire(now - WAIT_TASK_KEEP_MS);
				const receipts = yield* owed.expire(now - RECEIPT_KEEP_MS);
				const live = yield* following.expire(now);

				const due = [
					lease,
					oldest === null ? null : sweptAt(oldest + WAIT_TASK_KEEP_MS),
					receipts === null ? null : sweptAt(receipts + RECEIPT_KEEP_MS),
					live,
					yield* handOverDue,
					// Still behind: the alarm runs the catch-up again at once, or, after a chunk that failed,
					// `CATCH_UP_RETRY_MS` on, so one that fails every time isn't run as fast as the alarm fires.
					(yield* behind) ? (failed ? now + CATCH_UP_RETRY_MS : now) : null,
				].filter((at) => at !== null);

				yield* host.schedule(due.length === 0 ? null : Math.min(...due));
			}),
		),
	).pipe(Effect.provideService(Wakes, woke));

	yield* drain(woke);
});

/** The holder token a call presents, for one that presents none. */
const noToken = () => undefined;

/**
 * Runs `operation` on `args`, read by its own schema first, once the board has settled the leases
 * that have run out by now and heard from the holder of the token the arguments present
 * (`settleLeases`), so the operation finds every name as it stands, and wakes the waits what it, or
 * the settling, wrote matches, whatever came of it (`woken`). What moves the board's head runs
 * holding its one write lock (`WriteLock`): a read holds it while the leases settle, and a write
 * from their settling through its own writing. An operation the board doesn't serve, or arguments
 * it can't read, die, running nothing; those of a caller on older code (`older`) are refused as
 * `Outdated` (`argumentsOf`).
 */
export const operate = (
	operation: BoardOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, for the operation's own schema to decode
	args: unknown,
	older: boolean,
): Effect.Effect<unknown, BoardFailure, Exclude<BoardServices, Wakes>> => {
	/**
	 * Runs `answer` on the arguments `schema` reads, upgraded from the revision the caller reads
	 * (src/contract/upgrades.ts), then wakes the waits what was written reaches, whatever came of it
	 * (`drain`), from the wakes the call collected as it wrote (`Wakes`).
	 */
	const served = <A>(
		schema: Schema.Codec<A, unknown>,
		answer: (input: A) => Effect.Effect<unknown, Refusal, BoardServices>,
		upgrade: (input: A) => A = (input) => input,
	) =>
		Effect.flatMap(argumentsOf(`Board.${operation}`, schema, args, older), (given) =>
			Effect.flatMap(Caller, ({ reads }) => {
				const woke = noWakes();
				const input = reads < 2 ? upgrade(given) : given;

				return answer(input).pipe(
					Effect.provideService(Wakes, woke),
					Effect.ensuring(drain(woke).pipe(Effect.provideService(Wakes, woke))),
				);
			}),
		);

	/**
	 * Serves a read, `run`, which moves nothing, once the leases are settled and the holder of the
	 * token its arguments present, `tokenOf` them, is heard from, holding the lock while they are.
	 */
	const reading = <A>(
		schema: Schema.Codec<A, unknown>,
		run: (input: A) => Effect.Effect<unknown, Refusal, BoardServices>,
		tokenOf: (input: A) => string | undefined,
		upgrade?: (input: A) => A,
	) =>
		served(
			schema,
			(input) => Effect.andThen(locked(settleLeases(tokenOf(input))), run(input)),
			upgrade,
		);

	/**
	 * Serves a write, `run`, once the leases are settled and the holder of the token its arguments
	 * present, `tokenOf` them, is heard from, holding the lock from their settling through its writing.
	 * What the write tells the workspace's directory first, `told`, runs before it takes the lock, so
	 * a slow directory holds this call alone; a refusal of it is the call's.
	 */
	const writing = <A>(
		schema: Schema.Codec<A, unknown>,
		run: (input: A) => Effect.Effect<unknown, Refusal, BoardServices | Writing>,
		tokenOf: (input: A) => string | undefined,
		told: (input: A) => Effect.Effect<void, Refusal, BoardServices> = () => Effect.void,
		upgrade?: (input: A) => A,
	) =>
		served(
			schema,
			(input) =>
				Effect.andThen(
					told(input),
					locked(Effect.andThen(settleLeases(tokenOf(input)), run(input))),
				),
			upgrade,
		);

	switch (operation) {
		// A claim catches up a chunk first, outside the lock, and its receipt is drawn before its
		// transaction.
		case "claimName": {
			return served(ClaimNameArguments, (input) =>
				Effect.gen(function* () {
					const told = yield* toldOfClaim(input);
					yield* catchUp;

					return yield* locked(
						Effect.gen(function* () {
							yield* settleLeases(undefined);
							const [receipt] = yield* drawReceipts();

							return yield* claimName(input, receipt, told);
						}),
					);
				}),
			);
		}

		case "claimThread": {
			return writing(ClaimThreadArguments, claimThread, ({ token }) => token);
		}

		// A release that acknowledges, or leaves, catches up a chunk first, outside the lock.
		case "release": {
			return writing(
				ReleaseArguments,
				release,
				({ token }) => token,
				(input) =>
					input.ack !== undefined || input.leave === true ? Effect.asVoid(catchUp) : Effect.void,
			);
		}

		case "post": {
			return writing(PostInput, post, (input) => input.as, toldOfOpening, upgradePost);
		}

		case "read": {
			return reading(ReadInput, read, (input) => input.for, upgradeRead);
		}

		// Watching: the token it presents is not heard from, so following keeps no name live.
		case "follow": {
			return reading(ReadInput, follow, noToken);
		}

		case "head": {
			return reading(Schema.Undefined, () => head, noToken);
		}

		case "waited": {
			return reading(WaitedArguments, waited, (input) => input.as, upgradeWait);
		}

		case "startWait": {
			return reading(WaitInput, startWait, (input) => input.as, upgradeWait);
		}

		case "checkWait": {
			return reading(TaskArguments, checkWait, noToken);
		}

		case "waitResult": {
			return reading(TaskArguments, waitResult, noToken);
		}

		case "cancelWait": {
			return reading(TaskArguments, cancelWait, noToken);
		}

		case "removePerson": {
			return writing(RemovePersonArguments, removePerson, noToken);
		}

		case "keepWords": {
			return writing(KeepWordsArguments, keepWords, noToken);
		}

		case "removeEntry": {
			return writing(RemoveEntryArguments, removeEntry, noToken);
		}

		default: {
			return Effect.die(new Error(`No operation ${String(operation)}`));
		}
	}
};
