import { Clock, Effect, Option, Result, Schema } from "effect";
import type { Posted } from "../../contract/schema.ts";
import { PostInput, ReadInput, WaitInput } from "../../contract/schema.ts";
import {
	CursorAhead,
	EntryNotRemovable,
	NameNotHeld,
	PostEmpty,
	ThreadNotFound,
} from "../../domain/errors.ts";
import type { Refusal } from "../../domain/errors.ts";
import {
	CANCEL_KEEP_MS,
	MAX_READ_PAGE,
	READ_PAGE,
	REMOVED_KEEP_MS,
	WAIT_TASK_KEEP_MS,
} from "../../domain/limits.ts";
import {
	checkAddressees,
	checkLabels,
	checkName,
	textOf,
	threadId,
	threadSeq,
} from "../../domain/rules.ts";
import type { BoardOperation } from "../../rpc.ts";
import { transaction } from "../storage.ts";
import type { Transactions } from "../storage.ts";
import { Waiting } from "../waiting.ts";
import { deliveredUpTo, Entries, WriteLock } from "./entries.ts";
import type { Removed, StoredFound, Writing } from "./entries.ts";
import { CallHandovers, TakeBackArguments, takeBack } from "./handovers.ts";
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
import {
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
import { Caller, Host } from "./names.ts";
import type { ThisBoard, TokenHash } from "./names.ts";
import { Threads } from "./threads.ts";
import {
	cancelWait,
	checkWait,
	startWait,
	TaskArguments,
	waited,
	WaitedArguments,
	waitResult,
	WaitTasks,
	woken,
} from "./waits.ts";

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
 * the board between the directory's answer and the write, so the board keeps who it removed, a
 * while (`REMOVED_KEEP_MS`), and refuses their claims and wait tasks meanwhile.
 */

/** What every operation runs with. */
export type BoardServices =
	| Caller
	| ThisBoard
	| Entries
	| Threads
	| Names
	| WriteRate
	| Host
	| Waiting
	| Following
	| WaitTasks
	| CallHandovers
	| Listing
	| Keys
	| Transactions
	| WriteLock;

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
) =>
	Effect.gen(function* () {
		if (entry === undefined) {
			return Option.none<number>();
		}

		const seq = yield* (yield* Entries).append(
			{ kind: "labels", thread, author, person, sealed: entry },
			at,
		);

		yield* (yield* Threads).label(thread, set, unset, person);

		return Option.some(seq);
	});

/**
 * A post: a new thread, or with `thread`, a reply in one, and either may change the thread's labels,
 * written by the name the holder token `as` holds (`authorOf`). Text that says nothing, blank or
 * white space alone, is no text, for either.
 *
 * - A new thread says something, its first line its title, and is for everyone or for the names in
 *   `to`; one with no text is `PostEmpty`. A board's first post appends `opened` before itself, once
 *   the board has told its directory it opened (`toldOfOpening`). Labels it gives are a change of
 *   their own, recorded after it.
 * - A reply says something, or changes labels alone; one that does neither is `PostEmpty`. Its
 *   labels are recorded after it. A change that changes nothing is written as nothing, and a reply
 *   with no text then answers its thread's newest entry. A reply is in its thread's audience
 *   already, so its `to` is passed over.
 *
 * It answers the post's or the reply's seq, or the label change's when it changed labels alone. What
 * it writes is sealed first, as the board stands, under its person's key (`sealing`).
 */
export const post = Effect.fn("Board.post")(function* (input: PostInput) {
	const { person } = yield* Caller;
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
					);

					yield* threads.start({
						id: seq,
						title: sealed.title,
						startedBy: author,
						person: person.id,
						to,
						lastSeq: Option.getOrElse(labelled, () => seq),
					});

					const posted: Posted = { seq, thread: threadId(seq) };

					return posted;
				}),
		);
	}

	const thread = yield* threadSeq(input.thread);
	const change = input.labels ?? {};

	if (text === undefined && Object.keys(change).length === 0) {
		return yield* new PostEmpty();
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
						: Option.some(
								yield* entries.append(
									{ kind: "reply", thread, author, person: person.id, sealed: sealed.reply },
									at,
								),
							);

				const labelled = yield* relabel(thread, labels, author, person.id, at);
				const newest = Option.orElse(labelled, () => replied);

				if (Option.isSome(newest)) {
					yield* threads.touch(thread, newest.value);
				}

				const posted: Posted = {
					seq: Option.getOrElse(
						Option.orElse(replied, () => labelled),
						() => found.value.lastSeq,
					),
					thread: threadId(thread),
				};

				return posted;
			}),
	);
});

/**
 * The name the holder token hashed to `hash` holds, as a read for it acts as that name (`authorOf`),
 * and the name's cursor: the seq of the last entry delivered to it.
 */
const readerOf = (hash: TokenHash) =>
	Effect.gen(function* () {
		const { name } = yield* authorOf(hash);

		return { name, cursor: yield* (yield* Names).cursorOf(name) };
	});

/**
 * A page of the board's entries after a cursor, oldest first, filtered by thread, by label (`key` or
 * `key=value`) and by author, each narrowing the others, with the threads they are in as they stand,
 * for `read` and `follow`. It holds 100 entries unless `limit` says otherwise, at most 500, and says
 * whether more follow it; a page with more is never short of its limit. A cursor beyond the head is
 * `CursorAhead`, naming the head. A page for a name, `for` its holder token, keeps only what reaches
 * the name (`authorOf`), as the name stands, and the other filters narrow that; it acts as the name,
 * so it is an agent's, which the edge holds it to (`asName` in src/edge/handlers.ts). With no
 * `after`, it starts where `from` says, given the head and the name's cursor, if it is for one. It
 * hands the page to `delivered`, with the cursor it began from, the head it was read up to and the
 * name it was for, if any, before the transaction it is read in ends. A page with more after it that
 * opening leaves with nothing, as a removal landing mid-read does, is read on from its last entry
 * (`readOnAfter`).
 */
const paged = Effect.fn("Board.paged")(function* (
	input: ReadInput,
	from: (head: number, cursor: number | undefined) => number,
	delivered: (
		found: StoredFound,
		after: number,
		head: number,
		reader: { readonly name: string; readonly cursor: number } | undefined,
	) => Effect.Effect<void, never, Names>,
) {
	const entries = yield* Entries;
	const threads = yield* Threads;
	const label = yield* lookedFilterOf(input.label);
	const thread = input.thread === undefined ? undefined : yield* threadSeq(input.thread);
	const limit = Math.min(input.limit ?? READ_PAGE, MAX_READ_PAGE);
	const held = input.for === undefined ? undefined : yield* tokenHash(input.for);
	const keys = yield* Keys;

	/** The page after `begin`, or with none, after where the input says, sealed, in a transaction. */
	const pageAfter = (begin: number | undefined) =>
		transaction(
			Effect.gen(function* () {
				const reader = held === undefined ? undefined : yield* readerOf(held);

				if (thread !== undefined && Option.isNone(yield* threads.find(thread))) {
					return yield* new ThreadNotFound({ thread: threadId(thread) });
				}

				const head = yield* entries.head;
				const after = begin ?? input.after ?? from(head, reader?.cursor);

				if (after > head) {
					return yield* new CursorAhead({ head });
				}

				const found = yield* entries.page(
					{ after, thread, label, author: input.author, reaching: reader?.name },
					limit,
				);

				yield* delivered(found, after, head, reader);

				const page: SealedPage = { found, threads: yield* threads.standing(found.threads), head };

				return page;
			}),
		);

	let begin: number | undefined;

	for (;;) {
		const open = yield* keys.opener;
		const sealed = yield* pageAfter(begin);
		const page = yield* openPage(sealed, open);
		const on = readOnAfter(sealed, page);

		if (on === undefined) {
			return page;
		}

		begin = on;
	}
});

/**
 * A page of the board's entries after the cursor `after`, oldest first, filtered by thread, by label
 * and by author (`paged`). A cursor beyond the head is `CursorAhead`, naming the head, so a reader
 * whose cursor came from before an erasure learns where the board is, rather than reading nothing
 * and missing what is written next.
 *
 * A read for a name, `for` its holder token (`authorOf`), keeps only what reaches the name, and the
 * other filters narrow that. With no `after`, it reads from the name's cursor, the last entry
 * delivered to it; any other read with no `after` reads from the board's start. It moves the cursor
 * on, never back, only when its page ran straight on from the cursor: with no `thread`, `label` or
 * `author`, and from the cursor or before it. It moves it to the last entry it answers when more
 * follow, and otherwise to the head, the page empty or not (`deliveredUpTo`), so an agent that reads
 * on after the head it was answered goes on moving it. Any other read for a name answers its page and
 * leaves the cursor where it was, as a page narrowed by a filter, or begun past the cursor, leaves
 * out entries that reach the name, and nothing addressed to a name is ever skipped
 * (docs/messages.md, "Claims"). It acts as the name, so it is an agent's, as a write is, which the
 * edge holds it to: a person's own credential, which only watches, reads the board without `for`.
 */
export const read = Effect.fn("Board.read")(function* (input: ReadInput) {
	return yield* paged(
		input,
		(_head, cursor) => cursor ?? 0,
		(found, after, head, reader) =>
			Effect.gen(function* () {
				// Delivered only when the page ran straight on from the cursor, so it answered every entry
				// that reaches the name up to where it delivers.
				const straightOn =
					reader !== undefined &&
					after <= reader.cursor &&
					input.thread === undefined &&
					input.label === undefined &&
					input.author === undefined;

				if (straightOn) {
					yield* (yield* Names).deliver(reader.name, deliveredUpTo(found, head));
				}
			}),
	);
});

/**
 * A page of the board's entries for a follower (docs/messages.md, "Following a board over MCP
 * Events"), filtered as a read's is (`paged`), and watching, as a live socket is: it moves no name's
 * cursor, and is served hearing from no name, so it keeps none live. With no `after` it starts at the
 * head, an empty page that names it, as a follower that starts from now does. With `for`, it keeps
 * only what reaches the name, as the name stands now.
 */
export const follow = Effect.fn("Board.follow")(function* (input: ReadInput) {
	return yield* paged(
		input,
		(head) => head,
		() => Effect.void,
	);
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
 * lock, so a slow directory holds this claim alone; a removal that reaches the board after the
 * directory answered refuses the claim under the lock (`claimName`).
 */
const toldOfClaim = Effect.fn("Board.toldOfClaim")(function* (
	input: typeof ClaimNameArguments.Type,
) {
	const { person } = yield* Caller;

	yield* checkName(input.name);

	if (!(yield* (yield* Listing).reached(person.id))) {
		return yield* new NameNotHeld();
	}
});

/** What `removePerson` takes: the person removed from the workspace. */
const RemovePersonArguments = Schema.Struct({ person: Schema.String });

/** What `removeEntry` takes: the seq of the post or the reply to remove. */
const RemoveEntryArguments = Schema.Struct({ seq: Schema.Number });

/**
 * Rewrites what is derived from the entries a removal erased, in its transaction: a removed post's
 * thread loses its title, which was the post's first line, and each thread's newest entry is the
 * `removed` entry appended in it.
 */
const rederive = (removed: ReadonlyArray<Removed>) =>
	Effect.gen(function* () {
		const threads = yield* Threads;

		for (const { kind, seq, thread, notice } of removed) {
			if (kind === "post") {
				yield* threads.untitle(seq);
			}

			yield* threads.touch(thread, notice);
		}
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
 * platform's point-in-time recovery, for up to 30 days. The board keeps that they were removed, and
 * when, for `REMOVED_KEEP_MS`, the alarm set for then, so a claim or a wait task of theirs the
 * directory let before the removal, which reaches the board after it, is refused. Running it again
 * finds nothing left to do, and starts that time again.
 */
export const removePerson = Effect.fn("Board.removePerson")(function* ({
	person,
}: typeof RemovePersonArguments.Type) {
	const entries = yield* Entries;
	const threads = yield* Threads;
	const names = yield* Names;

	yield* transaction(
		Effect.gen(function* () {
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
			yield* (yield* Keys).shred(person);
			yield* names.keepRemoved(person, now);
			yield* (yield* Host).arm(now + REMOVED_KEEP_MS);
		}),
	);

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
 * What the board's one alarm does when it fires, in one transaction, holding the board's write lock
 * (`WriteLock`), as a lapse it writes moves the board's head: settles the leases that have
 * run out by now (`leasesDue`), deletes the wait tasks a day old, lets go of the calls kept for a
 * cancel an hour on (`CallHandovers`), closes the live sockets whose credentials have run out
 * (`Following.expire`), lets go of the people removed `REMOVED_KEEP_MS` ago, and sets itself for the
 * earliest of the next lease to end, the next task to turn a day old, the next call to turn an hour
 * old, the next socket's credential to run out and the next removed person to be let go of, or,
 * with none, for nothing. Then it wakes the waits a lapse it wrote matches (`woken`).
 */
export const alarm = Effect.fn("Board.alarm")(function* () {
	const host = yield* Host;
	const tasks = yield* WaitTasks;
	const handovers = yield* CallHandovers;
	const following = yield* Following;
	const names = yield* Names;
	const before = yield* head;

	yield* locked(
		transaction(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const lease = yield* leasesDue(now);
				const oldest = yield* tasks.expire(now - WAIT_TASK_KEEP_MS);
				const handed = yield* handovers.forget(now - CANCEL_KEEP_MS);
				const live = yield* following.expire(now);
				const removed = yield* names.forgetRemoved(now - REMOVED_KEEP_MS);

				const due = [
					lease,
					oldest === null ? null : oldest + WAIT_TASK_KEEP_MS,
					handed === null ? null : handed + CANCEL_KEEP_MS,
					live,
					removed === null ? null : removed + REMOVED_KEEP_MS,
				].filter((at) => at !== null);

				yield* host.schedule(due.length === 0 ? null : Math.min(...due));
			}),
		),
	);

	yield* woken(before);
});

/**
 * A call's arguments, decoded by its operation's own schema. Arguments that don't decode are a fault
 * in the caller: the operation never runs on them. What failed is said as fixed text, since the
 * arguments hold what an agent wrote.
 */
const argumentsOf = <A>(
	operation: BoardOperation,
	schema: Schema.Codec<A, unknown>,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, and are decoded here by the operation's own schema before anything reads them
	args: unknown,
): Effect.Effect<A> =>
	Result.match(Schema.decodeUnknownResult(schema)(args), {
		onSuccess: Effect.succeed,
		onFailure: () => Effect.die(new Error(`Board.${operation} can't read its arguments.`)),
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
 * it can't read, die, running nothing.
 */
export const operate = (
	operation: BoardOperation,
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a call's arguments cross the binding as they came, for the operation's own schema to decode
	args: unknown,
): Effect.Effect<unknown, Refusal, BoardServices> => {
	/**
	 * Runs `answer` on the arguments `schema` reads, then wakes the waits what was written matches,
	 * whatever came of it (`woken`).
	 */
	const served = <A>(
		schema: Schema.Codec<A, unknown>,
		answer: (input: A) => Effect.Effect<unknown, Refusal, BoardServices>,
	) =>
		Effect.flatMap(argumentsOf(operation, schema, args), (input) =>
			Effect.flatMap(head, (before) => answer(input).pipe(Effect.ensuring(woken(before)))),
		);

	/**
	 * Serves a read, `run`, which moves nothing, once the leases are settled and the holder of the
	 * token its arguments present, `tokenOf` them, is heard from, holding the lock while they are.
	 */
	const reading = <A>(
		schema: Schema.Codec<A, unknown>,
		run: (input: A) => Effect.Effect<unknown, Refusal, BoardServices>,
		tokenOf: (input: A) => string | undefined,
	) => served(schema, (input) => Effect.andThen(locked(settleLeases(tokenOf(input))), run(input)));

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
	) =>
		served(schema, (input) =>
			Effect.andThen(told(input), locked(Effect.andThen(settleLeases(tokenOf(input)), run(input)))),
		);

	switch (operation) {
		case "claimName": {
			return writing(ClaimNameArguments, claimName, noToken, toldOfClaim);
		}

		case "claimThread": {
			return writing(ClaimThreadArguments, claimThread, ({ token }) => token);
		}

		case "release": {
			return writing(ReleaseArguments, release, ({ token }) => token);
		}

		case "post": {
			return writing(PostInput, post, (input) => input.as, toldOfOpening);
		}

		case "read": {
			return reading(ReadInput, read, (input) => input.for);
		}

		// Watching: the token it presents is not heard from, so following keeps no name live.
		case "follow": {
			return reading(ReadInput, follow, noToken);
		}

		case "head": {
			return reading(Schema.Undefined, () => head, noToken);
		}

		case "waited": {
			return reading(WaitedArguments, waited, (input) => input.as);
		}

		case "startWait": {
			return reading(WaitInput, startWait, (input) => input.as);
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

		case "takeBack": {
			return writing(TakeBackArguments, takeBack, noToken);
		}

		case "removePerson": {
			return writing(RemovePersonArguments, removePerson, noToken);
		}

		case "removeEntry": {
			return writing(RemoveEntryArguments, removeEntry, noToken);
		}

		default: {
			return Effect.die(new Error(`No operation ${String(operation)}`));
		}
	}
};
