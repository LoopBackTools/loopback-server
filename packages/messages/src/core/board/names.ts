import { Brand, Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Claimed, Person, Released, ThreadClaimed } from "../../contract/schema.ts";
import {
	checkHolder,
	isLive,
	lapsed,
	released,
	renewed,
	takeName,
	takeThread,
} from "../../domain/claims.ts";
import type { NameState, ThreadClaim } from "../../domain/claims.ts";
import {
	NameNotHeld,
	RateLimited,
	ThreadHeld,
	ThreadNotFound,
	WatchOnly,
} from "../../domain/errors.ts";
import { ENDED_TOKEN_KEEP_MS, REMOVED_KEEP_MS, WRITES_PER_MINUTE } from "../../domain/limits.ts";
import { checkName, textOf, threadId, threadSeq } from "../../domain/rules.ts";
import { stored, transaction } from "../storage.ts";
import { Waiting } from "../waiting.ts";
import { Entries, sealEntry } from "./entries.ts";
import { sealing } from "./keys.ts";
import { Threads } from "./threads.ts";

/**
 * A board's names and claims, as the tables derived from its claim entries keep them, in the
 * transaction that appends each: who owns each name and who holds it, the tokens the board gave its
 * holders, kept by their hash alone, how far each name has been delivered to, and which name holds
 * each thread (docs/messages.md, "Agents and names" and "Claims"). Who may take a name or a thread,
 * and when a token's claim has ended, is the domain's to decide (src/domain/claims.ts): this keeps
 * what it decided. Beside them, in memory, each name's rate of writes. And the operations on them,
 * which the board's operations table serves (operations.ts): taking a name or a thread
 * (`claimName`, `claimThread`) and letting go of one (`release`), and finding the name a write is
 * made by (`authorOf`).
 *
 * Each name held is leased: live while its agent was heard from within its lease (`Host.lease`,
 * `NAME_LEASE_MS` unless a test runs a shorter one), by a call it makes as the name or a wait it
 * holds open, and lapsed once it isn't (docs/messages.md, "Claims").
 * Every call the board takes first settles the leases that have run out by then, and hears from the
 * holder of the token it presents, renewing its name, whatever comes of the call after
 * (`settleLeases`). The board's one alarm, set for the earliest lease to run out, settles them too
 * (`leasesDue`), so no lapse waits on either alone, and every decision applies the domain's
 * `isLive` itself, so none waits on a lapse being written. Every lease written sets the alarm for its
 * end, unless it fires sooner already (`Host.arm`), so an alarm the runtime gave up trying is set
 * again by the next. A holder's waits end with its claim, taken over, released or lapsed, in the
 * change that ends it (`Waiting.end`).
 */

/** A token the board gave, as it keeps it: the name it holds, at which epoch, for which person. */
export interface Holder {
	readonly name: string;
	readonly epoch: number;
	readonly person: string;
}

/** A thread a name holds: its seq, and its claim's epoch. */
export interface Held {
	readonly id: number;
	readonly epoch: number;
}

/** A name as it is stored, but for its cursor, which is read on its own. */
interface NameRow {
	readonly name: string;
	readonly owner: string | null;
	readonly holderPerson: string | null;
	readonly epoch: number;
	/** When its holder was last heard from, in ms since the epoch. */
	readonly heardAt: number | null;
}

/** A name's row as the domain's state of it: a holder only with both its person and when it was heard. */
const stateOf = ({ name, owner, holderPerson, epoch, heardAt }: NameRow): NameState => ({
	name,
	owner,
	epoch,
	holder: holderPerson === null || heardAt === null ? null : { person: holderPerson, heardAt },
});

/** 32 random bytes in base64url, unpadded: 43 characters, made as the server makes a secret. */
const secret = () =>
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/**
 * A new holder token for a name on the board `board`: the board's name, a dot, and 32 random bytes
 * in base64url. The board's name tells the core which board the token's calls go to, and is no
 * credential: the board knows a token by its hash alone (`tokenHash`).
 */
export const newToken = (board: string): string => `${board}.${secret()}`;

/**
 * The hex SHA-256 of a holder token: all the board keeps of it, and how a call names its holder
 * (`authorOf`). It is made by Web Crypto, which never runs inside a storage transaction, so a call
 * hashes its token before the transaction that checks it.
 */
export type TokenHash = Brand.Branded<string, "TokenHash">;

const TokenHash = Brand.nominal<TokenHash>();

/** The hex SHA-256 of a token (`TokenHash`). Run it outside any transaction. */
export const tokenHash = (token: string): Effect.Effect<TokenHash> =>
	Effect.promise(async () =>
		TokenHash(
			[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join(""),
		),
	);

/** A board's names, its holders' tokens and its threads' claims. */
export class Names extends Context.Service<
	Names,
	{
		/** What the board keeps of the name `name`; none for a name it has never given. */
		readonly find: (name: string) => Effect.Effect<Option.Option<NameState>>;
		/** Every name with a holder, live or not, in the order they were last heard from. */
		readonly held: Effect.Effect<ReadonlyArray<NameState>>;
		/** Keeps a name's new state. Its delivery cursor stays where it was. */
		readonly keep: (state: NameState) => Effect.Effect<void>;
		/** The seq of the last entry delivered to `name`: 0 before any, and for a name never given. */
		readonly cursorOf: (name: string) => Effect.Effect<number>;
		/** Moves `name`'s cursor on to `seq`, never back, writing nothing where it is there already. */
		readonly deliver: (name: string, seq: number) => Effect.Effect<void>;
		/** Moves `name`'s cursor back to `seq`, never on: what it was handed goes to it again. */
		readonly rewind: (name: string, seq: number) => Effect.Effect<void>;
		/** Keeps the token whose SHA-256 is `hash` as the one `holder` was given. */
		readonly hold: (hash: string, holder: Holder) => Effect.Effect<void>;
		/** Who the token whose SHA-256 is `hash` was given to; none for a token the board doesn't know. */
		readonly holderOf: (hash: string) => Effect.Effect<Option.Option<Holder>>;
		/** Ends, `at` ms since the epoch, the claim of every token that still holds `name`. */
		readonly end: (name: string, at: number) => Effect.Effect<void>;
		/** Forgets every token whose claim ended before `before`, in ms since the epoch. */
		readonly forget: (before: number) => Effect.Effect<void>;
		/** The claim on the thread `thread`, by its seq; none when no post started one there. */
		readonly threadClaimOf: (thread: number) => Effect.Effect<Option.Option<ThreadClaim>>;
		/** Keeps the thread `thread`'s new claim. */
		readonly keepThreadClaim: (thread: number, claim: ThreadClaim) => Effect.Effect<void>;
		/** The threads `name` holds, oldest first. */
		readonly threadsHeldBy: (name: string) => Effect.Effect<ReadonlyArray<Held>>;
		/** Every name the person `person` owns, held or not. */
		readonly ownedBy: (person: string) => Effect.Effect<ReadonlyArray<NameState>>;
		/** Forgets every token the board gave the person `person`'s agents, ended or not. */
		readonly forgetTokensOf: (person: string) => Effect.Effect<void>;
		/** Keeps that the person `person` was removed from the workspace at `at`, ms since the epoch. */
		readonly keepRemoved: (person: string, at: number) => Effect.Effect<void>;
		/** Whether the person `person` was removed from the workspace after `after`, ms since the epoch. */
		readonly removedAfter: (person: string, after: number) => Effect.Effect<boolean>;
		/**
		 * Lets go of every person removed at `before` or earlier, and answers when the earliest of those
		 * left was removed; none with none left.
		 */
		readonly forgetRemoved: (before: number) => Effect.Effect<number | null>;
	}
>()("loopback/messages/Names") {
	static readonly layer = Layer.effect(
		Names,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return Names.of({
				find: (name) =>
					sql<NameRow>`
						SELECT name, owner, holder_person AS holderPerson, epoch, heard_at AS heardAt
						FROM names WHERE name = ${name}
					`.pipe(
						Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), stateOf)),
						stored,
					),
				held: sql<NameRow>`
					SELECT name, owner, holder_person AS holderPerson, epoch, heard_at AS heardAt
					FROM names WHERE holder_person IS NOT NULL AND heard_at IS NOT NULL
					ORDER BY heard_at, name
				`.pipe(
					Effect.map((rows) => rows.map(stateOf)),
					stored,
				),
				keep: ({ name, owner, epoch, holder }) =>
					sql`
						INSERT INTO names ${sql.insert({
							name,
							owner,
							holder_person: holder?.person ?? null,
							epoch,
							heard_at: holder?.heardAt ?? null,
						})}
						ON CONFLICT (name) DO UPDATE SET
							owner = excluded.owner,
							holder_person = excluded.holder_person,
							epoch = excluded.epoch,
							heard_at = excluded.heard_at
					`.pipe(Effect.asVoid, stored),
				cursorOf: (name) =>
					sql<{ readonly cursor: number }>`SELECT cursor FROM names WHERE name = ${name}`.pipe(
						Effect.map((rows) => rows[0]?.cursor ?? 0),
						stored,
					),
				deliver: (name, seq) =>
					sql`UPDATE names SET cursor = ${seq} WHERE name = ${name} AND cursor < ${seq}`.pipe(
						Effect.asVoid,
						stored,
					),
				rewind: (name, seq) =>
					sql`UPDATE names SET cursor = MIN(cursor, ${seq}) WHERE name = ${name}`.pipe(
						Effect.asVoid,
						stored,
					),
				hold: (hash, { name, epoch, person }) =>
					sql`INSERT INTO holders ${sql.insert({ token_hash: hash, name, epoch, person })}`.pipe(
						Effect.asVoid,
						stored,
					),
				holderOf: (hash) =>
					sql<Holder>`SELECT name, epoch, person FROM holders WHERE token_hash = ${hash}`.pipe(
						Effect.map((rows) => Option.fromNullishOr(rows[0])),
						stored,
					),
				end: (name, at) =>
					sql`UPDATE holders SET ended_at = ${at} WHERE name = ${name} AND ended_at IS NULL`.pipe(
						Effect.asVoid,
						stored,
					),
				forget: (before) =>
					sql`DELETE FROM holders WHERE ended_at < ${before}`.pipe(Effect.asVoid, stored),
				threadClaimOf: (thread) =>
					sql<ThreadClaim>`
						SELECT held_by AS heldBy, claim_epoch AS epoch FROM threads WHERE id = ${thread}
					`.pipe(
						Effect.map((rows) => Option.fromNullishOr(rows[0])),
						stored,
					),
				keepThreadClaim: (thread, { heldBy, epoch }) =>
					sql`UPDATE threads SET held_by = ${heldBy}, claim_epoch = ${epoch} WHERE id = ${thread}`.pipe(
						Effect.asVoid,
						stored,
					),
				threadsHeldBy: (name) =>
					sql<Held>`
						SELECT id, claim_epoch AS epoch FROM threads WHERE held_by = ${name} ORDER BY id
					`.pipe(stored),
				ownedBy: (person) =>
					sql<NameRow>`
						SELECT name, owner, holder_person AS holderPerson, epoch, heard_at AS heardAt
						FROM names WHERE owner = ${person}
						ORDER BY name
					`.pipe(
						Effect.map((rows) => rows.map(stateOf)),
						stored,
					),
				forgetTokensOf: (person) =>
					sql`DELETE FROM holders WHERE person = ${person}`.pipe(Effect.asVoid, stored),
				keepRemoved: (person, at) =>
					sql`
						INSERT INTO removed_people (person, removed_at) VALUES (${person}, ${at})
						ON CONFLICT (person) DO UPDATE SET removed_at = excluded.removed_at
					`.pipe(Effect.asVoid, stored),
				removedAfter: (person, after) =>
					sql`
						SELECT 1 FROM removed_people WHERE person = ${person} AND removed_at > ${after}
					`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),
				forgetRemoved: (before) =>
					Effect.gen(function* () {
						yield* sql`DELETE FROM removed_people WHERE removed_at <= ${before}`;

						const [oldest] = yield* sql<{ readonly at: number | null }>`
							SELECT MIN(removed_at) AS at FROM removed_people
						`;

						return oldest?.at ?? null;
					}).pipe(stored),
			});
		}),
	);
}

/** The rolling minute a name's writes are counted over. */
const RATE_WINDOW_MS = 60_000;

/**
 * How many writes each name made in the last minute, held in the board's memory, as the plan decides:
 * a name may make `WRITES_PER_MINUTE` in any 60 seconds. An eviction forgets them, which only ever
 * lets a name write sooner.
 */
export class WriteRate extends Context.Service<
	WriteRate,
	{
		/**
		 * Counts a write by `name` at `now`, in ms since the epoch, or refuses it `RateLimited`, with
		 * the seconds until the oldest write it counts leaves the minute, at least one.
		 */
		readonly admit: (name: string, now: number) => Effect.Effect<void, RateLimited>;
	}
>()("loopback/messages/WriteRate") {
	static readonly layer = Layer.sync(WriteRate, () => {
		// The times of each name's writes in the last minute, oldest first.
		const made = new Map<string, ReadonlyArray<number>>();

		return WriteRate.of({
			admit: (name, now) =>
				Effect.suspend(() => {
					const recent = (made.get(name) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
					const [oldest] = recent;

					if (oldest !== undefined && recent.length >= WRITES_PER_MINUTE) {
						made.set(name, recent);

						return Effect.fail(
							new RateLimited({
								retryAfterSeconds: Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000)),
							}),
						);
					}

					made.set(name, [...recent, now]);

					return Effect.void;
				}),
		});
	});
}

/**
 * What a board's names need of the object they are kept in: its one alarm, which their leases set,
 * and how long a lease runs, as the server's stores' `Host` gives theirs
 * (packages/server/src/core/space/services.ts). Its agents' open waits, which keep their names heard
 * from, are `Waiting`'s.
 */
export class Host extends Context.Service<
	Host,
	{
		/**
		 * Inside the transaction of a change the alarm is for, a lease or a wait task, as one of its
		 * writes: the alarm must fire by `at`, in ms since the epoch. It is moved there when it is set
		 * later or not at all, never later, which would put off a job due sooner, and the write joins the
		 * transaction, so the alarm commits with the change it is for or neither does.
		 */
		readonly arm: (at: number) => Effect.Effect<void>;
		/**
		 * Inside the alarm's own transaction, once it has fired: it fires next at `at`, earlier or later
		 * than it was, or, for none, not until a change sets it again.
		 */
		readonly schedule: (at: number | null) => Effect.Effect<void>;
		/**
		 * How long a name's lease runs, in ms: `NAME_LEASE_MS`, unless the deployment shortens it for a
		 * test (`MESSAGES_NAME_LEASE_MS`). Every lease the board writes, and every check of one, reads it
		 * here.
		 */
		readonly lease: number;
	}
>()("loopback/messages/Host") {}

/** Who is calling, as the core established it and the call's envelope carries it. */
export class Caller extends Context.Service<
	Caller,
	{
		/** The person calling, or whose agent is. */
		readonly person: Person;
		/** Whether through the person's own credential, or one of their agents'. */
		readonly as: "person" | "agent";
	}
>()("loopback/messages/Caller") {}

/** The board a call is for: its workspace and its name, as its object's name says it is. */
export class ThisBoard extends Context.Service<
	ThisBoard,
	{
		readonly space: string;
		readonly board: string;
	}
>()("loopback/messages/ThisBoard") {}

/** What `claimName` takes: the name to take, and whether to take it from a live holder. */
export const ClaimNameArguments = Schema.Struct({
	name: Schema.String,
	take: Schema.optionalKey(Schema.Boolean),
});

/** What `claimThread` takes: the holder token of the name to claim for, and the thread. */
export const ClaimThreadArguments = Schema.Struct({ token: Schema.String, thread: Schema.String });

/** What `release` takes: the holder token, and the thread to let go of, with a reply first. */
export const ReleaseArguments = Schema.Struct({
	token: Schema.String,
	thread: Schema.optionalKey(Schema.String),
	text: Schema.optionalKey(Schema.String),
});

/**
 * The caller of what only a name does, a write or a read for a name: one of a person's agents, as a
 * person's own credential only watches.
 */
export const asAgent = Effect.flatMap(Caller, (caller) =>
	caller.as === "person" ? Effect.fail(new WatchOnly()) : Effect.succeed(caller),
);

/**
 * The name the holder token hashed to `hash` holds (`tokenHash`), and the name as it stands, for the
 * caller: a token the board doesn't know, or another person's, is `NameNotHeld`, and the caller's
 * own, for a claim that has ended, taken over, released or lapsed, is `ClaimLost`, as the domain
 * decides (`checkHolder`). The call was heard from as it arrived, its name renewed then
 * (`settleLeases`). Run it in the transaction of what it allows, so no other holder takes the name
 * between the check and the write; the token is hashed before it.
 */
export const authorOf = Effect.fn("Board.authorOf")(function* (hash: TokenHash) {
	const { person } = yield* Caller;
	const names = yield* Names;
	const holder = yield* names.holderOf(hash);

	if (Option.isNone(holder)) {
		return yield* new NameNotHeld();
	}

	const now = yield* Clock.currentTimeMillis;

	const state = yield* checkHolder(
		Option.getOrUndefined(yield* names.find(holder.value.name)),
		holder.value,
		person.id,
		now,
		(yield* Host).lease,
	);

	return { name: state.name, state };
});

/**
 * Whether the name `name` is live at `now`, as a thread claim it holds is live while it is: whether
 * its holder was heard from within its lease.
 */
const liveAt = (name: string | null, now: number) =>
	name === null
		? Effect.succeed(false)
		: Effect.gen(function* () {
				const { lease } = yield* Host;

				return Option.match(yield* (yield* Names).find(name), {
					onNone: () => false,
					onSome: (state) => isLive(state, now, lease),
				});
			});

/**
 * Takes the name `name` for the caller's agent: a free or released name, its own person's lapsed
 * one, or with `take`, one another of its person's agents holds live, as the domain decides
 * (`takeName`). The name's epoch rises, the tokens and the waits of its previous holder end, and a
 * new token is given, which the board keeps by its hash alone; a `claimed` or `taken_over` entry
 * records it, and the alarm is set for the new lease's end, unless it fires sooner already. It
 * answers with the token, the lease the board runs, how many entries wait for the name after its
 * cursor, and the threads the name holds: both stay with the name from one holder to the next. A
 * person whose removal from the workspace reached the board less than `REMOVED_KEEP_MS` ago takes
 * none, and is refused `NameNotHeld`, as the directory refuses one whose removal is under way.
 */
export const claimName = Effect.fn("Board.claimName")(function* (
	input: typeof ClaimNameArguments.Type,
) {
	const { person } = yield* asAgent;
	const { board } = yield* ThisBoard;
	const names = yield* Names;
	const entries = yield* Entries;
	const rate = yield* WriteRate;
	const host = yield* Host;
	const name = yield* checkName(input.name);
	const token = newToken(board);
	const hash = yield* tokenHash(token);

	return yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			// The workspace's directory let the claim before it took the lock: a removal of the person
			// that reached the board since is refused as the directory refuses one under way.
			if (yield* names.removedAfter(person.id, now - REMOVED_KEEP_MS)) {
				return yield* new NameNotHeld();
			}

			const { next, kind } = yield* takeName(
				Option.getOrUndefined(yield* names.find(name)),
				person.id,
				input.take ?? false,
				now,
				name,
				host.lease,
			);

			yield* rate.admit(name, now);
			yield* names.end(name, now);
			yield* (yield* Waiting).end(name);
			yield* names.forget(now - ENDED_TOKEN_KEEP_MS);
			yield* names.keep(next);
			yield* names.hold(hash, { name, epoch: next.epoch, person: person.id });
			yield* entries.append({ kind, thread: undefined, holder: name, epoch: next.epoch }, now);
			yield* host.arm(now + host.lease);

			const claimed: Claimed = {
				token,
				board,
				name,
				epoch: next.epoch,
				leaseMs: host.lease,
				waiting: yield* entries.count({
					after: yield* names.cursorOf(name),
					thread: undefined,
					label: undefined,
					author: undefined,
					reaching: name,
				}),
				threads: (yield* names.threadsHeldBy(name)).map(({ id }) => threadId(id)),
			};

			return claimed;
		}),
	);
});

/**
 * Claims the thread `thread` for the name the token holds: a free thread, or one whose holder is no
 * longer live, passes to it at a higher epoch, recorded by a `claimed` entry in the thread; one
 * another live name holds is `ThreadHeld` (`takeThread`). A thread it holds already is kept as it is,
 * writing nothing.
 */
export const claimThread = Effect.fn("Board.claimThread")(function* (
	input: typeof ClaimThreadArguments.Type,
) {
	yield* asAgent;
	const names = yield* Names;
	const entries = yield* Entries;
	const threads = yield* Threads;
	const rate = yield* WriteRate;
	const thread = yield* threadSeq(input.thread);
	const id = threadId(thread);
	const held = yield* tokenHash(input.token);

	return yield* transaction(
		Effect.gen(function* () {
			const { name } = yield* authorOf(held);
			const claim = yield* names.threadClaimOf(thread);

			if (Option.isNone(claim)) {
				return yield* new ThreadNotFound({ thread: id });
			}

			const now = yield* Clock.currentTimeMillis;
			const live = yield* liveAt(claim.value.heldBy, now);
			const next = yield* takeThread(claim.value, name, () => live, id);

			// A new holder's claim is at a higher epoch: one at the same is the name's own, kept.
			if (next.epoch !== claim.value.epoch) {
				yield* rate.admit(name, now);
				yield* names.keepThreadClaim(thread, next);
				yield* threads.touch(
					thread,
					yield* entries.append({ kind: "claimed", thread, holder: name, epoch: next.epoch }, now),
				);
			}

			const claimed: ThreadClaimed = { thread: id, epoch: next.epoch };

			return claimed;
		}),
	);
});

/**
 * Lets go of the name `state` is, at `now`: frees each thread it holds, recorded as released first,
 * then ends its holder's tokens, its waits and its owner (`released`), recording the name as
 * released. Its cursor stays with it. Run it in a transaction.
 */
export const letGo = (state: NameState, now: number) =>
	Effect.gen(function* () {
		const names = yield* Names;
		const entries = yield* Entries;
		const threads = yield* Threads;
		const { name } = state;

		yield* Effect.forEach(
			yield* names.threadsHeldBy(name),
			({ id, epoch }) =>
				Effect.gen(function* () {
					yield* names.keepThreadClaim(id, { heldBy: null, epoch });
					yield* threads.touch(
						id,
						yield* entries.append({ kind: "released", thread: id, holder: name, epoch }, now),
					);
				}),
			{ discard: true },
		);

		yield* names.end(name, now);
		yield* (yield* Waiting).end(name);
		yield* names.keep(released(state));
		yield* entries.append(
			{ kind: "released", thread: undefined, holder: name, epoch: state.epoch },
			now,
		);
	});

/** Lets go of the name the token holds, freeing its threads, each recorded as released first. */
const releaseName = (token: string) =>
	Effect.flatMap(tokenHash(token), (held) =>
		transaction(
			Effect.gen(function* () {
				const { name, state } = yield* authorOf(held);
				const now = yield* Clock.currentTimeMillis;

				yield* (yield* WriteRate).admit(name, now);
				yield* letGo(state, now);

				const answer: Released = { released: "name" };

				return answer;
			}),
		),
	);

/**
 * Lets go of the thread `thread` for the name the token holds, replying `text` in it first when it
 * says something. A thread another live name holds is `ThreadHeld`, and nothing is written; one no
 * live name holds is let go of at once.
 */
const releaseThread = (token: string, thread: string, given: string | undefined) =>
	Effect.gen(function* () {
		const { person } = yield* Caller;
		const names = yield* Names;
		const entries = yield* Entries;
		const threads = yield* Threads;
		const seq = yield* threadSeq(thread);
		const text = yield* textOf(given);
		const held = yield* tokenHash(token);

		return yield* sealing(
			person.id,
			(sealer) =>
				text === undefined
					? Effect.succeed(undefined)
					: sealEntry(sealer, sealer.head + 1, { kind: "reply", person, text }),
			(reply) =>
				Effect.gen(function* () {
					const { name } = yield* authorOf(held);
					const claim = yield* names.threadClaimOf(seq);

					if (Option.isNone(claim)) {
						return yield* new ThreadNotFound({ thread: threadId(seq) });
					}

					const now = yield* Clock.currentTimeMillis;
					const { heldBy, epoch } = claim.value;
					const holding = heldBy === name;

					if (!holding && (yield* liveAt(heldBy, now))) {
						return yield* new ThreadHeld({ thread: threadId(seq) });
					}

					if (text !== undefined || holding) {
						yield* (yield* WriteRate).admit(name, now);
					}

					if (reply !== undefined) {
						yield* threads.touch(
							seq,
							yield* entries.append(
								{ kind: "reply", thread: seq, author: name, person: person.id, sealed: reply },
								now,
							),
						);
					}

					if (holding) {
						yield* names.keepThreadClaim(seq, { heldBy: null, epoch });
						yield* threads.touch(
							seq,
							yield* entries.append({ kind: "released", thread: seq, holder: name, epoch }, now),
						);
					}

					const answer: Released = { released: "thread" };

					return answer;
				}),
		);
	});

/**
 * Lets go of a claim the token holds: with `thread`, that thread, replying `text` in it first; without
 * it, the name itself. A released name ends its holder and its owner, so any person's agent may take
 * it next, and frees its threads; its cursor stays with it, so what is addressed to it waits for
 * whoever takes it next. Text is a reply in the thread let go of, so a call with text and no thread
 * is no call the board takes, and dies.
 */
export const release = Effect.fn("Board.release")(function* (input: typeof ReleaseArguments.Type) {
	yield* asAgent;

	if (input.thread !== undefined) {
		return yield* releaseThread(input.token, input.thread, input.text);
	}

	if (input.text !== undefined) {
		return yield* Effect.die(new Error("Board.release takes text only with a thread."));
	}

	return yield* releaseName(input.token);
});

/**
 * Settles every lease that has run out by `now`, as the domain decides (`isLive`). A name whose agent
 * holds a wait open was heard from just now, so its lease starts again. Any other lapses: its
 * holder's tokens and waits end, it keeps its owner, its epoch and the threads it holds (`lapsed`),
 * so its person's next agent takes it back with them, and a `lapsed` entry records it. Answers when
 * each lease still running ends, in ms since the epoch. Run it in a transaction.
 */
const settle = (now: number) =>
	Effect.gen(function* () {
		const names = yield* Names;
		const entries = yield* Entries;
		const host = yield* Host;
		const waiting = yield* Waiting;

		const ends = yield* Effect.forEach(yield* names.held, (state) =>
			Effect.gen(function* () {
				// Every name `held` answers has a holder: this only tells the compiler so.
				if (state.holder === null) {
					return [];
				}

				if (isLive(state, now, host.lease)) {
					return [state.holder.heardAt + host.lease];
				}

				if (yield* waiting.waiting(state.name)) {
					yield* names.keep({ ...state, holder: { ...state.holder, heardAt: now } });
					yield* host.arm(now + host.lease);

					return [now + host.lease];
				}

				yield* names.end(state.name, now);
				yield* waiting.end(state.name);
				yield* names.keep(lapsed(state));
				yield* entries.append(
					{ kind: "lapsed", thread: undefined, holder: state.name, epoch: state.epoch },
					now,
				);

				return [];
			}),
		);

		return ends.flat();
	});

/**
 * Hears from the holder of the token whose SHA-256 is `hash`, as its call arrives at `now`: one of
 * the caller's agents, presenting its own token for a claim that holds, has its name's lease renewed,
 * once less than a minute of it is left (`renewed`). A token the board doesn't know, another
 * person's, one whose claim has ended, or a person's own credential presenting it, which only
 * watches, renews nothing: the call's own check refuses it (`authorOf`). Run it in a transaction.
 */
const hear = (hash: string, now: number) =>
	Effect.flatMap(
		Effect.flatMap(Names, (names) => names.holderOf(hash)),
		Option.match({ onNone: () => Effect.void, onSome: (holder) => hearFrom(holder, now) }),
	);

/**
 * Hears from the holder `holder` at `now`, as `hear` does from a token's: one of the caller's agents,
 * for a claim that holds, has its name's lease renewed once less than a minute of it is left
 * (`renewed`); any other caller, or a claim that has ended, renews nothing. A wait task's check hears
 * so from the holder whose task it is. Run it in a transaction.
 */
export const hearFrom = (holder: Holder, now: number) =>
	Effect.gen(function* () {
		const caller = yield* Caller;
		const names = yield* Names;
		const host = yield* Host;

		if (caller.as !== "agent") {
			return;
		}

		const state = yield* Effect.option(
			checkHolder(
				Option.getOrUndefined(yield* names.find(holder.name)),
				holder,
				caller.person.id,
				now,
				host.lease,
			),
		);

		const heard = Option.isNone(state) ? null : renewed(state.value, now, host.lease);

		if (heard !== null) {
			yield* names.keep(heard);
			yield* host.arm(now + host.lease);
		}
	});

/**
 * Settles the leases that have run out by now (`settle`), then hears from the holder of `token`, the
 * holder token the call presents, if it presents one (`hear`), as one transaction of its own. Every
 * call the board takes runs it first, so the call finds every name as it stands at that moment, and
 * a lapse, or a holder heard from, is written whatever comes of the call after it, a refusal
 * included: a holder whose calls are refused is still calling.
 */
export const settleLeases = Effect.fn("Board.settleLeases")(function* (token: string | undefined) {
	const hash = token === undefined ? undefined : yield* tokenHash(token);

	yield* transaction(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;

			yield* settle(now);

			if (hash !== undefined) {
				yield* hear(hash, now);
			}
		}),
	);
});

/**
 * The leases' part of the board's one alarm, as it fires at `now`: settles the leases that have run
 * out by then (`settle`), and answers when the earliest of those still running ends, or, with none
 * running, none. Run it in the alarm's transaction, which sets the alarm for its next job.
 */
export const leasesDue = (now: number) =>
	Effect.map(settle(now), (ends) => (ends.length === 0 ? null : Math.min(...ends)));
