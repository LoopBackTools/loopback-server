import { SqliteClient } from "@effect/sql-sqlite-do";
import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Cause, Deferred, Effect, Exit, Layer, Predicate } from "effect";
import { vi } from "vitest";
import type { Mock } from "vitest";
import { ThreadClaimed } from "../../src/contract/schema.ts";
import type { Entry, Page, Person } from "../../src/contract/schema.ts";
import { Entries, sealEntry, WriteLock, Writing } from "../../src/core/board/entries.ts";
import { noWakes, Recipients, Wakes } from "../../src/core/board/projection.ts";
import { Owed } from "../../src/core/board/owed.ts";
import type { Sealed } from "../../src/core/board/sealed.ts";
import { Keys, masterOf, sealing } from "../../src/core/board/keys.ts";
import { Host } from "../../src/core/board/host.ts";
import { Transactions } from "../../src/core/storage.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import { threadId } from "../../src/domain/rules.ts";
import { boardName } from "../../src/core/rpc.ts";
import type { Wait } from "../../src/rpc/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import { BO, bytesOf, head, openWith, read, readable, rowsOf, stubOf } from "./board.ts";
import {
	callerIn,
	answered,
	boardIn,
	checkWaitVia,
	claimVia,
	core,
	freshSpace,
	holding,
	postVia,
	readVia,
	releaseVia,
	startWaitVia,
	tokenVia,
	waited,
	waitResultVia,
	waitVia,
} from "./messages.ts";
import { receiptOf } from "./owed.ts";

/**
 * What a person's agents write is stored sealed, under that person's own key on the board, and opened
 * as it is read (docs/messages.md, "The history"): their posts, replies and label changes, the name
 * they are shown by, a thread's title and a label's value. What the board routes by stays plain, and
 * a label's value is matched by its keyed index. A ciphertext opens only where it was written.
 */

/** How Ada is shown, which is as much hers as what her agents write. */
const SHOWN = "Ada Quillfeather-Byrne";

/** A person whose name to show is stored sealed, as their agents' writing is. */
const ADA: Person = { id: "ada", name: SHOWN };

/** What Ada's agents write here: each a text no table may hold in the clear. */
const TITLE = "Launch codes are under the mat";
const POST = `${TITLE}\nand nowhere else`;
const LABEL = "release-candidate-forty-two";
const REPLY = "A reply only its readers should see";
const RELABEL = "blocked-on-a-quiet-review";
const PARTING = "Letting go, with a parting word";
const SECRETS = [SHOWN, TITLE, "and nowhere else", LABEL, REPLY, RELABEL, PARTING];

/** A wait that holds a moment only. */
const briefly = (): Wait => ({ budgetMs: 300, keepAliveMs: 100, progress: async () => {} });

/** Where any of Ada's writing shows in the clear on `board`, in any table: none, always. */
const inClear = (board: BoardEnvelope) =>
	Effect.map(readable(board, SECRETS), ({ found }) => found);

/** What the wait sockets open on `board` keep of what each waits for, read inside its object. */
const attachmentsOf = (board: BoardEnvelope) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) =>
			state.getWebSockets("wait").map((socket) => JSON.stringify(socket.deserializeAttachment())),
		),
	);

/** Runs SQL inside the board's object, as a test reaches past it to move what it stored. */
const exec = (board: BoardEnvelope, query: string, ...bindings: Array<string | number>) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			state.storage.sql.exec(query, ...bindings);
		}),
	);

/**
 * What a call died saying, as the board's answer said it, checked to hold none of what was sealed;
 * one that didn't die fails the test.
 */
const diedSaying = <A, E>(exit: Exit.Exit<A, E>) => {
	if (Exit.isSuccess(exit)) {
		throw new Error("The call succeeded.");
	}

	const died = exit.cause.reasons.find(Cause.isDieReason);

	if (died === undefined || !Predicate.isError(died.defect)) {
		throw new Error("The call failed without dying of an error.");
	}

	for (const secret of SECRETS) {
		expect(died.defect.message).not.toContain(secret);
	}

	return died.defect.message;
};

/** A row the board's SQLite stores, by its columns. */
type StoredRow = Record<string, SqlStorageValue>;

/** The row of `rows` whose `column` holds `value`. */
const rowWhere = (rows: ReadonlyArray<StoredRow>, column: string, value: number) =>
	rows.find((row) => row[column] === value);

/** The first post on `board`, at seq 3, its thread's row, and the first key the board keeps. */
const firstOn = (board: BoardEnvelope) =>
	Effect.gen(function* () {
		return {
			post: rowWhere(yield* rowsOf(board, "entries"), "seq", 3),
			thread: rowWhere(yield* rowsOf(board, "threads"), "id", 3),
			key: (yield* rowsOf(board, "person_keys"))[0],
		};
	});

/** A stored blob as SQL writes it, `X'…'`; anything else fails the test. */
const blob = (value: SqlStorageValue | undefined) => {
	const bytes = bytesOf(value);

	if (bytes === undefined) {
		throw new Error("The value is no blob.");
	}

	return `X'${bytes.toHex()}'`;
};

/** An entry as who wrote what, for the kinds an agent writes. */
const writing = (entry: Entry) => {
	switch (entry.kind) {
		case "post":
		case "reply": {
			return { kind: entry.kind, author: entry.author, person: entry.person, text: entry.text };
		}

		case "labels": {
			return { kind: entry.kind, author: entry.author, set: entry.set, unset: entry.unset };
		}

		default: {
			return { kind: entry.kind };
		}
	}
};

/** The threads on a page, by their ids. */
const threadsOf = (page: Page) => page.threads.map(({ id }) => id);

/** The writing on a page, as `writing` says it, leaving out claims and the board's opening. */
const writingOn = (page: Page) =>
	page.entries
		.filter(({ kind }) => kind === "post" || kind === "reply" || kind === "labels")
		.map(writing);

/** A byte order mark, U+FEFF, which text an agent writes may begin with. */
const BOM = "\uFEFF";

/** Web Crypto's calls, each watched for whether a board's storage transaction was open as it ran. */
const WEB_CRYPTO = [
	"decrypt",
	"deriveBits",
	"deriveKey",
	"digest",
	"encrypt",
	"exportKey",
	"generateKey",
	"importKey",
	"sign",
	"unwrapKey",
	"verify",
	"wrapKey",
] as const;

/** A mark a test makes as something happens, which vitest numbers in the order of every call. */
type Marks = Mock<() => void>;

/**
 * Watches the board's own storage, inside its object, for the transactions it runs: `opened` is
 * called as each one's body starts, and `closed` as it ends. SQLite on the object opens every
 * transaction, and every savepoint in one, through `storage.transaction`, which the board's object
 * keeps for its life.
 */
const watchTransactions = (board: BoardEnvelope, opened: Marks, closed: Marks) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			const storage = state.storage;
			const transaction = storage.transaction.bind(storage);

			storage.transaction = async <T>(closure: (txn: DurableObjectTransaction) => Promise<T>) =>
				transaction(async (txn) => {
					opened();

					try {
						return await closure(txn);
					} finally {
						closed();
					}
				});
		}),
	);

/**
 * The Web Crypto calls made while a watched transaction was open, by name, in order: each call's
 * place among every mock call, against where each transaction opened and closed.
 */
const calledInside = (
	opened: Marks,
	closed: Marks,
	calls: ReadonlyArray<readonly [string, ReadonlyArray<number>]>,
) => {
	const events = [
		...opened.mock.invocationCallOrder.map((at) => ({ at, step: 1, name: "" })),
		...closed.mock.invocationCallOrder.map((at) => ({ at, step: -1, name: "" })),
		...calls.flatMap(([name, order]) => order.map((at) => ({ at, step: 0, name }))),
	].toSorted((a, b) => a.at - b.at);

	const inside: Array<string> = [];
	let open = 0;

	for (const { step, name } of events) {
		open += step;

		if (step === 0 && open > 0) {
			inside.push(name);
		}
	}

	return inside;
};

/** What a call died of, as its message, or why it didn't die. */
const defectOf = <A, E>(exit: Exit.Exit<A, E>) => {
	if (Exit.isSuccess(exit)) {
		return "The call succeeded.";
	}

	const died = exit.cause.reasons.find(Cause.isDieReason);

	return Predicate.isError(died?.defect) ? died.defect.message : "The call failed without dying.";
};

/**
 * Two first writes by Ada's agents on `board`, inside its object, as the platform may interleave
 * them: the second asks to write while the first is sealing, before its transaction. With `lock`,
 * each takes the board's write lock, as every operation of the board's does; with `no lock`, each is
 * let write with no lock taken, which no operation of the board's is, and the first waits for the
 * second to have written. Answers how the first ended, how many times it sealed, the keys stored and
 * the entries written.
 */
const interleaved = (board: BoardEnvelope, held: "lock" | "no lock") =>
	Effect.andThen(head(board), () =>
		Effect.promise(() =>
			runInDurableObject(stubOf(board), (_board, state) =>
				Effect.runPromise(
					Effect.gen(function* () {
						const lock = yield* WriteLock;
						const firstSealed = yield* Deferred.make<void>();
						const secondAsked = yield* Deferred.make<void>();
						const secondWrote = yield* Deferred.make<void>();
						let tries = 0;

						const asHeld = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
							held === "lock"
								? lock.run(effect)
								: Effect.provideService(effect, Writing, Writing.of({ held: true }));

						const write = (author: string) => (written: Sealed) =>
							Effect.flatMap(Entries, (entries) =>
								entries.append(
									{ kind: "reply", thread: 1, author, person: ADA.id, to: [], sealed: written },
									0,
								),
							);

						const first = asHeld(
							sealing(
								ADA.id,
								(sealer) =>
									Effect.gen(function* () {
										tries += 1;

										const written = yield* sealEntry(sealer, sealer.head + 1, {
											kind: "reply",
											person: ADA,
											text: "first",
										});

										yield* Deferred.succeed(firstSealed, undefined);
										yield* Deferred.await(secondAsked);

										// Under the lock, long enough for the second to write, were it let in.
										yield* held === "lock"
											? Effect.sleep("50 millis")
											: Deferred.await(secondWrote);

										return written;
									}),
								write("first"),
							),
						);

						const second = Deferred.await(firstSealed).pipe(
							Effect.andThen(Deferred.succeed(secondAsked, undefined)),
							Effect.andThen(
								asHeld(
									sealing(
										ADA.id,
										(sealer) =>
											sealEntry(sealer, sealer.head + 1, {
												kind: "reply",
												person: ADA,
												text: "second",
											}),
										write("second"),
									),
								),
							),
							Effect.andThen(Deferred.succeed(secondWrote, undefined)),
						);

						const [exit] = yield* Effect.all([Effect.exit(first), second], {
							concurrency: "unbounded",
						});

						return {
							exit,
							attempts: tries,
							keys: state.storage.sql.exec("SELECT * FROM person_keys").toArray(),
							sealed: state.storage.sql
								.exec("SELECT seq, author, body FROM entries ORDER BY seq")
								.toArray(),
						};
					}).pipe(
						Effect.provide(
							Layer.mergeAll(
								Entries.layer.pipe(Layer.provideMerge(Recipients.layer)),
								Owed.layer,
								Layer.succeed(Wakes, noWakes()),
								Keys.layer(masterOf(env), { space: board.space, board: board.board }),
								Transactions.layer,
								WriteLock.layer,
							).pipe(
								Layer.provide(SqliteClient.layer({ storage: state.storage })),
								Layer.merge(
									Layer.succeed(
										Host,
										Host.of({
											arm: () => Effect.void,
											schedule: () => Effect.void,
											lease: NAME_LEASE_MS,
										}),
									),
								),
							),
						),
					),
				),
			),
		),
	);

describe("keys", () => {
	it.live("stores no text in the clear, in any column, at any time", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const builder = yield* tokenVia(bo, "alpha", "builder");

			// Ada waits on a label's value no thread carries yet, as a task and as a held call.
			const taskId = yield* startWaitVia(ada, {
				as: reviewer,
				everything: true,
				label: `stage=${LABEL}`,
			});

			const held = holding(callerIn(space, ADA), {
				board: "alpha",
				everything: true,
				label: `stage=${LABEL}`,
			});

			yield* held.open;
			expect(yield* inClear(alpha)).toEqual([]);

			const attachments = yield* attachmentsOf(alpha);
			expect(attachments).toHaveLength(1);
			expect(attachments[0]).not.toContain(LABEL);
			expect(attachments[0]).toMatch(/"label":"stage=[0-9a-f]{64}"/);

			// Her post, with the label: the held wait matches it by the value's index.
			const { thread } = yield* postVia(ada, {
				as: reviewer,
				text: POST,
				labels: { stage: LABEL },
			});

			expect(yield* inClear(alpha)).toEqual([]);
			expect(writingOn(yield* waited(held.call))).toMatchObject([
				{ kind: "post", text: POST, person: ADA },
				{ kind: "labels", set: { stage: LABEL } },
			]);

			// The task completed, and what it came to is opened as it is read, and kept nowhere.
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");
			const result = yield* waitResultVia(ada, taskId);
			expect(result === null ? [] : writingOn(result)).toContainEqual(
				expect.objectContaining({ kind: "post", text: POST }),
			);
			expect(yield* inClear(alpha)).toEqual([]);

			// A reply with a label change, Bo's change to her label, and her release with a reply.
			yield* postVia(ada, { as: reviewer, thread, text: REPLY, labels: { review: RELABEL } });
			expect(yield* inClear(alpha)).toEqual([]);
			yield* postVia(bo, { as: builder, thread, labels: { stage: "shipped" } });
			expect(yield* inClear(alpha)).toEqual([]);
			yield* releaseVia(ada, { as: reviewer, thread, text: PARTING });
			expect(yield* inClear(alpha)).toEqual([]);

			// Every table was looked in, the keys' own included.
			const { tables } = yield* readable(alpha, SECRETS);
			expect(tables).toEqual(
				expect.arrayContaining([
					"entries",
					"threads",
					"thread_labels",
					"wait_tasks",
					"person_keys",
					"board_keys",
				]),
			);
		}),
	);

	it.live("reads back what was written, through every read path", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const claimed = yield* claimVia(bo, { board: "alpha", name: "builder" });
			const builder = claimed.token;
			const taskId = yield* startWaitVia(bo, { as: builder });

			const posted = yield* postVia(ada, {
				as: reviewer,
				text: POST,
				to: ["builder"],
				labels: { stage: LABEL },
			});

			yield* postVia(bo, { as: builder, thread: posted.thread, text: "Seen" });

			const last = yield* postVia(ada, {
				as: reviewer,
				thread: posted.thread,
				text: REPLY,
				labels: { review: RELABEL },
			});

			const written = [
				{ kind: "post", author: "reviewer", person: ADA, text: POST },
				{ kind: "labels", author: "reviewer", set: { stage: LABEL }, unset: [] },
				{ kind: "reply", author: "builder", person: BO, text: "Seen" },
				{ kind: "reply", author: "reviewer", person: ADA, text: REPLY },
				{ kind: "labels", author: "reviewer", set: { review: RELABEL }, unset: [] },
			];

			const standing = {
				id: posted.thread,
				title: TITLE,
				startedBy: "reviewer",
				to: ["builder"],
				labels: { stage: LABEL, review: RELABEL },
				lastSeq: last.seq + 1,
			};

			// The board, read whole.
			const page = yield* readVia(bo, { board: "alpha" });
			expect(writingOn(page)).toEqual(written);
			expect(page.threads).toEqual([standing]);

			// A wait task's page: what reached the name, Ada's post and her reply, formed as it is fetched.
			expect(yield* checkWaitVia(bo, taskId, briefly())).toBe("completed");
			const result = yield* waitResultVia(bo, taskId);
			expect(result === null ? null : writingOn(result)).toEqual([written[0], written[3]]);
			expect(result?.threads).toEqual([standing]);

			// Read for a name: everything owed to it, the task's page not yet acknowledged.
			const forBuilder = yield* readVia(bo, { for: builder });
			expect(writingOn(forBuilder)).toEqual([written[0], written[3]]);
			expect(forBuilder.threads).toEqual([standing]);

			// A held wait's page, answered at once: with a known ack, what the read showed comes once more.
			const held = yield* waitVia(bo, { as: builder, ack: receiptOf(claimed) }, briefly());
			expect(writingOn(held)).toEqual([written[0], written[3]]);
			expect(held.threads).toEqual([standing]);

			// Evicted, the board opens it all again with the keys it reads back from its storage.
			yield* Effect.promise(() => evictDurableObject(stubOf(alpha)));
			expect(yield* readVia(bo, { board: "alpha" })).toEqual(page);
		}),
	);

	it.live("filters by a label value through its keyed index", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const bo = callerIn(space, BO);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			const builder = yield* tokenVia(bo, "alpha", "builder");

			const first = yield* postVia(ada, { as: reviewer, text: "A", labels: { stage: LABEL } });
			const other = yield* postVia(ada, { as: reviewer, text: "B", labels: { stage: "other" } });
			const same = yield* postVia(bo, { as: builder, text: "C", labels: { stage: LABEL } });

			expect(threadsOf(yield* readVia(bo, { board: "alpha", label: `stage=${LABEL}` }))).toEqual([
				first.thread,
				same.thread,
			]);
			expect(threadsOf(yield* readVia(bo, { board: "alpha", label: "stage=other" }))).toEqual([
				other.thread,
			]);
			expect(threadsOf(yield* readVia(bo, { board: "alpha", label: "stage" }))).toEqual([
				first.thread,
				other.thread,
				same.thread,
			]);
			expect(writingOn(yield* readVia(bo, { board: "alpha", label: "stage=none" }))).toEqual([]);

			// Each value is stored sealed, beside its index, which is the same for the same value,
			// whoever set it, and differs between values.
			const labels = yield* rowsOf(alpha, "thread_labels");

			const indexOf = (thread: string) =>
				labels.find((row) => threadId(Number(row["thread"])) === thread)?.["value_index"];

			for (const row of labels) {
				expect(row["value"]).toBeInstanceOf(ArrayBuffer);
				expect(row["value_index"]).toMatch(/^[0-9a-f]{64}$/);
			}

			expect(indexOf(first.thread)).toBe(indexOf(same.thread));
			expect(indexOf(other.thread)).not.toBe(indexOf(first.thread));

			// Another board keys its index with a key of its own, so the same value has another index.
			const beta = boardIn(space, "beta");
			const onBeta = yield* tokenVia(ada, "beta", "reviewer");
			yield* postVia(ada, { as: onBeta, text: "A", labels: { stage: LABEL } });
			const [elsewhere] = yield* rowsOf(beta, "thread_labels");
			expect(elsewhere?.["value_index"]).toMatch(/^[0-9a-f]{64}$/);
			expect(elsewhere?.["value_index"]).not.toBe(indexOf(first.thread));

			// A wait task on a value no thread carries yet keeps its index alone, and completes when a
			// thread comes to carry it.
			const later = "a-value-nobody-has-set";

			const taskId = yield* startWaitVia(ada, {
				as: reviewer,
				everything: true,
				label: `stage=${later}`,
			});

			const [task] = yield* rowsOf(alpha, "wait_tasks");
			expect(task?.["label"]).toMatch(/^stage=[0-9a-f]{64}$/);
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("working");

			const labelled = yield* postVia(bo, { as: builder, text: "D", labels: { stage: later } });
			expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");

			const result = yield* waitResultVia(ada, taskId);
			expect(result?.threads.map(({ id }) => id)).toEqual([labelled.thread]);
			expect(result?.threads[0]?.labels).toEqual({ stage: later });
		}),
	);

	it.effect("indexes a value under its key, so one value under two keys indexes apart", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");

			const both = yield* postVia(ada, {
				as: reviewer,
				text: "A",
				labels: { stage: LABEL, phase: LABEL },
			});

			const indexes = (yield* rowsOf(alpha, "thread_labels")).map(
				({ key, value_index }) => [key, value_index] as const,
			);

			expect(new Set(indexes.map(([key]) => key))).toEqual(new Set(["phase", "stage"]));
			expect(new Set(indexes.map(([, index]) => index)).size).toBe(2);

			// Each filters by its own key's index alone.
			const other = yield* postVia(ada, { as: reviewer, text: "B", labels: { stage: LABEL } });

			expect(threadsOf(yield* readVia(ada, { board: "alpha", label: `phase=${LABEL}` }))).toEqual([
				both.thread,
			]);
			expect(threadsOf(yield* readVia(ada, { board: "alpha", label: `stage=${LABEL}` }))).toEqual([
				both.thread,
				other.thread,
			]);
		}),
	);

	it.effect("reads a board by a label's value before any label was set, making no index key", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const alpha = boardIn(space, "alpha");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
			yield* postVia(ada, { as: reviewer, text: "Nothing labelled" });

			for (const label of [`stage=${LABEL}`, "stage"]) {
				expect(writingOn(yield* readVia(ada, { board: "alpha", label }))).toEqual([]);
			}

			expect(yield* rowsOf(alpha, "board_keys")).toEqual([]);
		}),
	);

	it.live("gives one key per person per board when two first writes interleave", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const names = ["first", "second", "third", "fourth"];
			const boards = ["one", "two", "three", "four", "five", "six"];

			// Every name claimed first: a claim seals nothing, so no key is made yet.
			const writers = yield* Effect.forEach(boards, (board) =>
				Effect.forEach(names, (name) =>
					Effect.map(tokenVia(ada, board, name), (token) => ({ board, name, token })),
				),
			);

			for (const board of boards) {
				expect(yield* rowsOf(boardIn(space, board), "person_keys")).toEqual([]);
			}

			// Then every name's first post at once, on every board.
			yield* Effect.forEach(
				writers.flat(),
				({ board, name, token }) => postVia(ada, { as: token, text: `${name} on ${board}` }),
				{ concurrency: "unbounded", discard: true },
			);

			for (const board of boards) {
				const keys = yield* rowsOf(boardIn(space, board), "person_keys");
				expect(keys.map(({ person }) => person)).toEqual([ADA.id]);

				// What each wrote was sealed under the one key stored, so each opens.
				const page = yield* readVia(ada, { board });

				expect(
					writingOn(page)
						.map((entry) => ("text" in entry ? entry.text : ""))
						.toSorted(),
				).toEqual(names.map((name) => `${name} on ${board}`).toSorted());
			}

			// The platform lets another call in while a write seals, between its sealing and its
			// transaction: here a second first write asks to write just then, on a real board's own
			// storage. Holding the board's write lock, the first writes before it, sealed once.
			const locked = yield* interleaved(boardIn(space, "interleaved"), "lock");

			expect(Exit.isSuccess(locked.exit)).toBe(true);
			expect(locked.attempts).toBe(1);
			expect(locked.keys.map(({ person }) => person)).toEqual([ADA.id]);
			expect(locked.sealed.map(({ seq, author }) => [seq, author])).toEqual([
				[1, "first"],
				[2, "second"],
			]);

			for (const { seq, author, body } of locked.sealed) {
				expect(
					yield* Effect.promise(() =>
						openWith(
							bytesOf(locked.keys[0]?.["wrapped"]),
							{ board: boardIn(space, "interleaved"), column: "entries.body", row: [Number(seq)] },
							bytesOf(body),
						),
					),
				).toBe(author);
			}

			// Held without the lock, the second writes in between, and the first's transaction finds
			// the board moved on and its person's key stored: it dies, and writes nothing.
			const unlocked = yield* interleaved(boardIn(space, "unlocked"), "no lock");
			expect(unlocked.attempts).toBe(1);
			expect(defectOf(unlocked.exit)).toBe(
				"A write found the board moved on since its sealing: something wrote without the lock.",
			);
			expect(unlocked.keys.map(({ person }) => person)).toEqual([ADA.id]);
			expect(unlocked.sealed.map(({ seq, author }) => [seq, author])).toEqual([[1, "second"]]);
		}),
	);

	it.effect("refuses a ciphertext moved to another row", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const ada = callerIn(space, ADA);
			const alpha = boardIn(space, "alpha");
			const beta = boardIn(space, "beta");
			const reviewer = yield* tokenVia(ada, "alpha", "reviewer"); // 1
			const onBeta = yield* tokenVia(ada, "beta", "reviewer"); // 1

			const posted = yield* postVia(ada, { as: reviewer, text: POST }); // 2 opened, 3
			const second = yield* postVia(ada, { as: reviewer, text: "Another thread" }); // 4

			const one = yield* postVia(ada, { as: reviewer, thread: posted.thread, text: REPLY }); // 5
			const two = yield* postVia(ada, { as: reviewer, thread: posted.thread, text: "Two" }); // 6
			yield* postVia(ada, { as: onBeta, text: "Beta's own" }); // 2 opened, 3
			const intact = yield* read(alpha);

			/** What reading `board` died saying, once `move` moved a value, which `back` puts back. */
			const movedThenRead = (board: BoardEnvelope, move: string, back: string) =>
				Effect.gen(function* () {
					yield* exec(board, move);
					const exit = yield* Effect.exit(read(board));
					yield* exec(board, back);

					return diedSaying(exit);
				});

			const entries = yield* rowsOf(alpha, "entries");
			const threads = yield* rowsOf(alpha, "threads");
			const entryAt = (seq: number) => rowWhere(entries, "seq", seq);
			const threadAt = (id: number) => rowWhere(threads, "id", id);

			// A reply's text over another reply's, under the same key, in the same column.
			expect(
				yield* movedThenRead(
					alpha,
					`UPDATE entries SET body = ${blob(entryAt(one.seq)?.["body"])} WHERE seq = ${two.seq}`,
					`UPDATE entries SET body = ${blob(entryAt(two.seq)?.["body"])} WHERE seq = ${two.seq}`,
				),
			).toMatch(/can't be opened/);

			// A text into the name column of its own row.
			expect(
				yield* movedThenRead(
					alpha,
					`UPDATE entries SET person_name = body WHERE seq = ${one.seq}`,
					`UPDATE entries SET person_name = ${blob(entryAt(one.seq)?.["person_name"])} WHERE seq = ${one.seq}`,
				),
			).toMatch(/can't be opened/);

			// A thread's title over another thread's.
			expect(
				yield* movedThenRead(
					alpha,
					`UPDATE threads SET title = ${blob(threadAt(posted.seq)?.["title"])} WHERE id = ${second.seq}`,
					`UPDATE threads SET title = ${blob(threadAt(second.seq)?.["title"])} WHERE id = ${second.seq}`,
				),
			).toMatch(/can't be opened/);

			// The same rows on another board, with the same person's key copied over with them: Ada's
			// first post here and on beta are each seq 3, in thread 3.
			/** Puts a first post's name and text, its title and its key on beta, and evicts it. */
			const putOnBeta = (first: Effect.Success<ReturnType<typeof firstOn>>) =>
				Effect.gen(function* () {
					yield* exec(
						beta,
						`UPDATE entries SET person_name = ${blob(first.post?.["person_name"])}, body = ${blob(first.post?.["body"])} WHERE seq = 3`,
					);
					yield* exec(
						beta,
						`UPDATE threads SET title = ${blob(first.thread?.["title"])} WHERE id = 3`,
					);
					yield* exec(beta, `UPDATE person_keys SET wrapped = ${blob(first.key?.["wrapped"])}`);
					// Evicted, beta reads the key it is given, rather than the one it keeps in memory.
					yield* Effect.promise(() => evictDurableObject(stubOf(beta)));
				});

			const own = yield* firstOn(beta);

			yield* putOnBeta(yield* firstOn(alpha));
			const elsewhere = yield* Effect.exit(read(beta));
			yield* putOnBeta(own);
			expect(diedSaying(elsewhere)).toMatch(/can't be opened/);

			// Every value back where it was written, each opens again.
			expect(yield* read(alpha)).toEqual(intact);
			expect(writingOn(yield* read(beta))).toEqual([
				{ kind: "post", author: "reviewer", person: ADA, text: "Beta's own" },
			]);
		}),
	);

	it.effect("refuses to start without a valid MESSAGES_KEY", () =>
		Effect.gen(function* () {
			const space = freshSpace();

			// Unset, empty, not base64, and the base64 of 16 bytes and of 33 (worker.ts).
			for (const how of ["unset", "empty", "garbled", "short", "long"]) {
				const envelope = boardIn(space, how);
				const board = exports.MiskeyedBoard.getByName(boardName(space, how));

				const refused = yield* Effect.flip(
					Effect.tryPromise(async () => {
						await board.call("head", undefined, envelope);
					}),
				);

				const said = Predicate.isError(refused.cause) ? refused.cause.message : "";

				expect(said, how).toContain("MESSAGES_KEY must be set, to the base64 of 32 random bytes");
				// It says what is wrong, and never what the deployment set.
				expect(said).not.toContain("not base64 at all");
				expect(said).not.toContain("Z+mF+d6RwMo");
			}

			// A board given the deployment's key starts, and answers.
			expect(yield* head(boardIn(space, "keyed"))).toBe(0);
		}),
	);

	it.effect("gives back text that begins with a byte order mark as it was written", () =>
		Effect.gen(function* () {
			const space = freshSpace();
			const marked: Person = { id: "marked", name: `${BOM}Marked` };
			const agent = callerIn(space, marked);
			const alpha = boardIn(space, "alpha");
			const writer = yield* tokenVia(agent, "alpha", "writer");
			const text = `${BOM}A post that begins with a byte order mark`;
			const value = `${BOM}stage-two`;

			const posted = yield* postVia(agent, { as: writer, text, labels: { stage: value } });
			const page = yield* readVia(agent, { board: "alpha" });

			// Its text, its person's name and its label's value, each as written, the mark kept.
			expect(page.entries.find(({ seq }) => seq === posted.seq)).toMatchObject({
				kind: "post",
				text,
				person: marked,
			});
			expect(page.threads.find(({ id }) => id === posted.thread)?.labels).toEqual({ stage: value });

			// The label set again to the value it was shown with is no change, and nothing is written.
			const shown = page.threads.find(({ id }) => id === posted.thread)?.labels["stage"] ?? "";
			yield* postVia(agent, { as: writer, thread: posted.thread, labels: { stage: shown } });
			expect(yield* head(alpha)).toBe(page.head);

			// The format as the tests read it keeps the mark too.
			const key = (yield* rowsOf(alpha, "person_keys"))[0];
			const stored = rowWhere(yield* rowsOf(alpha, "entries"), "seq", posted.seq);

			expect(
				yield* Effect.promise(() =>
					openWith(
						bytesOf(key?.["wrapped"]),
						{ board: alpha, column: "entries.body", row: [posted.seq] },
						bytesOf(stored?.["body"]),
					),
				),
			).toBe(text);
		}),
	);

	it.live(
		"runs no Web Crypto inside a storage transaction, on any path that names its holder",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const ada = callerIn(space, ADA);
				const alpha = boardIn(space, "alpha");
				const reviewer = yield* tokenVia(ada, "alpha", "reviewer");
				const opened = vi.fn<() => void>();
				const closed = vi.fn<() => void>();

				yield* watchTransactions(alpha, opened, closed);

				// On the prototype, which every caller's `crypto.subtle` shares.
				const spies = WEB_CRYPTO.map(
					(name) => [name, vi.spyOn(SubtleCrypto.prototype, name)] as const,
				);

				// What each was called for, read before the spies are restored, which forgets their calls.
				const calls = yield* Effect.gen(function* () {
					// Every call that names its holder by its token: a post that opens the board, a reply with
					// a label, a thread claimed, a read and a wait for the name, a wait task as it, a thread let
					// go of with a parting reply, and the name let go of; and the reads that open what they
					// found, or index a label's value, near their transactions: the task's check and its
					// page, and a read by a label's value.
					const posted = yield* postVia(ada, {
						as: reviewer,
						text: POST,
						labels: { stage: LABEL },
					});

					yield* postVia(ada, {
						as: reviewer,
						thread: posted.thread,
						text: REPLY,
						labels: { stage: RELABEL },
					});
					yield* answered(
						core().claim(ada, { as: reviewer, thread: posted.thread }),
						ThreadClaimed,
					);
					const { head: now } = yield* readVia(ada, { for: reviewer });
					yield* waitVia(ada, { as: reviewer, after: now }, briefly());
					const taskId = yield* startWaitVia(ada, { as: reviewer, everything: true });
					yield* releaseVia(ada, { as: reviewer, thread: posted.thread, text: PARTING });
					expect(yield* checkWaitVia(ada, taskId, briefly())).toBe("completed");
					expect((yield* waitResultVia(ada, taskId))?.entries.length).toBeGreaterThan(0);

					expect(
						threadsOf(yield* readVia(ada, { board: "alpha", label: `stage=${RELABEL}` })),
					).toEqual([posted.thread]);

					yield* releaseVia(ada, { as: reviewer });

					return spies.map(([name, spy]) => [name, [...spy.mock.invocationCallOrder]] as const);
				}).pipe(Effect.ensuring(Effect.sync(() => spies.forEach(([, spy]) => spy.mockRestore()))));

				const countOf = (name: string) => calls.find(([called]) => called === name)?.[1].length;

				// The watch saw the board's transactions, and the calls it is for: a token's hash among them.
				expect(opened.mock.calls.length).toBeGreaterThan(8);
				expect(closed.mock.calls.length).toBe(opened.mock.calls.length);
				expect(countOf("digest")).toBeGreaterThan(8);
				expect(countOf("encrypt")).toBeGreaterThan(0);
				expect(countOf("decrypt")).toBeGreaterThan(0);
				expect(countOf("sign")).toBeGreaterThan(0);

				expect(calledInside(opened, closed, calls)).toEqual([]);
			}),
	);
});
