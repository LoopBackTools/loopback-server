import { describe, expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { Cause, Effect, Exit, Predicate, Result } from "effect";
import type { Page } from "../../src/contract/schema.ts";
import { reaches } from "../../src/domain/delivery.ts";
import {
	ClaimLost,
	CursorAhead,
	NameHeld,
	NameInvalid,
	NameNotHeld,
	NameOwned,
	RateLimited,
	ThreadHeld,
	ThreadNotFound,
	WatchOnly,
} from "../../src/domain/errors.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import {
	ADA,
	agent,
	BO,
	claim,
	claimThread,
	freshBoard,
	head,
	post,
	read,
	release,
	rowsOf,
	stubOf,
	writers,
} from "./board.ts";

/**
 * A name is a claim held by a token: one live agent holds it at a time, the person whose agent took
 * it owns it until it is released, and each new holder's epoch rises, so a token from an earlier one
 * is refused. A thread is claimed for a name by the same rules (docs/messages.md, "Agents and names"
 * and "Claims").
 */

/** When an entry was written, as the contract writes a time. */
const AT = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

/** A holder token on the board every test here uses: its name, a dot, and 32 bytes in base64url. */
const TOKEN = /^auth-migration\.[A-Za-z0-9_-]{43}$/;

const seqs = (page: Page) => page.entries.map(({ seq }) => seq);

/** The numbers from `first` to `last`, both included. */
const range = (first: number, last: number) =>
	Array.from({ length: last - first + 1 }, (_, index) => first + index);

/** The seqs of the entries of `page` that reach `name`, as the domain's delivery decides it. */
const reachingIn = (page: Page, name: string) => {
	const facts = new Map(
		page.threads.map(({ id, startedBy, heldBy, to }) => [
			id,
			{ startedBy, heldBy: heldBy ?? null, to },
		]),
	);

	return page.entries.flatMap((entry) => {
		const thread = "thread" in entry ? facts.get(entry.thread) : undefined;

		return thread !== undefined && reaches(entry, name, thread) ? [entry.seq] : [];
	});
};

/** What a call died of, as the board's answer said it, or why it didn't die. */
const defectOf = <A, E>(exit: Exit.Exit<A, E>) => {
	if (Exit.isSuccess(exit)) {
		throw new Error("The call succeeded.");
	}

	const died = exit.cause.reasons.find(Cause.isDieReason);

	if (died === undefined) {
		throw new Error("The call failed without dying.");
	}

	return died.defect;
};

/** The hex SHA-256 of a token, as the board keeps it. */
const sha256 = (text: string) =>
	Effect.promise(async () =>
		[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join(""),
	);

describe("a board's names and claims", () => {
	it.effect("gives a name and a token, and posts under it", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const claimed = yield* claim(board, "reviewer");

			expect(claimed).toEqual({
				token: expect.stringMatching(TOKEN),
				board: "auth-migration",
				name: "reviewer",
				epoch: 1,
				leaseMs: NAME_LEASE_MS,
				waiting: 0,
				threads: [],
			});

			// The claim is the board's first entry, and the board's first post opens it.
			expect(yield* post(board, { as: claimed.token, text: "Token refresh race" })).toEqual({
				seq: 3,
				thread: "t3",
			});
			expect((yield* read(board)).entries).toEqual([
				{ kind: "claimed", seq: 1, at: AT, key: "name:reviewer", holder: "reviewer", epoch: 1 },
				{ kind: "opened", seq: 2, at: AT },
				{
					kind: "post",
					seq: 3,
					at: AT,
					thread: "t3",
					author: "reviewer",
					person: ADA,
					text: "Token refresh race",
					to: [],
				},
			]);

			// Each holder has a token of its own, and writes as its own name.
			const builder = yield* claim(board, "builder");
			expect(builder.token).toMatch(TOKEN);
			expect(builder.token).not.toBe(claimed.token);
			expect(yield* post(board, { as: builder.token, thread: "t3", text: "On it." })).toEqual({
				seq: 5,
				thread: "t3",
			});
			expect((yield* read(board, { after: 4 })).entries).toMatchObject([
				{ kind: "reply", seq: 5, author: "builder" },
			]);

			// A name that breaks the rule is no name to take.
			for (const name of ["Reviewer", "-reviewer", "a".repeat(65), ""]) {
				expect(yield* Effect.flip(claim(board, name))).toEqual(new NameInvalid());
			}

			expect(yield* head(board)).toBe(5);
		}),
	);

	it.effect("refuses a post with no token, an unknown token, or another person's token", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const token = yield* agent(board, "reviewer");

			// A token for a board of the same name in another workspace: the name in a token is a
			// routing hint, never a credential.
			const elsewhere = yield* agent(freshBoard(), "reviewer");

			for (const as of ["", "reviewer", `auth-migration.${"A".repeat(43)}`, elsewhere]) {
				expect(yield* Effect.flip(post(board, { as, text: "Hello" }))).toEqual(new NameNotHeld());
			}

			// Ada's token, presented by Bo's agent, says nothing of the name, for any write or read.
			const asBo = { ...board, person: BO };
			expect(yield* Effect.flip(post(asBo, { as: token, text: "Hello" }))).toEqual(
				new NameNotHeld(),
			);
			expect(yield* Effect.flip(release(asBo, { token }))).toEqual(new NameNotHeld());
			expect(yield* Effect.flip(read(asBo, { for: token }))).toEqual(new NameNotHeld());

			// Nothing was written but the claim.
			expect(yield* head(board)).toBe(1);
			expect(yield* post(board, { as: token, text: "Hello" })).toEqual({ seq: 3, thread: "t3" });
		}),
	);

	// Review Focus 2: two people's agents claim one free name at the same instant. Exactly one gets a
	// token, the other is told the name is owned, and nothing ends up with two holders.
	it.effect("gives a free name to exactly one of two people claiming at once", () =>
		Effect.gen(function* () {
			for (const _round of range(1, 5)) {
				const board = freshBoard();

				const [ada, bo] = yield* Effect.all(
					[
						Effect.result(claim(board, "reviewer")),
						Effect.result(claim({ ...board, person: BO }, "reviewer")),
					],
					{ concurrency: "unbounded" },
				);

				const outcomes = [ada, bo];
				expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
				expect(
					outcomes.flatMap((outcome) => (Result.isFailure(outcome) ? [outcome.failure] : [])),
				).toEqual([new NameOwned({ name: "reviewer" })]);

				const winner = Result.isSuccess(ada) ? ADA : BO;
				expect(yield* rowsOf(board, "names")).toEqual([
					{
						name: "reviewer",
						owner: winner.id,
						holder_person: winner.id,
						epoch: 1,
						heard_at: expect.any(Number),
						cursor: 0,
					},
				]);
				expect(yield* rowsOf(board, "holders")).toEqual([
					{
						token_hash: expect.any(String),
						name: "reviewer",
						epoch: 1,
						person: winner.id,
						ended_at: null,
					},
				]);
				expect((yield* read(board)).entries).toEqual([
					{ kind: "claimed", seq: 1, at: AT, key: "name:reviewer", holder: "reviewer", epoch: 1 },
				]);
			}
		}),
	);

	it.effect("takes over a live name for the same person, fencing the old token", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const first = yield* claim(board, "reviewer");

			// Another of Ada's agents is refused a live name, unless it takes it over.
			expect(yield* Effect.flip(claim(board, "reviewer"))).toEqual(
				new NameHeld({ name: "reviewer" }),
			);
			// Another person's agent is refused it whether or not it takes.
			expect(yield* Effect.flip(claim({ ...board, person: BO }, "reviewer", true))).toEqual(
				new NameOwned({ name: "reviewer" }),
			);

			const second = yield* claim(board, "reviewer", true);
			expect(second).toEqual({
				token: expect.stringMatching(TOKEN),
				board: "auth-migration",
				name: "reviewer",
				epoch: 2,
				leaseMs: NAME_LEASE_MS,
				waiting: 0,
				threads: [],
			});
			expect(second.token).not.toBe(first.token);

			// The old token is fenced: every write and every read for the name under it is refused.
			const lost = new ClaimLost({ name: "reviewer" });
			expect(yield* Effect.flip(post(board, { as: first.token, text: "Late" }))).toEqual(lost);
			expect(yield* Effect.flip(read(board, { for: first.token }))).toEqual(lost);
			expect(yield* Effect.flip(release(board, { token: first.token }))).toEqual(lost);

			// The new one writes.
			const { thread } = yield* post(board, { as: second.token, text: "Taken over" });
			expect(yield* Effect.flip(claimThread(board, first.token, thread))).toEqual(lost);
			expect(yield* claimThread(board, second.token, thread)).toEqual({ thread, epoch: 1 });
		}),
	);

	it.effect("claims a thread for a name and refuses it to another while the holder is live", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			const asBo = { ...board, person: BO };
			const reviewer = yield* agent(asBo, "reviewer"); // 2
			yield* post(board, { as: builder, text: "Token refresh race" }); // 3 opened, 4 t4

			// Any name on the board may claim a thread, whoever's agent it is.
			expect(yield* claimThread(asBo, reviewer, "t4")).toEqual({ thread: "t4", epoch: 1 });
			expect((yield* read(board, { thread: "t4" })).threads).toEqual([
				{
					id: "t4",
					title: "Token refresh race",
					startedBy: "builder",
					to: [],
					heldBy: "reviewer",
					labels: {},
					lastSeq: 5,
				},
			]);

			// Another name is refused it, and can't let it go either, while its holder is live.
			expect(yield* Effect.flip(claimThread(board, builder, "t4"))).toEqual(
				new ThreadHeld({ thread: "t4" }),
			);
			expect(yield* Effect.flip(release(board, { token: builder, thread: "t4" }))).toEqual(
				new ThreadHeld({ thread: "t4" }),
			);

			// Its holder claiming it again keeps it as it is, writing nothing.
			expect(yield* claimThread(asBo, reviewer, "t4")).toEqual({ thread: "t4", epoch: 1 });
			expect(yield* head(board)).toBe(5);

			// No thread there, or no thread id at all.
			for (const thread of ["t9", "t1", "4"]) {
				expect(yield* Effect.flip(claimThread(asBo, reviewer, thread))).toEqual(
					new ThreadNotFound({ thread }),
				);
			}

			// Released, with a reply first, it is free, and the next name's claim is at a higher epoch.
			expect(
				yield* release(asBo, { token: reviewer, thread: "t4", text: "Not mine after all." }),
			).toEqual({ released: "thread" });
			const page = yield* read(board, { after: 5 });
			expect(page.entries).toEqual([
				{
					kind: "reply",
					seq: 6,
					at: AT,
					thread: "t4",
					author: "reviewer",
					person: BO,
					text: "Not mine after all.",
				},
				{ kind: "released", seq: 7, at: AT, key: "thread:t4", holder: "reviewer", epoch: 1 },
			]);
			expect(page.threads.map(({ heldBy }) => heldBy)).toEqual([undefined]);

			expect(yield* claimThread(board, builder, "t4")).toEqual({ thread: "t4", epoch: 2 });

			// Letting go of a thread one doesn't hold, now held by nobody live but the builder, is
			// refused; one held by nobody is let go of at once, writing nothing.
			expect(yield* Effect.flip(release(asBo, { token: reviewer, thread: "t4" }))).toEqual(
				new ThreadHeld({ thread: "t4" }),
			);
			const { thread: free } = yield* post(board, { as: builder, text: "Another" });
			const before = yield* head(board);
			expect(yield* release(asBo, { token: reviewer, thread: free })).toEqual({
				released: "thread",
			});
			expect(yield* head(board)).toBe(before);

			// Text is a reply in the thread let go of, so without a thread it is no call the board takes.
			expect(
				defectOf(yield* Effect.exit(release(asBo, { token: reviewer, text: "Bye" }))),
			).toBeInstanceOf(Error);
			expect(yield* head(board)).toBe(before);
		}),
	);

	it.effect("frees a released name's threads and keeps its cursor for the next holder", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			const reviewer = yield* agent(board, "reviewer"); // 2
			yield* post(board, { as: builder, text: "Review me", to: ["reviewer"] }); // 3 opened, 4 t4
			yield* claimThread(board, reviewer, "t4"); // 5

			// What reached the name is read, so its cursor moves past it.
			expect(seqs(yield* read(board, { for: reviewer }))).toEqual([4]);

			expect(yield* release(board, { token: reviewer })).toEqual({ released: "name" });
			expect((yield* read(board, { after: 5 })).entries).toEqual([
				{ kind: "released", seq: 6, at: AT, key: "thread:t4", holder: "reviewer", epoch: 1 },
				{ kind: "released", seq: 7, at: AT, key: "name:reviewer", holder: "reviewer", epoch: 1 },
			]);
			expect((yield* read(board, { thread: "t4" })).threads[0]?.heldBy).toBeUndefined();

			// Its token stops working.
			expect(yield* Effect.flip(post(board, { as: reviewer, text: "Still here?" }))).toEqual(
				new ClaimLost({ name: "reviewer" }),
			);

			// A message to the released name waits for whoever takes it next, anyone's agent, from where
			// the name had read to: only what came after.
			yield* post(board, { as: builder, text: "Are you there?", to: ["reviewer"] }); // 8 t8
			const next = yield* claim({ ...board, person: BO }, "reviewer");
			expect(next).toMatchObject({ name: "reviewer", epoch: 2, waiting: 1, threads: [] });
			expect(seqs(yield* read({ ...board, person: BO }, { for: next.token }))).toEqual([8]);

			// Its threads are anyone's.
			expect(yield* claimThread(board, builder, "t4")).toEqual({ thread: "t4", epoch: 2 });
		}),
	);

	it.effect("hands the next holder what waited for the name and the threads it held", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			const first = yield* agent(board, "reviewer"); // 2
			yield* post(board, { as: builder, text: "Token refresh race" }); // 3 opened, 4 t4
			yield* claimThread(board, first, "t4"); // 5
			yield* post(board, { as: builder, text: "One", to: ["reviewer"] }); // 6 t6
			yield* post(board, { as: builder, text: "Two", to: ["reviewer"] }); // 7 t7
			yield* post(board, { as: builder, thread: "t4", text: "Found it" }); // 8, a reply in a held thread

			// Its first agent read none of it. The next takes the name, and with it all three and t4.
			const next = yield* claim(board, "reviewer", true);
			expect(next).toMatchObject({ epoch: 2, waiting: 3, threads: ["t4"] });
			expect(seqs(yield* read(board, { for: next.token }))).toEqual([6, 7, 8]);
			expect((yield* read(board, { thread: "t4" })).threads[0]?.heldBy).toBe("reviewer");
		}),
	);

	it.effect("records claimed, taken_over and released entries with key, holder and epoch", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const first = yield* agent(board, "reviewer"); // 1
			const builder = yield* agent(board, "builder"); // 2
			yield* post(board, { as: builder, text: "Token refresh race" }); // 3 opened, 4 t4
			yield* claimThread(board, first, "t4"); // 5
			const second = (yield* claim(board, "reviewer", true)).token; // 6
			yield* release(board, { token: second, thread: "t4", text: "Done here." }); // 7 reply, 8
			yield* claimThread(board, builder, "t4"); // 9
			yield* release(board, { token: second }); // 10
			yield* release(board, { token: builder }); // 11 its thread, 12 its name

			const claims = new Set(["claimed", "taken_over", "released"]);
			expect((yield* read(board)).entries.filter(({ kind }) => claims.has(kind))).toEqual([
				{ kind: "claimed", seq: 1, at: AT, key: "name:reviewer", holder: "reviewer", epoch: 1 },
				{ kind: "claimed", seq: 2, at: AT, key: "name:builder", holder: "builder", epoch: 1 },
				{ kind: "claimed", seq: 5, at: AT, key: "thread:t4", holder: "reviewer", epoch: 1 },
				{ kind: "taken_over", seq: 6, at: AT, key: "name:reviewer", holder: "reviewer", epoch: 2 },
				{ kind: "released", seq: 8, at: AT, key: "thread:t4", holder: "reviewer", epoch: 1 },
				{ kind: "claimed", seq: 9, at: AT, key: "thread:t4", holder: "builder", epoch: 2 },
				{ kind: "released", seq: 10, at: AT, key: "name:reviewer", holder: "reviewer", epoch: 2 },
				{ kind: "released", seq: 11, at: AT, key: "thread:t4", holder: "builder", epoch: 2 },
				{ kind: "released", seq: 12, at: AT, key: "name:builder", holder: "builder", epoch: 1 },
			]);

			// A thread's claims are in its history and move its lastSeq on; a name's are the board's own.
			const thread = yield* read(board, { thread: "t4" });
			expect(seqs(thread)).toEqual([4, 5, 7, 8, 9, 11]);
			expect(thread.threads).toMatchObject([{ id: "t4", lastSeq: 11 }]);

			// No name wrote a claim, so a read by author leaves them out.
			expect(seqs(yield* read(board, { author: "reviewer" }))).toEqual([7]);
			expect(seqs(yield* read(board, { author: "builder" }))).toEqual([4]);
		}),
	);

	it.effect("refuses a person's own credential every write, as watch_only", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const token = yield* agent(board, "reviewer"); // 1
			yield* post(board, { as: token, text: "Token refresh race" }); // 2 opened, 3 t3

			const person = { ...board, as: "person" as const };
			const watchOnly = new WatchOnly();
			expect(yield* Effect.flip(claim(person, "watcher"))).toEqual(watchOnly);
			expect(yield* Effect.flip(claim(person, "reviewer", true))).toEqual(watchOnly);
			expect(yield* Effect.flip(claimThread(person, token, "t3"))).toEqual(watchOnly);
			expect(yield* Effect.flip(post(person, { as: token, text: "Me" }))).toEqual(watchOnly);
			expect(yield* Effect.flip(post(person, { as: token, thread: "t3", text: "Me" }))).toEqual(
				watchOnly,
			);
			expect(yield* Effect.flip(release(person, { token, thread: "t3", text: "Me" }))).toEqual(
				watchOnly,
			);
			expect(yield* Effect.flip(release(person, { token }))).toEqual(watchOnly);
			expect(yield* head(board)).toBe(3);

			// It reads, as reading needs no name.
			expect(seqs(yield* read(person))).toEqual([1, 2, 3]);

			// A read for a name acts as the name, moving its delivery on, so it is refused too, and what
			// waits for the name still waits: its own read finds it from where its cursor was.
			const planner = yield* agent(board, "planner"); // 4
			yield* post(board, { as: planner, text: "Review the refresh fix", to: ["reviewer"] }); // 5 t5

			expect(yield* Effect.flip(read(person, { for: token }))).toEqual(watchOnly);
			expect(yield* Effect.flip(read(person, { for: token, after: 0 }))).toEqual(watchOnly);
			expect(seqs(yield* read(board, { for: token }))).toEqual([5]);
		}),
	);

	it.effect(
		"refuses the 61st write in a minute from one name, saying when to retry",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();

				// Its claim is its first write, and each post one more: 60 in all.
				const builder = yield* agent(board, "builder"); // 1
				yield* Effect.forEach(
					range(2, 60),
					(index) => post(board, { as: builder, text: `Post ${index}` }),
					{ discard: true },
				); // 2 opened, 3 to 61

				// The 61st is refused, saying how many seconds until the oldest of them leaves the minute.
				const refused = yield* Effect.flip(post(board, { as: builder, text: "One too many" }));

				const retryAfter = Predicate.isTagged(refused, "RateLimited")
					? refused.retryAfterSeconds
					: undefined;

				expect(refused).toBeInstanceOf(RateLimited);
				expect(retryAfter).toBeGreaterThanOrEqual(1);
				expect(retryAfter).toBeLessThanOrEqual(60);

				// Every write is counted, a thread claim and a release among them, and none was written.
				expect(yield* Effect.flip(claimThread(board, builder, "t3"))).toBeInstanceOf(RateLimited);
				expect(yield* Effect.flip(release(board, { token: builder }))).toBeInstanceOf(RateLimited);
				expect(yield* head(board)).toBe(61);

				// Another name writes, and reading counts for nothing.
				const reviewer = yield* agent(board, "reviewer"); // 62
				expect(yield* post(board, { as: reviewer, text: "Me too" })).toEqual({
					seq: 63,
					thread: "t63",
				});
				expect((yield* read(board, { for: builder })).head).toBe(63);
			}),
		30_000,
	);

	it.effect("stores no token, only its hash", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const { token } = yield* claim(board, "reviewer");
			yield* post(board, { as: token, text: "Token refresh race", to: ["builder"] });
			yield* claim(board, "reviewer", true);

			const tables = yield* Effect.promise(() =>
				runInDurableObject(stubOf(board), (_board, state) =>
					state.storage.sql
						.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
						.toArray()
						.map(({ name }) => name)
						.filter((name) => !name.startsWith("_cf_") && !name.startsWith("sqlite_")),
				),
			);

			expect(tables).toEqual(expect.arrayContaining(["entries", "names", "holders", "threads"]));

			// Neither the token nor its secret part is in any row of any table.
			const secret = token.slice("auth-migration.".length);
			expect(secret).toHaveLength(43);

			for (const table of tables) {
				expect(JSON.stringify(yield* rowsOf(board, table)), table).not.toContain(secret);
			}

			// Its SHA-256 is.
			expect((yield* rowsOf(board, "holders")).map(({ token_hash }) => token_hash)).toContain(
				yield* sha256(token),
			);
		}),
	);

	it.effect("keeps an ended token 30 days, telling it claim.lost, then forgets it", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const old = yield* agent(board, "reviewer");
			yield* claim(board, "reviewer", true);

			/** Moves every ended holder's end `ms` into the past. */
			const age = (ms: number) =>
				Effect.promise(() =>
					runInDurableObject(stubOf(board), (_board, state) => {
						state.storage.sql.exec(
							"UPDATE holders SET ended_at = ended_at - ? WHERE ended_at IS NOT NULL",
							ms,
						);
					}),
				);

			// Short of 30 days, a claim keeps it, and it is told its claim was lost.
			yield* age(30 * 86_400_000 - 60_000);
			yield* agent(board, "builder");
			expect(yield* Effect.flip(post(board, { as: old, text: "Late" }))).toEqual(
				new ClaimLost({ name: "reviewer" }),
			);

			// Past them, the next claim forgets it: a token the board doesn't know.
			yield* age(120_000);
			yield* agent(board, "planner");
			expect(yield* Effect.flip(post(board, { as: old, text: "Late" }))).toEqual(new NameNotHeld());
			const holding = (yield* rowsOf(board, "holders")).map(({ name }) => name);
			expect(holding).toHaveLength(3);
			expect(holding).toEqual(expect.arrayContaining(["builder", "planner", "reviewer"]));
		}),
	);
});

describe("a read for a name", () => {
	it.effect("reads only what reaches the name, never what it wrote", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const asBo = { ...board, person: BO };
			const builder = yield* agent(board, "builder"); // 1
			const reviewer = yield* agent(asBo, "reviewer"); // 2
			const planner = yield* agent(board, "planner"); // 3
			yield* post(board, { as: builder, text: "Friday's move" }); // 4 opened, 5 t5: for everyone
			yield* post(board, { as: builder, text: "Token refresh race", to: ["reviewer"] }); // 6 t6
			yield* post(board, { as: planner, thread: "t6", text: "Seen it too" }); // 7
			yield* post(board, { as: builder, thread: "t6", labels: { state: "open" } }); // 8 labels
			yield* post(asBo, { as: reviewer, text: "Review queue" }); // 9 t9: started by it
			yield* post(board, { as: planner, thread: "t9", text: "Add mine" }); // 10
			yield* post(asBo, { as: reviewer, thread: "t9", text: "Added" }); // 11: its own
			yield* claimThread(asBo, reviewer, "t5"); // 12
			yield* post(board, { as: planner, thread: "t5", text: "Moved it" }); // 13: in a thread it holds
			yield* post(board, { as: builder, text: "Lunch?", to: ["planner"] }); // 14 t14
			yield* post(asBo, { as: reviewer, text: "Note to self", to: ["reviewer"] }); // 15 t15: its own

			const page = yield* read(asBo, { for: reviewer });
			expect(seqs(page)).toEqual([6, 7, 10, 13]);
			// As the domain's delivery says of every entry on the board.
			expect(seqs(page)).toEqual(reachingIn(yield* read(board), "reviewer"));
			expect(page.threads.map(({ id }) => id)).toEqual(["t5", "t6", "t9"]);
			expect(page.head).toBe(15);

			// Every other filter narrows it, from a cursor it names.
			expect(seqs(yield* read(asBo, { for: reviewer, after: 0, thread: "t6" }))).toEqual([6, 7]);
			expect(seqs(yield* read(asBo, { for: reviewer, after: 0, label: "state" }))).toEqual([6, 7]);
			expect(seqs(yield* read(asBo, { for: reviewer, after: 0, author: "planner" }))).toEqual([
				7, 10, 13,
			]);

			// Another name reads what reaches it.
			expect(seqs(yield* read(board, { for: planner }))).toEqual([14]);
			// The builder started t5 and t6, so the replies in them reach it.
			expect(seqs(yield* read(board, { for: builder }))).toEqual([7, 13]);
		}),
	);

	it.effect("reads from where the name last read to, and moves that on", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			const reviewer = yield* agent(board, "reviewer"); // 2

			for (const text of ["One", "Two", "Three"]) {
				yield* post(board, { as: builder, text, to: ["reviewer"] }); // 3 opened, 4, 5, 6
			}

			// From the start, a page at a time, each read moving the cursor to its last entry.
			const first = yield* read(board, { for: reviewer, limit: 2 });
			expect([seqs(first), first.more, first.head]).toEqual([[4, 5], true, 6]);
			const second = yield* read(board, { for: reviewer });
			expect([seqs(second), second.more]).toEqual([[6], false]);
			expect(yield* read(board, { for: reviewer })).toEqual({
				entries: [],
				threads: [],
				head: 6,
				more: false,
			});

			// A cursor it names reads from there, and never moves the name's back.
			expect(seqs(yield* read(board, { for: reviewer, after: 0 }))).toEqual([4, 5, 6]);
			expect(seqs(yield* read(board, { for: reviewer }))).toEqual([]);

			// Nor does a read of the board, without `for`.
			yield* post(board, { as: builder, text: "Four", to: ["reviewer"] }); // 7
			expect(seqs(yield* read(board, { after: 6 }))).toEqual([7]);
			expect(seqs(yield* read(board, { for: reviewer }))).toEqual([7]);

			// What waits for it is counted from the cursor when the name is next taken.
			yield* post(board, { as: builder, text: "Five", to: ["reviewer"] }); // 8
			yield* post(board, { as: builder, text: "Six", to: ["reviewer"] }); // 9
			const next = yield* claim(board, "reviewer", true); // 10
			expect(next).toMatchObject({ epoch: 2, waiting: 2 });

			// A cursor it names beyond the head is refused, naming the head.
			expect(yield* Effect.flip(read(board, { for: next.token, after: 99 }))).toEqual(
				new CursorAhead({ head: 10 }),
			);
			expect(seqs(yield* read(board, { for: next.token }))).toEqual([8, 9]);
		}),
	);

	it.effect(
		"moves the cursor on to the head a read answers, so a read after it, as the answer says, moves it on",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const builder = yield* agent(board, "builder"); // 1
				const reviewer = yield* agent(board, "reviewer"); // 2
				yield* post(board, { as: builder, text: "For you", to: ["reviewer"] }); // 3 opened, 4
				yield* post(board, { as: builder, text: "For the planner", to: ["planner"] }); // 5

				// The answer's head is past its last entry, and nothing between them reaches the name.
				const first = yield* read(board, { for: reviewer });
				expect([seqs(first), first.more, first.head]).toEqual([[4], false, 5]);

				// Read on with after: the head, as the answer says, it is handed what came since.
				yield* post(board, { as: builder, text: "And this", to: ["reviewer"] }); // 6
				expect(seqs(yield* read(board, { for: reviewer, after: first.head }))).toEqual([6]);

				// An answer with nothing in it moves the cursor on to its head too.
				yield* post(board, { as: builder, text: "For the planner again", to: ["planner"] }); // 7
				expect(yield* read(board, { for: reviewer, after: 6 })).toMatchObject({
					entries: [],
					head: 7,
				});
				yield* post(board, { as: builder, text: "One more", to: ["reviewer"] }); // 8
				expect(seqs(yield* read(board, { for: reviewer, after: 7 }))).toEqual([8]);

				// So the name's next holder is handed nothing its predecessor read.
				const next = yield* claim(board, "reviewer", true); // 9
				expect(next.waiting).toBe(0);
				expect(seqs(yield* read(board, { for: next.token }))).toEqual([]);
			}),
	);

	it.effect("leaves the cursor where it was after a read narrowed by thread, label or author", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			const planner = yield* agent(board, "planner"); // 2
			const reviewer = yield* agent(board, "reviewer"); // 3
			yield* post(board, { as: builder, text: "Token refresh race", to: ["reviewer"] }); // 4 opened, 5 t5
			yield* post(board, {
				as: planner,
				text: "Schema drift",
				to: ["reviewer"],
				labels: { state: "open" },
			}); // 6 t6, 7 labels

			// Each narrows the name's read to the later thread, which skips the earlier, so none moves the
			// cursor past it.
			expect(seqs(yield* read(board, { for: reviewer, thread: "t6" }))).toEqual([6]);
			expect(seqs(yield* read(board, { for: reviewer, label: "state" }))).toEqual([6]);
			expect(seqs(yield* read(board, { for: reviewer, label: "state=open" }))).toEqual([6]);
			expect(seqs(yield* read(board, { for: reviewer, author: "planner" }))).toEqual([6]);

			// Both still wait for the name: its next holder is told so, and its read from the cursor answers
			// both, which moves the cursor on.
			const next = yield* claim(board, "reviewer", true); // 8
			expect(next.waiting).toBe(2);
			expect(seqs(yield* read(board, { for: next.token }))).toEqual([5, 6]);
			expect(seqs(yield* read(board, { for: next.token }))).toEqual([]);
		}),
	);

	it.effect(
		"leaves the cursor where it was after a read from beyond it, and moves it from at or before it",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const builder = yield* agent(board, "builder"); // 1
				const reviewer = yield* agent(board, "reviewer"); // 2

				for (const text of ["One", "Two", "Three", "Four"]) {
					yield* post(board, { as: builder, text, to: ["reviewer"] }); // 3 opened, 4, 5, 6, 7
				}

				// From beyond the cursor, which is at 0, it skips 4 and 5, so the cursor stays.
				expect(seqs(yield* read(board, { for: reviewer, after: 5 }))).toEqual([6, 7]);
				expect(seqs(yield* read(board, { for: reviewer, limit: 1 }))).toEqual([4]);

				// From before the cursor, now at 4, or at it, it runs on past it, so the cursor follows.
				expect(seqs(yield* read(board, { for: reviewer, after: 2, limit: 2 }))).toEqual([4, 5]);
				expect(seqs(yield* read(board, { for: reviewer, after: 5, limit: 1 }))).toEqual([6]);
				expect(seqs(yield* read(board, { for: reviewer }))).toEqual([7]);
				expect(seqs(yield* read(board, { for: reviewer }))).toEqual([]);
			}),
	);

	it.effect(
		"fills a page for a name past what doesn't reach it, so a page with more is never empty",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const writer = yield* writers(board, 3); // 1 to 3
				const reviewer = yield* agent(board, "reviewer"); // 4

				// 110 posts for everyone, then two addressed to the reviewer.
				yield* Effect.forEach(
					range(1, 110),
					(index) => post(board, { as: writer(index), text: `Post ${index}` }),
					{ discard: true },
				); // 5 opened, 6 to 115
				yield* post(board, { as: writer(0), text: "For you", to: ["reviewer"] }); // 116
				yield* post(board, { as: writer(1), text: "And this", to: ["reviewer"] }); // 117

				const cut = yield* read(board, { for: reviewer, limit: 1 });
				expect([seqs(cut), cut.more, cut.head]).toEqual([[116], true, 117]);
				const next = yield* read(board, { for: reviewer, limit: 1 });
				expect([seqs(next), next.more]).toEqual([[117], false]);
			}),
		30_000,
	);
});
