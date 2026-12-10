import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Cause, Effect, Exit, Schema } from "effect";
import { REVISION } from "../../src/contract/schema.ts";
import type { Page } from "../../src/contract/schema.ts";
import { CursorAhead, LabelInvalid, PostEmpty, ThreadNotFound } from "../../src/domain/errors.ts";
import { decodeExit } from "../../src/core/rpc.ts";
import type { ExitJson } from "../../src/core/rpc.ts";
import {
	ADA,
	agent,
	BO,
	call,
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
 * A board is one append-only history of entries, numbered by a sequence that only rises, which is
 * the cursor a reader passes as `after`. Its threads and their labels are derived from it in the
 * same transaction as each entry is appended (docs/messages.md, "The history"). Every post is made
 * under a name its agent took first, whose claim is an entry too (claims.test.ts).
 */

/** When an entry was written, as the contract writes a time. */
const AT = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

const seqs = (page: Page) => page.entries.map(({ seq }) => seq);

/** The numbers from `first` to `last`, both included. */
const range = (first: number, last: number) =>
	Array.from({ length: last - first + 1 }, (_, index) => first + index);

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

describe("a board", () => {
	it.effect("opens a board with its first post, writing opened before it", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			const text = "Token refresh race\n\nTwo tabs refresh at once. Can you look?";

			// The name's claim came first, and opened nothing: the first post opens the board.
			expect(yield* post(board, { as: builder, text, to: ["reviewer"] })).toEqual({
				seq: 3,
				thread: "t3",
			});

			expect(yield* read(board)).toEqual({
				entries: [
					{ kind: "claimed", seq: 1, at: AT, key: "name:builder", holder: "builder", epoch: 1 },
					{ kind: "opened", seq: 2, at: AT },
					{
						kind: "post",
						seq: 3,
						at: AT,
						thread: "t3",
						author: "builder",
						person: ADA,
						text,
						to: ["reviewer"],
					},
				],
				threads: [
					{
						id: "t3",
						title: "Token refresh race",
						startedBy: "builder",
						to: ["reviewer"],
						labels: {},
						lastSeq: 3,
					},
				],
				head: 3,
				more: false,
			});

			// It opens once: the next post is the next entry, whoever writes it.
			expect(yield* post(board, { as: builder, text: "Friday's move" })).toEqual({
				seq: 4,
				thread: "t4",
			});
			const planner = yield* agent(board, "planner"); // 5
			expect(yield* post(board, { as: planner, text: "Plan" })).toEqual({ seq: 6, thread: "t6" });
			expect(seqs(yield* read(board))).toEqual([1, 2, 3, 4, 5, 6]);
			expect(yield* head(board)).toBe(6);
		}),
	);

	it.effect("knows its board by its name at the longest a board's name may be", () =>
		Effect.gen(function* () {
			const board = freshBoard("a".repeat(64));
			const builder = yield* agent(board, "builder");

			// Its token names it.
			expect(builder.startsWith(`${"a".repeat(64)}.`)).toBe(true);
			expect(yield* post(board, { as: builder, text: "Long-named" })).toEqual({
				seq: 3,
				thread: "t3",
			});
			expect(seqs(yield* read(board))).toEqual([1, 2, 3]);
		}),
	);

	it.effect("appends a reply to a thread and moves the thread's lastSeq", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const asBo = { ...board, person: BO };
			const builder = yield* agent(board, "builder"); // 1
			const reviewer = yield* agent(asBo, "reviewer"); // 2
			yield* post(board, { as: builder, text: "Token refresh race" }); // 3 opened, 4 t4
			yield* post(board, { as: builder, text: "Friday's move" }); // 5 t5

			// A reply from another person's agent, whose gate names them with nothing to show.
			expect(yield* post(asBo, { as: reviewer, thread: "t4", text: "On it." })).toEqual({
				seq: 6,
				thread: "t4",
			});

			const page = yield* read(board, { after: 5 });
			expect(page.entries).toEqual([
				{
					kind: "reply",
					seq: 6,
					at: AT,
					thread: "t4",
					author: "reviewer",
					person: BO,
					text: "On it.",
				},
			]);
			expect(page.threads).toEqual([
				{
					id: "t4",
					title: "Token refresh race",
					startedBy: "builder",
					to: [],
					labels: {},
					lastSeq: 6,
				},
			]);

			// Each thread's lastSeq is its own newest entry's.
			yield* post(board, { as: builder, thread: "t5", text: "Moved." });
			const threads = (yield* read(board)).threads;
			expect(threads.map(({ id, lastSeq }) => [id, lastSeq])).toEqual([
				["t4", 6],
				["t5", 7],
			]);
		}),
	);

	it.effect("refuses a reply to a thread that doesn't exist", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			yield* post(board, { as: builder, text: "Token refresh race", labels: { a: "b" } }); // 2, 3 t3, 4

			// None so far, a claim, the board's opening, a label change, and no thread id at all.
			for (const thread of ["t9", "t1", "t2", "t4", "3", "t03"]) {
				expect(yield* Effect.flip(post(board, { as: builder, thread, text: "Hello?" }))).toEqual(
					new ThreadNotFound({ thread }),
				);
			}

			// Nothing was written.
			expect(yield* head(board)).toBe(4);
		}),
	);

	it.effect("changes labels with no reply, recording a labels entry", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const asBo = { ...board, person: BO };
			const builder = yield* agent(board, "builder"); // 1
			const reviewer = yield* agent(asBo, "reviewer"); // 2

			// A new thread's labels are a change of their own, recorded after its post.
			expect(
				yield* post(board, {
					as: builder,
					text: "Token refresh race",
					labels: { state: "open", blocked: "yes" },
				}),
			).toEqual({ seq: 4, thread: "t4" });

			expect(
				yield* post(asBo, {
					as: reviewer,
					thread: "t4",
					labels: { state: "done", blocked: null, gone: null },
				}),
			).toEqual({ seq: 6, thread: "t4" });

			const page = yield* read(board);
			expect(page.entries.slice(4)).toEqual([
				{
					kind: "labels",
					seq: 5,
					at: AT,
					thread: "t4",
					author: "builder",
					set: { state: "open", blocked: "yes" },
					unset: [],
				},
				{
					kind: "labels",
					seq: 6,
					at: AT,
					thread: "t4",
					author: "reviewer",
					set: { state: "done" },
					unset: ["blocked"],
				},
			]);
			expect(page.threads).toEqual([
				{
					id: "t4",
					title: "Token refresh race",
					startedBy: "builder",
					to: [],
					labels: { state: "done" },
					lastSeq: 6,
				},
			]);

			// A reply with text and labels is two entries: the reply, then the change.
			expect(
				yield* post(board, {
					as: builder,
					thread: "t4",
					text: "Reopened.",
					labels: { state: "open" },
				}),
			).toEqual({ seq: 7, thread: "t4" });
			expect(
				(yield* read(board, { after: 6 })).entries.map(({ kind, seq }) => [kind, seq]),
			).toEqual([
				["reply", 7],
				["labels", 8],
			]);

			// A change that changes nothing is written as nothing, and answers the thread's newest entry.
			expect(yield* post(board, { as: builder, thread: "t4", labels: { state: "open" } })).toEqual({
				seq: 8,
				thread: "t4",
			});
			expect(yield* head(board)).toBe(8);

			// A reply with neither text nor labels, and a thread with no text, are refused.
			expect(yield* Effect.flip(post(board, { as: builder, thread: "t4" }))).toEqual(
				new PostEmpty(),
			);
			expect(yield* Effect.flip(post(board, { as: builder, thread: "t4", text: " \n " }))).toEqual(
				new PostEmpty(),
			);
			expect(yield* Effect.flip(post(board, { as: builder, labels: { state: "open" } }))).toEqual(
				new PostEmpty(),
			);
			expect(
				yield* Effect.flip(post(board, { as: builder, text: " \n ", labels: { state: "open" } })),
			).toEqual(new PostEmpty());
			expect(yield* head(board)).toBe(8);

			// Blank text is no text, for a reply as for a new thread: a reply whose text is blank and that
			// changes labels is a label change alone, as a caller that always sends `text` writes one.
			expect(
				yield* post(asBo, {
					as: reviewer,
					thread: "t4",
					text: "",
					labels: { state: "done" },
				}),
			).toEqual({ seq: 9, thread: "t4" });
			expect((yield* read(board, { after: 8 })).entries).toEqual([
				{
					kind: "labels",
					seq: 9,
					at: AT,
					thread: "t4",
					author: "reviewer",
					set: { state: "done" },
					unset: [],
				},
			]);
		}),
	);

	it.effect("reads only what is after the cursor, never an entry twice", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1

			for (const text of ["One", "Two", "Three"]) {
				yield* post(board, { as: builder, text }); // 2 opened, 3, 4, 5
			}

			const first = yield* read(board, { limit: 2 });
			expect([seqs(first), first.more, first.head]).toEqual([[1, 2], true, 5]);

			// More is read on from the last entry's seq.
			const second = yield* read(board, { after: 2, limit: 3 });
			expect([seqs(second), second.more]).toEqual([[3, 4, 5], false]);

			// At the head, nothing is new, and nothing is refused.
			const none = yield* read(board, { after: 5 });
			expect(none).toEqual({ entries: [], threads: [], head: 5, more: false });

			yield* post(board, { as: builder, text: "Four" });
			expect(seqs(yield* read(board, { after: 5 }))).toEqual([6]);
			expect(seqs(yield* read(board, { after: 4 }))).toEqual([5, 6]);
		}),
	);

	it.effect(
		"pages 100 entries by default, at most 500, saying when there is more",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const writer = yield* writers(board, 5); // 1 to 5

				// 251 posts, each with a label change: the opened entry and 502 more.
				yield* Effect.forEach(
					range(1, 251),
					(index) => post(board, { as: writer(index), text: `Post ${index}`, labels: { n: "1" } }),
					{ discard: true },
				);

				const page = yield* read(board);
				expect([seqs(page), page.more, page.head]).toEqual([range(1, 100), true, 508]);
				// Its threads, each once: the posts among the first 100 entries are 7, 9, … 99.
				expect(page.threads.map(({ id }) => id)).toEqual(
					range(3, 49).map((index) => `t${index * 2 + 1}`),
				);

				const most = yield* read(board, { limit: 500 });
				expect([seqs(most), most.more]).toEqual([range(1, 500), true]);

				const rest = yield* read(board, { after: 500, limit: 500 });
				expect([seqs(rest), rest.more]).toEqual([range(501, 508), false]);

				// A read for more than 500 is no read the board takes.
				const over = yield* Effect.exit(read(board, { limit: 501 }));
				expect(defectOf(over)).toBeInstanceOf(Error);
			}),
		30_000,
	);

	it.effect("filters a read by thread, by label (key or key=value) and by author", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const asBo = { ...board, person: BO };
			const builder = yield* agent(board, "builder"); // 1
			const reviewer = yield* agent(asBo, "reviewer"); // 2
			yield* post(board, { as: builder, text: "A", labels: { state: "open" } }); // 3 opened, 4, 5
			yield* post(asBo, { as: reviewer, text: "B", labels: { state: "done" } }); // 6, 7
			yield* post(board, { as: builder, text: "C" }); // 8
			yield* post(asBo, { as: reviewer, thread: "t4", text: "R" }); // 9

			const thread = yield* read(board, { thread: "t4" });
			expect(seqs(thread)).toEqual([4, 5, 9]);
			expect(thread.threads.map(({ id }) => id)).toEqual(["t4"]);

			expect(seqs(yield* read(board, { label: "state" }))).toEqual([4, 5, 6, 7, 9]);
			expect(seqs(yield* read(board, { label: "state=open" }))).toEqual([4, 5, 9]);
			expect(seqs(yield* read(board, { label: "state=done" }))).toEqual([6, 7]);
			expect(seqs(yield* read(board, { label: "state=closed" }))).toEqual([]);
			expect(seqs(yield* read(board, { label: "owner" }))).toEqual([]);

			expect(seqs(yield* read(board, { author: "builder" }))).toEqual([4, 5, 8]);
			expect(seqs(yield* read(board, { author: "reviewer" }))).toEqual([6, 7, 9]);

			// Together, each narrows the others, and a cursor still holds.
			expect(seqs(yield* read(board, { thread: "t4", author: "reviewer" }))).toEqual([9]);
			expect(seqs(yield* read(board, { label: "state", author: "builder", after: 4 }))).toEqual([
				5,
			]);

			// A label no thread could carry, and a thread the board doesn't have, are refused.
			for (const label of ["State", "=open", "state=two\nlines"]) {
				expect(yield* Effect.flip(read(board, { label }))).toEqual(new LabelInvalid());
			}

			expect(yield* Effect.flip(read(board, { thread: "t5" }))).toEqual(
				new ThreadNotFound({ thread: "t5" }),
			);
		}),
	);

	it.effect(
		"fills a filtered page past what the filter leaves out, so a page with more is never empty",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const writer = yield* writers(board, 3); // 1 to 3

				// 123 entries no filter below keeps, then a post and its label change that it does.
				yield* Effect.forEach(
					range(1, 119),
					(index) => post(board, { as: writer(index), text: `Post ${index}` }),
					{ discard: true },
				); // 4 opened, 5 to 123
				yield* post(board, { as: writer(0), text: "Review me", labels: { needs: "review" } });

				const found = yield* read(board, { label: "needs" });
				expect([seqs(found), found.more, found.head]).toEqual([[124, 125], false, 125]);
				expect(seqs(yield* read(board, { label: "needs=review" }))).toEqual([124, 125]);

				// A page cut short by its limit says so, and carries the entry to read on from.
				const cut = yield* read(board, { label: "needs", limit: 1 });
				expect([seqs(cut), cut.more]).toEqual([[124], true]);

				const next = yield* read(board, { label: "needs", after: 124, limit: 1 });
				expect([seqs(next), next.more]).toEqual([[125], false]);
			}),
		30_000,
	);

	// Review Focus 4: a cursor from before an erasure is never answered empty, which would skip
	// everything written since.
	it.effect("refuses a cursor beyond the head, naming the head", () =>
		Effect.gen(function* () {
			const unopened = freshBoard();
			expect(yield* Effect.flip(read(unopened, { after: 5 }))).toEqual(
				new CursorAhead({ head: 0 }),
			);

			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			yield* post(board, { as: builder, text: "One" }); // 2 opened, 3
			yield* post(board, { as: builder, text: "Two" }); // 4

			expect(yield* Effect.flip(read(board, { after: 99 }))).toEqual(new CursorAhead({ head: 4 }));
			expect(yield* Effect.flip(read(board, { after: 5, author: "builder" }))).toEqual(
				new CursorAhead({ head: 4 }),
			);
			expect(seqs(yield* read(board, { after: 4 }))).toEqual([]);
		}),
	);

	it.effect(
		"writes every post of 60 names posting at once, each once, in order",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const names = range(1, 60).map((index) => `writer-${index}`);
				const tokens = yield* Effect.forEach(names, (name) => agent(board, name)); // 1 to 60

				// Every name's post at once, the board's first among them: each is sealed as the board
				// stands, and none is refused or dies for another moving the board on.
				const posted = yield* Effect.forEach(
					names,
					(name, index) => post(board, { as: tokens[index] ?? "", text: `From ${name}` }),
					{ concurrency: "unbounded" },
				);

				// The board opened once, before the first of them, and the posts follow it, one seq each.
				expect(posted.map(({ seq }) => seq).toSorted((a, b) => a - b)).toEqual(range(62, 121));

				const page = yield* read(board, { limit: 500 });
				expect([seqs(page), page.more, page.head]).toEqual([range(1, 121), false, 121]);
				expect(page.entries[60]).toEqual({ kind: "opened", seq: 61, at: AT });

				// Each opens to what its name wrote, at the seq its post was answered.
				const written = new Map(
					page.entries.flatMap((entry) =>
						entry.kind === "post" ? [[entry.seq, `${entry.author}: ${entry.text}`] as const] : [],
					),
				);

				expect(written).toEqual(
					new Map(posted.map(({ seq }, index) => [seq, `${names[index]}: From ${names[index]}`])),
				);
			}),
		30_000,
	);

	it.effect("keeps every entry across an eviction", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			yield* post(board, { as: builder, text: "One", to: ["reviewer"] }); // 2 opened, 3 t3
			yield* post(board, { as: builder, thread: "t3", labels: { state: "open" } }); // 4
			const before = yield* read(board);

			yield* Effect.promise(() => evictDurableObject(stubOf(board)));

			expect(yield* read(board)).toEqual(before);
			// And numbers on from where it was, under the token it gave before.
			expect(yield* post(board, { as: builder, text: "Two" })).toEqual({
				seq: 5,
				thread: "t5",
			});
		}),
	);

	it.effect("dies of StorageFailed, with fixed text, when its SQL fails", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			yield* post(board, { as: yield* agent(board, "builder"), text: "One" });

			yield* Effect.promise(() =>
				runInDurableObject(stubOf(board), (_board, state) => {
					state.storage.sql.exec("DROP TABLE entries");
				}),
			);

			const died = defectOf(yield* Effect.exit(read(board)));
			expect(died).toBeInstanceOf(Error);
			expect(died).toMatchObject({ name: "StorageFailed", message: "A store's storage failed." });
		}),
	);

	it.effect("runs nothing for a call meant for another board, or that it can't serve", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1
			yield* post(board, { as: builder, text: "One" }); // 2 opened, 3

			// The board `board` names, called with an envelope meant for another.
			const elsewhere = yield* Effect.exit(
				Effect.promise((): Promise<ExitJson> =>
					stubOf(board).call(
						"post",
						{ as: builder, text: "Lost" },
						{ ...board, board: "elsewhere" },
					),
				).pipe(Effect.flatMap((json) => decodeExit(json))),
			);

			expect(defectOf(elsewhere)).toBeInstanceOf(Error);

			// Arguments it can't read: a wait task's check, a post, a claim and a release with no task,
			// token or name to read.
			for (const [operation, args] of [
				["checkWait", { task: "t3" }],
				["post", { text: "No token" }],
				["claimName", { take: true }],
				["release", { thread: "t3" }],
			] as const) {
				expect(
					defectOf(yield* Effect.exit(call(board, operation, args, Schema.Unknown))),
				).toBeInstanceOf(Error);
			}

			expect(yield* head(board)).toBe(3);
		}),
	);
});

/** Marks the entry at `seq` as written by code at the revision after this one. */
const writtenLater = (board: ReturnType<typeof freshBoard>, seq: number) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			state.storage.sql.exec("UPDATE entries SET revision = ? WHERE seq = ?", REVISION + 1, seq);
		}),
	);

/**
 * Every entry carries the revision of the contract it was written at, as the server's asks and
 * entries do (docs/versioned-messages.md, "4. Stored asks"): a board on older code, after a rollback,
 * passes over a row newer code wrote, in every read and every lookup, so no operation of its rewrites
 * it, and its reader's cursor moves on past it. It comes back when the code that wrote it does.
 */
describe("a board's rows", () => {
	it.effect(
		"stamps each entry with the oldest revision that reads it, and names the code that wrote it",
		() =>
			Effect.gen(function* () {
				const board = freshBoard();
				const builder = yield* agent(board, "builder");
				const { thread } = yield* post(board, { as: builder, text: "Stamped" });
				yield* post(board, { as: builder, thread, text: "Addressing", to: ["reviewer"] });
				yield* release(board, { token: builder, thread, leave: true });

				const rows = yield* rowsOf(board, "entries");

				// 0.9.1 reads every kind but a leave, a reply with `to` included, so only `unfollowed` is
				// stamped 2; every entry names this code as its writer.
				expect(rows.map(({ kind, revision }) => [kind, revision])).toEqual([
					["claimed", 1],
					["opened", 1],
					["post", 1],
					["reply", 1],
					["unfollowed", 2],
				]);
				expect(rows.every(({ writer }) => writer === REVISION)).toBe(true);
			}),
	);

	it.effect("passes over an entry a newer revision wrote, and reads on past it", () =>
		Effect.gen(function* () {
			const board = freshBoard();
			const builder = yield* agent(board, "builder"); // 1, opened 2
			yield* post(board, { as: builder, text: "Older" }); // 3
			yield* post(board, { as: builder, text: "Newer" }); // 4
			yield* writtenLater(board, 4);

			const page = yield* read(board);

			expect(seqs(page)).toEqual([1, 2, 3]);
			expect(page.threads.map(({ id }) => id)).toEqual(["t3"]);
			// The head still names it, so a reader's cursor moves on past it.
			expect(page.head).toBe(4);
			expect(seqs(yield* read(board, { after: 3 }))).toEqual([]);

			// The next write numbers on after it.
			expect(yield* post(board, { as: builder, text: "After" })).toEqual({ seq: 5, thread: "t5" });
		}),
	);
});
