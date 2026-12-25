import { SqliteClient } from "@effect/sql-sqlite-do";
import { describe, expect, it } from "@effect/vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Cause, Effect, Exit, Fiber, Layer, Option, Predicate, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { vi } from "vitest";
import { Claimed, Page, ThreadClaimed } from "../../src/contract/schema.ts";
import type { Entry, Person } from "../../src/contract/schema.ts";
import { Entries, WriteLock } from "../../src/core/board/entries.ts";
import { noWakes, Recipients, Wakes } from "../../src/core/board/projection.ts";
import { Owed } from "../../src/core/board/owed.ts";
import { Keys, masterOf } from "../../src/core/board/keys.ts";
import { Lives } from "../../src/core/board/live.ts";
import type { Following } from "../../src/core/board/live.ts";
import { Host } from "../../src/core/board/host.ts";
import { Caller, Names, ThisBoard } from "../../src/core/board/names.ts";
import { read as readOn, removePerson } from "../../src/core/board/operations.ts";
import { Threads } from "../../src/core/board/threads.ts";
import { waited as lookOn, waitResult as resultOn, WaitTasks } from "../../src/core/board/waits.ts";
import { PauseWords } from "../../src/core/pause-words.ts";
import { Transactions } from "../../src/core/storage.ts";
import { Waits } from "../../src/core/waiting.ts";
import type { Waiting } from "../../src/core/waiting.ts";
import {
	BoardInvalid,
	EntryNotRemovable,
	NameNotHeld,
	NameOwned,
} from "../../src/domain/errors.ts";
import { refusalOf as refusalAnswer } from "../../src/domain/refusals.ts";
import { NAME_LEASE_MS, REMOVED_KEEP_MS } from "../../src/domain/limits.ts";
import type { MessagesCaller, Wait } from "../../src/rpc/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import {
	ADA,
	agent,
	BO,
	bytesOf,
	call,
	freshBoard,
	openWith,
	post,
	readable,
	rowsOf,
	stubOf,
	writers,
} from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { hangAt } from "./landing.ts";
import {
	callerIn,
	answered,
	boardIn,
	checkWaitVia,
	claimVia,
	core,
	directoryRows,
	freshSpace,
	holding,
	postVia,
	readVia,
	releaseVia,
	startWaitVia,
	tokenVia,
	until,
	waited,
} from "./messages.ts";
import { owedSeqs, query, receiptOf } from "./owed.ts";

/**
 * A person removed from a workspace leaves nothing of theirs readable on its boards: every post,
 * reply and label change their agents wrote is erased where it stands, its seq kept, so others'
 * replies stay and every reader's cursor holds; the labels their agents set come off; and every name
 * they owned is freed. One entry can be removed the same way, by the person whose agent wrote it
 * (docs/messages.md, "The history" and "When someone leaves").
 */

const DAY = 86_400_000;

/** A wait that holds a moment only. */
const briefly: Wait = { budgetMs: 300, keepAliveMs: 100, progress: async () => {} };

/** What every text Ada's agents write here carries, so a scan finds any of it left. */
const SECRET = "ada-secret";

/**
 * A workspace no test has touched, its clock held a day ahead, so the alarm a claim sets is a day out
 * in real time, and runs only when a test runs it, with one of Ada's agents and one of Bo's in it.
 */
const heldSpace = () => {
	const space = freshSpace();
	const start = Date.now() + DAY;
	holdWorkspace(space, start);

	return { space, start, ada: callerIn(space, ADA), bo: callerIn(space, BO) };
};

/**
 * A board where Ada's `reviewer` started a thread addressed to Bo's `builder`, labelled it, and
 * replied in it after Bo's agent did; Bo's agent started a thread of its own, which Ada's agent
 * labelled, and claimed. Answers the tokens and what each wrote.
 */
const populated = (ada: MessagesCaller, bo: MessagesCaller, board = "alpha") =>
	Effect.gen(function* () {
		const reviewer = yield* tokenVia(ada, board, "reviewer");
		const builder = yield* tokenVia(bo, board, "builder");

		const adaPost = yield* postVia(ada, {
			as: reviewer,
			text: `${SECRET} in a post\nand its body`,
			to: ["builder"],
			labels: { [`${SECRET}-key`]: `${SECRET} label` },
		});

		const boReply = yield* postVia(bo, {
			as: builder,
			thread: adaPost.thread,
			text: "The builder's answer",
		});

		const adaReply = yield* postVia(ada, {
			as: reviewer,
			thread: adaPost.thread,
			text: `${SECRET} in a reply`,
		});

		const boPost = yield* postVia(bo, { as: builder, text: "The builder's own thread" });

		yield* postVia(ada, {
			as: reviewer,
			thread: boPost.thread,
			labels: { state: `${SECRET} state` },
		});

		yield* answered(core().claim(ada, { as: reviewer, thread: boPost.thread }), ThreadClaimed);

		return { reviewer, builder, adaPost, boReply, adaReply, boPost };
	});

/** The person `person` removed from the workspace `space`, by a host. */
const removing = (space: string, person: string) =>
	Effect.promise(() => core().removePerson(space, person));

/** The names Ada owns on a board, held or not, read inside its object. */
const ownedByAda = (board: BoardEnvelope) =>
	Effect.map(rowsOf(board, "names"), (names) =>
		names.filter(({ owner }) => owner === ADA.id).map(({ name }) => name),
	);

/** Removes the post or the reply at `seq` on `board`, as `caller`, through the core. */
const removeVia = (caller: MessagesCaller, seq: number, board = "alpha") =>
	answered(core().removeEntry(caller, board, seq), Schema.Null);

/**
 * What a removal was refused with; one that went ahead fails the test, saying so, rather than
 * leaving its answer to be read as a refusal.
 */
const refusalOf = <A, E>(removal: Effect.Effect<A, E>) =>
	Effect.flip(
		Effect.flatMap(removal, (answer) =>
			Effect.die(new Error(`The removal went ahead, answering ${JSON.stringify(answer)}.`)),
		),
	);

/** The removed entries of a page: which entry each says went, and why. */
const removalsIn = (page: Page) =>
	page.entries.flatMap((entry: Entry) =>
		entry.kind === "removed" ? [{ removedSeq: entry.removedSeq, reason: entry.reason }] : [],
	);

/** What the board's reads run on, as `midRead` gives them. */
type Stores =
	| Entries
	| Threads
	| Names
	| WaitTasks
	| Recipients
	| Owed
	| Wakes
	| Transactions
	| WriteLock
	| Keys
	| Host
	| Caller
	| ThisBoard
	| Waiting
	| Following;

/**
 * The board's stores, as its operations run on them inside its object, as one of Ada's agents
 * reading `reads`, its keys the board's own as `keys` wraps them.
 */
const storesIn = (
	board: BoardEnvelope,
	state: DurableObjectState,
	keys: (real: Keys["Service"]) => Keys["Service"],
	reads: number,
) =>
	Layer.mergeAll(
		Entries.layer.pipe(Layer.provideMerge(Recipients.layer)),
		Owed.layer,
		Layer.succeed(Wakes, noWakes()),
		Threads.layer,
		Names.layer,
		PauseWords.layer,
		WaitTasks.layer,
		Transactions.layer,
		WriteLock.layer,
		Layer.effect(Keys, Effect.map(Keys, keys)).pipe(
			Layer.provide(Keys.layer(masterOf(env), { space: board.space, board: board.board })),
		),
	).pipe(
		Layer.provide(SqliteClient.layer({ storage: state.storage })),
		Layer.merge(
			Layer.succeed(
				Host,
				Host.of({ arm: () => Effect.void, schedule: () => Effect.void, lease: NAME_LEASE_MS }),
			),
		),
		Layer.merge(Layer.succeed(Caller, Caller.of({ person: ADA, reads }))),
		Layer.merge(Layer.succeed(ThisBoard, ThisBoard.of({ space: board.space, board: board.board }))),
		Layer.merge(new Waits(state).layer),
		Layer.merge(new Lives(state).layer),
	);

/**
 * Runs `effect` inside the board `board`'s object, on its own stores, as one of Ada's agents, as its
 * operations run, but for its keys: the first opener a read takes answers nothing for every value it
 * is asked to open, as one answers for a person removed between the read's transaction and its
 * opening, so every entry an agent wrote in that read's page is left out, though no removal took
 * any row away. Every opener after it is the board's own.
 */
const midRead = <A, E>(board: BoardEnvelope, effect: Effect.Effect<A, E, Stores>) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			let openers = 0;

			const keys = (real: Keys["Service"]) =>
				Keys.of({
					...real,
					opener: Effect.suspend(() => {
						openers += 1;

						return openers === 1
							? Effect.succeed((values: ReadonlyArray<unknown>) =>
									Effect.succeed(values.map(() => Option.none<string>())),
								)
							: real.opener;
					}),
				});

			return Effect.runPromise(effect.pipe(Effect.provide(storesIn(board, state, keys, 2))));
		}),
	);

/**
 * Runs `effect` inside the board `board`'s object, on its own stores, as one of Ada's agents reading
 * `reads`, every opener the board's own, but that the first time anything a read found is opened, the
 * person `person` is removed from the board first, on the same stores (`removePerson`): what the
 * read's transaction found of theirs is erased, and their key with it, before it opens, as a removal
 * landing between a read's transaction and its opening does. With `beside`, that effect then starts
 * alongside, on the same stores, as a call landing in the same moment does, and has 100 ms to run
 * before the read goes on; what it came to is answered beside the read's.
 */
const midReadOf = <A, E, B, F>(
	board: BoardEnvelope,
	person: string,
	effect: Effect.Effect<A, E, Stores>,
	beside: Effect.Effect<B, F, Stores> | undefined,
	reads: number,
) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			let opened = 0;
			let removal: Effect.Effect<unknown> = Effect.die(new Error("The stores aren't built yet."));

			const keys = (real: Keys["Service"]) =>
				Keys.of({
					...real,
					opener: Effect.map(
						real.opener,
						(open) => (values) =>
							Effect.suspend(() => {
								opened += 1;

								return opened === 1 ? Effect.andThen(removal, open(values)) : open(values);
							}),
					),
				});

			return Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const stores = yield* Layer.build(storesIn(board, state, keys, reads));
						const besides: Array<Fiber.Fiber<B, F>> = [];

						// Run holding the board's write lock, as the board runs every removal.
						const removed = Effect.provideContext(
							Effect.flatMap(WriteLock, (lock) => lock.run(removePerson({ person }))),
							stores,
						);

						const started =
							beside === undefined
								? Effect.void
								: Effect.andThen(
										Effect.tap(Effect.forkDetach(Effect.provideContext(beside, stores)), (fiber) =>
											Effect.sync(() => besides.push(fiber)),
										),
										Effect.sleep("100 millis"),
									);

						removal = Effect.andThen(removed, started);

						const result = yield* Effect.provideContext(effect, stores);
						const [fiber] = besides;

						return { result, beside: fiber === undefined ? undefined : yield* Fiber.join(fiber) };
					}),
				),
			);
		}),
	);

/** `effect` run with a removal of `person` landing as it opens what it read (`midReadOf`). */
const removedMidRead = <A, E>(
	board: BoardEnvelope,
	person: string,
	effect: Effect.Effect<A, E, Stores>,
	reads = 2,
) => Effect.map(midReadOf(board, person, effect, undefined, reads), ({ result }) => result);

/**
 * `effect` run with a removal of `person` landing as it opens what it read, and `beside` started in
 * that moment (`midReadOf`): what each came to.
 */
const removedMidReadBeside = <A, E, B, F>(
	board: BoardEnvelope,
	person: string,
	effect: Effect.Effect<A, E, Stores>,
	beside: Effect.Effect<B, F, Stores>,
) => midReadOf(board, person, effect, beside, 2);

/** The seqs of a page's entries; none for no page. */
const seqsOf = (page: Page | null) => (page === null ? [] : page.entries.map(({ seq }) => seq));

/** What the board answers a wait task started with. */
const StartedTask = Schema.Struct({ taskId: Schema.String, createdAt: Schema.Number });

/** What the board answers a wait task's check with, as far as a test reads it. */
const CheckedTask = Schema.NullOr(Schema.Struct({ status: Schema.String }));

/** A board with 101 posts for the reviewer: a page of 100 owed with more after it, then one. */
const owing = (name: string) =>
	Effect.gen(function* () {
		const board = freshBoard(name);
		const reviewer = yield* agent(board, "reviewer"); // 1
		const writer = yield* writers(board, 3); // 2 to 4
		const { taskId } = yield* call(board, "startWait", { as: reviewer }, StartedTask);

		yield* Effect.forEach(
			Array.from({ length: 101 }, (_, index) => index),
			(index) => post(board, { as: writer(index), text: `Post ${index}`, to: ["reviewer"] }),
			{ discard: true },
		); // 5 opened, 6 to 106

		return { board, reviewer, taskId };
	});

/** Cy, a third person, whose agent writes to Ada's reviewer beside Bo's. */
const CY: Person = { id: "cy", name: "Cy" };

/** What the receipts a board keeps were each made by. */
const receiptKinds = (board: BoardEnvelope) =>
	Effect.map(rowsOf(board, "receipts"), (rows) => new Set(rows.map(({ how }) => how)));

/**
 * A board where Ada's `reviewer` has started a wait task and is owed 101 posts, 100 by Bo's agents
 * and then one by `last`'s: a page of 100 owed with one after it. Answers the seq of the last.
 */
const owedByBo = (name: string, last: Person) =>
	Effect.gen(function* () {
		const board = freshBoard(name);
		const asBo = { ...board, person: BO };
		const asLast = { ...board, person: last };
		const reviewer = yield* agent(board, "reviewer");
		const writer = yield* writers(asBo, 3);
		const closer = yield* agent(asLast, "closer");
		const { taskId } = yield* call(board, "startWait", { as: reviewer }, StartedTask);

		yield* Effect.forEach(
			Array.from({ length: 100 }, (_, index) => index),
			(index) => post(asBo, { as: writer(index), text: `Post ${index}`, to: ["reviewer"] }),
			{ discard: true },
		);

		const closing = yield* post(asLast, { as: closer, text: "The last post", to: ["reviewer"] });

		return { board, reviewer, taskId, last: closing.seq };
	});

/** The seqs of the rows owed to the reviewer that were handed over, oldest first. */
const handedSeqs = (board: BoardEnvelope) =>
	Effect.map(
		query(
			board,
			"SELECT seq FROM owed WHERE name = 'reviewer' AND handed_epoch IS NOT NULL ORDER BY seq",
		),
		(rows) => rows.map((row) => row["seq"]),
	);

describe("removal", () => {
	it.effect("is refused secure_delete, so removal relies on emptying the row", () =>
		Effect.gen(function* () {
			const board = boardIn(freshSpace(), "alpha");

			const refused = yield* Effect.promise(() =>
				runInDurableObject(stubOf(board), (_board, state) =>
					Effect.runPromise(
						Effect.flatMap(SqlClient.SqlClient, (sql) =>
							Effect.flip(sql`PRAGMA secure_delete = ON`),
						).pipe(Effect.provide(SqliteClient.layer({ storage: state.storage }))),
					),
				),
			);

			expect(refused._tag).toBe("SqlError");
			expect(refused.reason.cause).toMatchObject({
				message: expect.stringContaining("SQLITE_AUTH"),
			});
		}),
	);

	it.live("removes a person's agents' entries in place, keeping every sequence", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const { reviewer, adaPost, boReply, adaReply } = yield* populated(ada, bo);

			// Ada's agent waits on a label of hers, as a task, then, once it has read and acknowledged
			// what its name is owed, as a held call; and Ada herself watches the board.
			const taskId = yield* startWaitVia(ada, { as: reviewer, label: `${SECRET}-key` });
			const { head: after } = yield* readVia(bo, { board: "alpha" });
			const owed = yield* readVia(ada, { for: reviewer });
			const named = holding(ada, { as: reviewer, ack: receiptOf(owed) });
			const watching = holding(callerIn(space), { board: "alpha", everything: true, after });
			yield* named.open;
			yield* watching.open;
			expect(yield* rowsOf(alpha, "wait_tasks")).toHaveLength(1);

			const before = yield* rowsOf(alpha, "entries");
			const adas = before.filter(({ person }) => person === ADA.id).map(({ seq }) => seq);

			// Ada's post, the labels it gave, her reply, and her label change on Bo's thread.
			expect(adas).toHaveLength(4);
			expect(adas).toEqual(expect.arrayContaining([adaPost.seq, adaReply.seq]));

			yield* removing(space, ADA.id);

			// Her waits end, refused as a removed person's calls are, and her task is gone.
			expect(yield* Effect.flip(waited(named.call))).toEqual(refusalAnswer(new NameNotHeld()));
			expect(yield* Effect.flip(waited(watching.call))).toEqual(refusalAnswer(new NameNotHeld()));
			expect(yield* checkWaitVia(ada, taskId, briefly)).toBeNull();
			expect(yield* rowsOf(alpha, "wait_tasks")).toEqual([]);

			const entries = yield* rowsOf(alpha, "entries");

			// Every entry keeps its seq and its kind; Ada's are emptied where they stand.
			expect(entries.slice(0, before.length).map(({ seq, kind }) => ({ seq, kind }))).toEqual(
				before.map(({ seq, kind }) => ({ seq, kind })),
			);

			for (const row of entries.slice(0, before.length)) {
				expect(row).toEqual(
					adas.includes(Number(row["seq"]))
						? {
								...before.find(({ seq }) => seq === row["seq"]),
								body: null,
								data: null,
								author: null,
								person_name: null,
								label_routes: null,
								removed: 1,
							}
						: before.find(({ seq }) => seq === row["seq"]),
				);
			}

			// A read leaves them out, and says each went, oldest first; Bo's reply stays.
			const page = yield* readVia(bo, { board: "alpha" });
			expect(page.entries.filter(({ seq }) => adas.includes(seq))).toEqual([]);
			expect(page.entries.find(({ seq }) => seq === boReply.seq)).toMatchObject({
				kind: "reply",
				text: "The builder's answer",
			});
			expect(removalsIn(page)).toEqual(
				adas.map((removedSeq) => ({ removedSeq, reason: "person_removed" })),
			);

			// Nothing of theirs stays readable, in any of the board's tables.
			const { tables, found } = yield* readable(alpha, [SECRET, ADA.name ?? ""]);

			expect(tables).toEqual(
				expect.arrayContaining([
					"entries",
					"threads",
					"thread_to",
					"thread_labels",
					"names",
					"holders",
					"wait_tasks",
					"person_keys",
					"board_keys",
				]),
			);
			expect(found, "nothing of theirs stays readable").toEqual([]);
			expect((yield* rowsOf(alpha, "person_keys")).map(({ person }) => person)).toEqual([BO.id]);

			// Removing them again changes nothing.
			yield* removing(space, ADA.id);
			expect(yield* rowsOf(alpha, "entries")).toEqual(entries);
		}),
	);

	it.effect("leaves a removed person's earlier ciphertext unreadable", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const { adaPost } = yield* populated(ada, bo);

			// Everything sealed under Ada's key, as the board stored it before her removal: her entries'
			// text, name and label changes, her thread's title, and the label values her agent set.
			const captured = yield* Effect.promise(() =>
				runInDurableObject(stubOf(alpha), (_board, state) => {
					const sql = state.storage.sql;

					const sealed: Array<{ column: string; row: Array<number | string>; value: Uint8Array }> =
						[];

					/** Keeps the value of `column` in `row`, if it is bytes, as a sealed value is. */
					const keep = (
						column: string,
						row: Array<number | string>,
						value: SqlStorageValue | undefined,
					) => {
						const bytes = bytesOf(value);

						if (bytes !== undefined) {
							sealed.push({ column, row, value: bytes });
						}
					};

					for (const row of sql.exec("SELECT * FROM entries WHERE person = ?", ADA.id)) {
						for (const column of ["body", "person_name", "data"]) {
							keep(`entries.${column}`, [Number(row["seq"])], row[column]);
						}
					}

					for (const row of sql.exec("SELECT * FROM threads WHERE person = ?", ADA.id)) {
						keep("threads.title", [Number(row["id"])], row["title"]);
					}

					for (const row of sql.exec(
						"SELECT * FROM thread_labels WHERE set_by_person = ?",
						ADA.id,
					)) {
						const key = Predicate.isString(row["key"]) ? row["key"] : "";

						keep("thread_labels.value", [Number(row["thread"]), key], row["value"]);
					}

					return sealed;
				}),
			);

			const keyed = (yield* rowsOf(alpha, "person_keys")).filter(({ person }) => person === ADA.id);
			const removedPost = (yield* rowsOf(alpha, "entries")).find(({ seq }) => seq === adaPost.seq);

			/** What each captured value opens to with the key `wrapped`: none for one that doesn't open. */
			const openedWith = (wrapped: Uint8Array | undefined) =>
				Effect.promise(() =>
					Promise.all(
						captured.map(({ column, row, value }) =>
							openWith(wrapped, { board: alpha, column, row }, value),
						),
					),
				);

			// Her key opens every one, her name, title, text and label values among them.
			expect(keyed).toHaveLength(1);

			const opened = yield* openedWith(bytesOf(keyed[0]?.["wrapped"]));
			expect(opened).not.toContain(undefined);
			expect(opened).toEqual(
				expect.arrayContaining([
					ADA.name,
					`${SECRET} in a post`,
					`${SECRET} in a post\nand its body`,
					`${SECRET} in a reply`,
					`${SECRET} label`,
					`${SECRET} state`,
				]),
			);

			yield* removing(space, ADA.id);

			// Her key is gone, and no key the board holds, a person's or its own, opens anything sealed
			// under it.
			const left = yield* rowsOf(alpha, "person_keys");
			expect(left.map(({ person }) => person)).toEqual([BO.id]);

			for (const { wrapped } of [...left, ...(yield* rowsOf(alpha, "board_keys"))]) {
				expect(yield* openedWith(bytesOf(wrapped))).toEqual(captured.map(() => undefined));
			}

			// Nor can the board itself, from its storage or its memory: her post put back where it was is
			// no entry it can read.
			yield* Effect.promise(() =>
				runInDurableObject(stubOf(alpha), (_board, state) => {
					state.storage.sql.exec(
						"UPDATE entries SET author = ?, person_name = ?, body = ?, data = ?, removed = 0 WHERE seq = ?",
						removedPost?.["author"] ?? null,
						removedPost?.["person_name"] ?? null,
						removedPost?.["body"] ?? null,
						removedPost?.["data"] ?? null,
						adaPost.seq,
					);
				}),
			);

			// The board dies of it, saying what it couldn't open, and the core answers that it died.
			const died = yield* Effect.exit(call(alpha, "read", {}, Page));
			expect(Exit.isFailure(died) ? Cause.pretty(died.cause) : "").toMatch(/can't be opened/);

			const unread = yield* Effect.exit(readVia(bo, { board: "alpha" }));
			expect(Exit.isFailure(unread) ? Cause.squash(unread.cause) : undefined).toMatchObject({
				error: { code: "CallDied" },
			});
		}),
	);

	it.effect("removes a person's wait task on a board where no name was taken", () =>
		Effect.gen(function* () {
			const { space } = heldSpace();
			const quiet = boardIn(space, "quiet");

			// Ada watches a board nobody has claimed a name or posted on, as no name.
			yield* startWaitVia(callerIn(space), {
				board: "quiet",
				everything: true,
				label: `${SECRET}-key`,
			});
			expect(yield* rowsOf(quiet, "wait_tasks")).toHaveLength(1);

			yield* removing(space, ADA.id);

			expect(yield* rowsOf(quiet, "wait_tasks")).toEqual([]);
			expect((yield* readable(quiet, [SECRET])).found).toEqual([]);
		}),
	);

	it.effect("frees every name the person owned", () =>
		Effect.gen(function* () {
			const { space, start, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const beta = boardIn(space, "beta");
			const { boPost } = yield* populated(ada, bo);

			// A name of Ada's that lapsed, which she still owns, and one on another board.
			yield* tokenVia(ada, "alpha", "scout");
			const second = yield* tokenVia(ada, "beta", "reviewer");
			holdWorkspace(space, start + NAME_LEASE_MS - 1);
			yield* postVia(ada, { as: second, text: "Still here" });
			holdWorkspace(space, start + NAME_LEASE_MS);
			yield* readVia(bo, { board: "alpha" });

			expect(yield* ownedByAda(alpha)).toEqual(["reviewer", "scout"]);
			expect(yield* ownedByAda(beta)).toEqual(["reviewer"]);
			expect(yield* Effect.flip(tokenVia(bo, "alpha", "scout"))).toEqual(
				refusalAnswer(new NameOwned({ name: "scout" })),
			);

			yield* removing(space, ADA.id);

			// She owns and holds nothing, and no token of hers is kept.
			for (const board of [alpha, beta]) {
				expect(yield* ownedByAda(board)).toEqual([]);
				expect(
					(yield* rowsOf(board, "names")).filter(({ holder_person }) => holder_person === ADA.id),
				).toEqual([]);
				expect((yield* rowsOf(board, "holders")).filter(({ person }) => person === ADA.id)).toEqual(
					[],
				);
			}

			expect((yield* rowsOf(beta, "entries")).map(({ kind }) => kind)).toEqual([
				"claimed",
				"opened",
				"post",
				"removed",
				"released",
			]);

			// No lease of hers is left for the alarm to act on.
			holdWorkspace(space, start + 2 * NAME_LEASE_MS);
			yield* Effect.promise(() => runDurableObjectAlarm(stubOf(beta)));
			expect((yield* rowsOf(beta, "entries")).at(-1)?.["kind"]).toBe("released");

			// Anyone's agent takes her names, and the thread her name held.
			const taken = yield* tokenVia(bo, "alpha", "reviewer");
			yield* tokenVia(bo, "alpha", "scout");
			yield* tokenVia(bo, "beta", "reviewer");

			expect(
				yield* answered(core().claim(bo, { as: taken, thread: boPost.thread }), ThreadClaimed),
			).toMatchObject({ thread: boPost.thread });
		}),
	);

	it.effect("keeps other people's replies in a thread whose post was removed", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = heldSpace();
			const { adaPost, boReply, builder } = yield* populated(ada, bo);

			yield* postVia(bo, { as: builder, thread: adaPost.thread, labels: { state: "open" } });
			yield* removing(space, ADA.id);

			const page = yield* readVia(bo, { board: "alpha", thread: adaPost.thread });

			// Bo's reply and label change stay; Ada's post, its labels and her reply each left a removal.
			expect(page.entries.map(({ kind }) => kind)).toEqual([
				"reply",
				"labels",
				"removed",
				"removed",
				"removed",
			]);
			expect(page.entries[0]).toMatchObject({ seq: boReply.seq, text: "The builder's answer" });
			expect(page.threads).toEqual([
				{
					id: adaPost.thread,
					title: "",
					startedBy: "reviewer",
					to: ["builder"],
					labels: { state: "open" },
					lastSeq: page.entries.at(-1)?.seq,
				},
			]);

			// The thread goes on.
			const reply = yield* postVia(bo, {
				as: builder,
				thread: adaPost.thread,
				text: "Carrying on",
			});

			expect(reply.thread).toBe(adaPost.thread);
		}),
	);

	it.effect("refuses a removed person's late write as unauthorized", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = heldSpace();
			const { reviewer, boPost } = yield* populated(ada, bo);

			yield* removing(space, ADA.id);

			const refused = refusalAnswer(new NameNotHeld());

			expect(yield* Effect.flip(postVia(ada, { as: reviewer, text: "Late" }))).toEqual(refused);
			expect(
				yield* Effect.flip(postVia(ada, { as: reviewer, thread: boPost.thread, text: "Late" })),
			).toEqual(refused);
			expect(yield* Effect.flip(claimVia(ada, { as: reviewer, thread: boPost.thread }))).toEqual(
				refused,
			);
			expect(yield* Effect.flip(releaseVia(ada, { as: reviewer }))).toEqual(refused);
			expect(yield* Effect.flip(readVia(ada, { for: reviewer }))).toEqual(refused);
		}),
	);

	it.live("refuses a claim the directory let before a removal that reached the board first", () =>
		Effect.gen(function* () {
			const { space, ada } = heldSpace();
			const alpha = boardIn(space, "alpha");
			yield* tokenVia(ada, "alpha", "scout");

			// The directory lets Ada's claim, and its answer is held on the way back to the board.
			const claiming = hangAt(space, "after reached");
			const claim = core().claim(ada, { board: "alpha", name: "reviewer" });
			yield* until(claiming.held, "held the directory's answer to the claim");

			// Her removal runs to its end meanwhile, the board's lock free for it.
			yield* removing(space, ADA.id);
			claiming.letGo();

			expect(yield* Effect.flip(answered(claim, Claimed))).toEqual(
				refusalAnswer(new NameNotHeld()),
			);
			expect(yield* ownedByAda(alpha)).toEqual([]);
			expect((yield* rowsOf(alpha, "holders")).filter(({ person }) => person === ADA.id)).toEqual(
				[],
			);
		}),
	);

	it.live(
		"refuses a wait task the directory let before a removal that reached the board first",
		() =>
			Effect.gen(function* () {
				const { space, ada } = heldSpace();
				const alpha = boardIn(space, "alpha");
				yield* tokenVia(ada, "alpha", "scout");

				const starting = hangAt(space, "after reached");
				const started = core().startWait(ada, { board: "alpha", everything: true });
				yield* until(starting.held, "held the directory's answer to the wait task");
				yield* removing(space, ADA.id);
				starting.letGo();

				expect(yield* Effect.flip(answered(started, Schema.Json))).toEqual(
					refusalAnswer(new NameNotHeld()),
				);
				expect(yield* rowsOf(alpha, "wait_tasks")).toEqual([]);
			}),
	);

	it.effect("lets a removed person claim again once REMOVED_KEEP_MS has passed", () =>
		Effect.gen(function* () {
			const { space, start, ada } = heldSpace();
			const alpha = boardIn(space, "alpha");
			yield* tokenVia(ada, "alpha", "reviewer");
			yield* removing(space, ADA.id);

			// The host may let her back in at once: the board still refuses her until the time is up.
			holdWorkspace(space, start + REMOVED_KEEP_MS - 1);
			expect(yield* Effect.flip(tokenVia(ada, "alpha", "reviewer"))).toEqual(
				refusalAnswer(new NameNotHeld()),
			);

			holdWorkspace(space, start + REMOVED_KEEP_MS);
			expect((yield* claimVia(ada, { board: "alpha", name: "reviewer" })).name).toBe("reviewer");

			// The alarm set for then lets go of her, and keeps nothing of her removal.
			expect(yield* rowsOf(alpha, "removed_people")).toHaveLength(1);
			yield* Effect.promise(() => runDurableObjectAlarm(stubOf(alpha)));
			expect(yield* rowsOf(alpha, "removed_people")).toEqual([]);
		}),
	);

	it.effect("finishes a removal that stopped half way when run again", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = heldSpace();
			const alpha = boardIn(space, "alpha");
			const beta = boardIn(space, "beta");
			yield* populated(ada, bo, "alpha");
			yield* populated(ada, bo, "beta");

			// Beta's labels can't be written, so its removal fails, once.
			const away = (from: string, to: string) =>
				Effect.promise(() =>
					runInDurableObject(stubOf(beta), (_board, state) => {
						state.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
					}),
				);

			yield* away("thread_labels", "thread_labels_away");
			// Caught, not written: the line is the test's to read.
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

			const failed = yield* Effect.flip(
				Effect.tryPromise(() => core().removePerson(space, ADA.id)),
			);

			const lines = logged.mock.calls.filter(
				([line]) => Predicate.hasProperty(line, "event") && line.event === "boundary.call_failed",
			);

			logged.mockRestore();
			yield* away("thread_labels_away", "thread_labels");

			expect(failed.cause).toMatchObject({ error: { code: "CallDied" } });
			expect(lines).toHaveLength(1);

			// Alpha is done; beta holds all it held.
			const { found: onAlpha } = yield* readable(alpha, [SECRET]);
			const { found: onBeta } = yield* readable(beta, [SECRET]);
			expect(onAlpha).toEqual([]);
			expect(onBeta).not.toEqual([]);

			// While it is under way, no board takes a name for her, nor starts a wait task of hers,
			// even one her removal has passed.
			expect(yield* directoryRows(space, "removals")).toMatchObject([{ person: ADA.id }]);
			expect(yield* Effect.flip(tokenVia(ada, "gamma", "reviewer"))).toEqual(
				refusalAnswer(new NameNotHeld()),
			);
			expect(yield* Effect.flip(tokenVia(ada, "alpha", "reviewer"))).toEqual(
				refusalAnswer(new NameNotHeld()),
			);

			for (const board of ["gamma", "alpha"]) {
				expect(
					yield* Effect.flip(startWaitVia(callerIn(space), { board, everything: true })),
				).toEqual(refusalAnswer(new NameNotHeld()));
			}

			expect(yield* rowsOf(alpha, "wait_tasks")).toEqual([]);

			const removedOnAlpha = yield* rowsOf(alpha, "entries");

			yield* removing(space, ADA.id);

			// Run again, it finishes beta, and leaves alpha as it was.
			expect((yield* readable(beta, [SECRET])).found).toEqual([]);
			expect(yield* rowsOf(alpha, "entries")).toEqual(removedOnAlpha);
			expect(yield* directoryRows(space, "removals")).toEqual([]);

			// Done, someone who joins again by the same id starts afresh.
			yield* tokenVia(ada, "gamma", "reviewer");
		}),
	);

	it.effect("removes one entry for its poster's person, and refuses anyone else", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = heldSpace();
			const { adaPost, boReply } = yield* populated(ada, bo);
			const herself = callerIn(space, ADA);
			const refused = refusalAnswer(new EntryNotRemovable({ seq: adaPost.seq }));

			// Not Bo's to remove.
			expect(yield* refusalOf(removeVia(callerIn(space, BO), adaPost.seq))).toEqual(refused);
			expect(yield* refusalOf(removeVia(bo, adaPost.seq))).toEqual(refused);

			// Nor anything that is no post or reply of hers, nor nothing.
			expect(yield* refusalOf(removeVia(herself, 1))).toEqual(
				refusalAnswer(new EntryNotRemovable({ seq: 1 })),
			);
			expect(yield* refusalOf(removeVia(herself, 999))).toEqual(
				refusalAnswer(new EntryNotRemovable({ seq: 999 })),
			);
			expect(yield* refusalOf(removeVia(herself, boReply.seq))).toEqual(
				refusalAnswer(new EntryNotRemovable({ seq: boReply.seq })),
			);
			expect(yield* refusalOf(removeVia(herself, adaPost.seq, "Not A Board"))).toEqual(
				refusalAnswer(new BoardInvalid()),
			);

			// Ada, as herself, removes the post one of her agents wrote; Bo's reply stays.
			expect(yield* removeVia(herself, adaPost.seq)).toBeNull();
			// Again, it is left as it is.
			expect(yield* removeVia(herself, adaPost.seq)).toBeNull();

			const page = yield* readVia(bo, { board: "alpha", thread: adaPost.thread });

			expect(page.entries.some(({ seq }) => seq === adaPost.seq)).toBe(false);
			expect(page.entries.find(({ seq }) => seq === boReply.seq)).toMatchObject({
				text: "The builder's answer",
			});
			expect(removalsIn(page)).toEqual([{ removedSeq: adaPost.seq, reason: "entry_removed" }]);
			expect(page.threads[0]?.title).toBe("");

			// Her other entries stay hers to read.
			expect((yield* readVia(bo, { board: "alpha", author: "reviewer" })).entries.length).toBe(3);
		}),
	);

	// In each of the four below an answer's page of 100 is Bo's, and Bo is removed as it opens: the
	// answer reads on past them to the one post still owed, Cy's, and says nothing more is.
	it.live("reads on past the page a removal empties as it opens, to what is still owed", () =>
		Effect.gen(function* () {
			const { board, reviewer, last } = yield* owedByBo("removed-mid-read", CY);
			const read = yield* removedMidRead(board, BO.id, readOn({ for: reviewer }));
			expect([seqsOf(read), read.more, read.owed]).toEqual([[last], false, 1]);
		}),
	);

	it.live("reads on so for an edge at revision 1 too", () =>
		Effect.gen(function* () {
			const { board, reviewer, last } = yield* owedByBo("removed-mid-read-r1", CY);
			const read = yield* removedMidRead(board, BO.id, readOn({ for: reviewer }), 1);
			expect([seqsOf(read), read.more]).toEqual([[last], false]);
		}),
	);

	it.live("has a held wait's look read on past the page a removal empties as it opens", () =>
		Effect.gen(function* () {
			const { board, reviewer, last } = yield* owedByBo("removed-mid-look", CY);
			const looked = yield* removedMidRead(board, BO.id, lookOn({ as: reviewer }));

			expect([seqsOf(looked.page), looked.page.more, looked.page.owed]).toEqual([[last], false, 1]);
		}),
	);

	it.live(
		"has a task's result read on past the page a removal empties as it opens, and keeps what it answered",
		() =>
			Effect.gen(function* () {
				const { board, taskId, last } = yield* owedByBo("removed-mid-result", CY);

				expect(yield* call(board, "checkWait", { taskId }, CheckedTask)).toEqual({
					status: "completed",
				});

				const result = yield* removedMidRead(board, BO.id, resultOn({ taskId }));
				expect([seqsOf(result), result?.more, result?.owed]).toEqual([[last], false, 1]);

				// What it stored is what it answered, so a second fetch gives the same.
				const again = yield* call(board, "waitResult", { taskId }, Schema.NullOr(Page));
				expect([seqsOf(again), again?.more, again?.receipt]).toEqual([
					[last],
					false,
					result?.receipt,
				]);
			}),
	);

	it.live(
		"answers a second fetch of a task's result made as the first reads on what the first answers",
		() =>
			Effect.gen(function* () {
				// The first fetch's page of 100 is Bo's, and Bo is removed as it opens; a second fetch of
				// the same result lands in that moment, while the first reads on.
				const tasked = yield* owedByBo("fetched-twice", CY);
				const { taskId } = tasked;
				yield* call(tasked.board, "checkWait", { taskId }, CheckedTask);

				const { result: first, beside: second } = yield* removedMidReadBeside(
					tasked.board,
					BO.id,
					resultOn({ taskId }),
					resultOn({ taskId }),
				);

				// Both answer the one post still owed, under the receipt the board keeps for it: the second
				// never replays the answer the first withdrew.
				expect([seqsOf(first), first?.more]).toEqual([[tasked.last], false]);
				expect([seqsOf(second ?? null), second?.more, second?.receipt]).toEqual([
					[tasked.last],
					false,
					first?.receipt,
				]);
				expect((yield* rowsOf(tasked.board, "receipts")).map(({ id }) => id)).toContain(
					first?.receipt,
				);
			}),
	);

	// All 101 posts the reviewer is owed are Bo's in each of the three below: the answer reads
	// on past its emptied page to nothing, and says nothing is owed, with no receipt, as an answer that
	// shows nothing does. No receipt the withdrawn answer made is kept: only the claims' own.
	it.live("answers a read truly nothing once a removal mid-read empties all its name is owed", () =>
		Effect.gen(function* () {
			const { board, reviewer } = yield* owedByBo("emptied-read", BO);
			const read = yield* removedMidRead(board, BO.id, readOn({ for: reviewer }));
			expect([seqsOf(read), read.more, read.owed, read.receipt]).toEqual([[], false, 0, undefined]);
			expect(yield* receiptKinds(board)).toEqual(new Set(["claim"]));
		}),
	);

	it.live(
		"shows a held wait's look truly nothing once a removal empties all its name is owed",
		() =>
			Effect.gen(function* () {
				const { board, reviewer } = yield* owedByBo("emptied-look", BO);
				const looked = yield* removedMidRead(board, BO.id, lookOn({ as: reviewer }));
				expect([seqsOf(looked.page), looked.page.more, looked.page.owed]).toEqual([[], false, 0]);
				expect(yield* receiptKinds(board)).toEqual(new Set(["claim"]));
			}),
	);

	it.live(
		"gives a task truly nothing as its result once a removal empties all its name is owed",
		() =>
			Effect.gen(function* () {
				const { board, taskId } = yield* owedByBo("emptied-result", BO);
				yield* call(board, "checkWait", { taskId }, CheckedTask);
				const result = yield* removedMidRead(board, BO.id, resultOn({ taskId }));
				expect([seqsOf(result), result?.more, result?.owed, result?.receipt]).toEqual([
					[],
					false,
					0,
					undefined,
				]);
				expect(yield* receiptKinds(board)).toEqual(new Set(["claim"]));
			}),
	);

	it.live("withdraws an answer that opens to nothing, its receipt and its marks with it", () =>
		Effect.gen(function* () {
			// The reviewer was shown Cy's post in a wait task's result, and holds it unacknowledged;
			// then Bo's agents write 100 posts to it.
			const board = freshBoard("withdrawn");
			const reviewer = yield* agent(board, "reviewer");
			const asCy = { ...board, person: CY };
			const closer = yield* agent(asCy, "closer");
			const asBo = { ...board, person: BO };
			const writer = yield* writers(asBo, 3);
			const { taskId } = yield* call(board, "startWait", { as: reviewer }, StartedTask);
			const cys = yield* post(asCy, { as: closer, text: "Cy's post", to: ["reviewer"] });
			yield* call(board, "checkWait", { taskId }, CheckedTask);
			const shown = yield* call(board, "waitResult", { taskId }, Page);
			expect(seqsOf(shown)).toEqual([cys.seq]);

			yield* Effect.forEach(
				Array.from({ length: 100 }, (_, index) => index),
				(index) => post(asBo, { as: writer(index), text: `Post ${index}`, to: ["reviewer"] }),
				{ discard: true },
			);

			// A held wait's look shows Bo's 100 and points out Cy's post; Bo is removed as it opens.
			// The answer it withdraws leaves nothing behind: the look after it points Cy's post out,
			// once, as the first would have, and the name's last receipt is the result's again.
			const looked = yield* removedMidRead(board, BO.id, lookOn({ as: reviewer }));
			expect([seqsOf(looked.page), looked.page.reported]).toEqual([[], 1]);

			const [named] = yield* query(board, "SELECT last_receipt FROM names WHERE name = 'reviewer'");
			expect(named?.["last_receipt"]).toBe(shown.receipt);
			expect(yield* receiptKinds(board)).toEqual(new Set(["claim", "task"]));
		}),
	);

	it.live(
		"reads on past a page that opens to nothing with no removal, leaving each of its rows as it stood",
		() =>
			Effect.gen(function* () {
				const all = Array.from({ length: 101 }, (_, index) => index + 6);

				// Each answer's first page of 100 opens to nothing, with no row taken away: it is
				// withdrawn, every row of it left as it stood, never handed, and the answer reads on past
				// it, once, to the 101st, saying more is owed. Nothing is dropped.
				const reading = yield* owing("mid-read");
				const read = yield* midRead(reading.board, readOn({ for: reading.reviewer }));
				expect([seqsOf(read), read.more]).toEqual([[106], true]);
				expect(yield* owedSeqs(reading.board, "reviewer")).toEqual(all);
				expect(yield* handedSeqs(reading.board)).toEqual([106]);

				const waiting = yield* owing("mid-look");
				const looked = yield* midRead(waiting.board, lookOn({ as: waiting.reviewer }));
				expect([seqsOf(looked.page), looked.page.more]).toEqual([[106], true]);
				expect(yield* owedSeqs(waiting.board, "reviewer")).toEqual(all);
				expect(yield* handedSeqs(waiting.board)).toEqual([106]);

				const tasked = yield* owing("mid-result");

				expect(
					yield* call(tasked.board, "checkWait", { taskId: tasked.taskId }, CheckedTask),
				).toEqual({ status: "completed" });

				const result = yield* midRead(tasked.board, resultOn({ taskId: tasked.taskId }));
				expect([seqsOf(result), result?.more]).toEqual([[106], true]);
				expect(yield* owedSeqs(tasked.board, "reviewer")).toEqual(all);
				expect(yield* handedSeqs(tasked.board)).toEqual([106]);
			}),
		30_000,
	);
});
