import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Page as Page091 } from "@loopbacktools/messages-091/contract/schema";
import type { ClaimInput, PostInput, ReleaseInput } from "../../src/contract/index.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import type { MessagesCaller } from "../../src/rpc/index.ts";
import { ADA, BO } from "../core/board.ts";
import { holdAlarms } from "../core/clock.ts";
import { answered, core, freshSpace, postVia, tokenVia } from "../core/messages.ts";
import type { Answered } from "../core/messages.ts";
import {
	boardOf,
	claimNow,
	claimThreadNow,
	owedRows,
	r1In,
	r2In,
	readNow,
	receiptOf,
	releaseNow,
	runAlarm,
	shownOf,
	waitNow,
} from "../core/owed.ts";
import { core091, moveBoard, post091, queryIn, read091 } from "./stores.ts";

/**
 * A rollback to 0.9.1 and a roll forward again, on real code (docs/messages.md, "Who a post
 * reaches"; the design's T18): a board 0.10.0 wrote is moved into 0.9.1's own Board of the same name,
 * over a database that has recorded 0010, as a rolled-back core leaves it; 0.9.1's core writes and
 * reads there; then the board is moved back and 0.10.0 starts on it again. What 0.9.1's read point
 * passed, and what 0.9.1 wrote, is owed after it marked shown before (the design's section 3.8),
 * and an `ack` from before the rollback doesn't lower the read point 0.9.1 moved.
 */

/** How many entries the window writes before its own, so the board is still behind after one chunk. */
const BACKLOG = 520;

/**
 * `count` entries older code wrote, structure only, appended to 0.9.1's board: nothing reaches a name
 * from one, and the catch-up's first chunk is spent on them.
 */
const olderEntries = (space: string, count: number) =>
	queryIn(
		"Board091",
		space,
		"b",
		"WITH RECURSIVE base(m) AS (SELECT MAX(seq) FROM entries), n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO entries (seq, at, kind, thread, author, person, body, data, revision) SELECT m + i, 0, 'opened', NULL, NULL, NULL, NULL, NULL, 1 FROM n, base",
		count,
	);

/** A name's read point as the board keeps it (`names.cursor`). */
const cursorOf = (space: string, name: string) =>
	Effect.map(
		queryIn("Board", space, "b", "SELECT cursor FROM names WHERE name = ?", name),
		(rows) => rows[0]?.["cursor"],
	);

/** Every row owed to `name`: its seq, and the epoch it was handed at (0, shown by older code). */
const owedTo = (space: string, name: string) =>
	Effect.map(owedRows(boardOf(space, "b"), name), (rows) =>
		rows.map((row) => [row["seq"], row["handed_epoch"]] as const),
	);

/** Whether the board's checkpoint is at its head: every entry projected. */
const caughtUp = (space: string) =>
	Effect.gen(function* () {
		const head = yield* queryIn("Board", space, "b", "SELECT MAX(seq) AS head FROM entries");
		const through = yield* queryIn("Board", space, "b", "SELECT seq FROM recipients_through");

		return through[0]?.["seq"] === head[0]?.["head"];
	});

/** A workspace of its own, whose boards' alarms only the test runs. */
const freshHeld = () => {
	const space = freshSpace();
	holdAlarms(space);

	return { space, ada: r2In(space, ADA), bo: r2In(space, BO) };
};

describe("a board rolled back to 0.9.1 and forward again", () => {
	it.live(
		"owes what 0.9.1 passed and wrote, marked shown before, and keeps the read point an `ack` from before can't lower",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = freshHeld();

				// On 0.10.0: implementer is shown P0 and holds thread T; X is started, alchemy and beta
				// reply in it; P1 is owed to implementer, never handed.
				const me = yield* claimNow(ada, "b", "implementer");
				const atmos = yield* tokenVia(bo, "b", "atmos");
				const starter = yield* tokenVia(bo, "b", "starter");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const beta = yield* tokenVia(ada, "b", "beta");
				const p0 = yield* postVia(bo, { as: atmos, text: "P0", to: ["implementer"] });
				const shown = yield* waitNow(ada, { as: me.token, ack: receiptOf(me) });
				expect(shownOf(shown)).toEqual([[p0.seq, "addressed", undefined]]);

				const t = yield* postVia(bo, { as: atmos, text: "T" });
				yield* claimThreadNow(ada, me.token, t.thread);
				const x = yield* postVia(bo, { as: starter, text: "X" });
				yield* postVia(bo, { as: alchemy, thread: x.thread, text: "alchemy on X" });
				const betaOnX = yield* postVia(ada, { as: beta, thread: x.thread, text: "beta on X" });
				const p1 = yield* postVia(bo, { as: atmos, text: "P1", to: ["implementer"] });
				expect(yield* owedTo(space, "implementer")).toEqual([
					[p0.seq, 1],
					[p1.seq, null],
				]);

				// Rolled back: 0.9.1 runs the board.
				yield* moveBoard(space, "b", "Board", "Board091");
				const old = { ada: r1In(space, ADA), bo: r1In(space, BO) };
				yield* olderEntries(space, BACKLOG);
				const p2Prime = yield* post091(old.bo, { as: atmos, text: "P2'", to: ["implementer"] });
				const read = yield* read091(old.ada, { for: me.token });
				expect(read.entries.map(({ seq }) => seq)).toEqual(
					expect.arrayContaining([p1.seq, p2Prime.seq]),
				);

				const p2 = yield* post091(old.bo, { as: atmos, text: "P2", to: ["implementer"] });
				const reply = yield* post091(old.bo, { as: starter, thread: x.thread, text: "to X" });
				// beta's read point passes the reply, which 0.9.1 never reaches beta with.
				yield* read091(old.ada, { for: beta });

				// Forward again: 0.10.0 starts on the board, behind by what 0.9.1 wrote.
				yield* moveBoard(space, "b", "Board091", "Board");
				const passed = yield* cursorOf(space, "implementer");
				expect(passed).toBeGreaterThanOrEqual(p2Prime.seq);

				// Before the catch-up, implementer lets go of T with the receipt it was given before.
				const released = yield* releaseNow(ada, {
					as: me.token,
					thread: t.thread,
					ack: receiptOf(shown),
				});

				expect(released.behind).toBe(true);
				expect(released.ackUnknown).toBeUndefined();
				expect(yield* cursorOf(space, "implementer")).toBe(passed);

				// The alarm catches the board up to its head, the release's own entry included.
				yield* runAlarm(boardOf(space, "b"));
				expect(yield* caughtUp(space)).toBe(true);

				// P0 is acknowledged; P1, which 0.9.1's read point passed, and P2, which 0.9.1 wrote, come
				// marked; P2', which 0.9.1 showed, isn't owed.
				expect(yield* owedTo(space, "implementer")).toEqual([
					[p1.seq, 0],
					[p2.seq, 0],
				]);

				const forMe = yield* readNow(ada, { for: me.token });
				expect(shownOf(forMe)).toEqual([
					[p1.seq, "addressed", "earlier_holder"],
					[p2.seq, "addressed", "earlier_holder"],
				]);

				// The reply 0.9.1 wrote reaches alchemy and beta only by taking part, which 0.9.1 never
				// reaches anyone with: owed to alchemy, whose read point is below it, marked shown before
				// though it never was; to beta, whose read point 0.9.1 moved past it, never (section
				// 5.6.4's first two residues, as stated).
				expect(yield* cursorOf(space, "alchemy")).toBeLessThan(reply.seq);
				expect(yield* owedTo(space, "alchemy")).toEqual([
					[betaOnX.seq, null],
					[reply.seq, 0],
				]);
				expect(yield* cursorOf(space, "beta")).toBeGreaterThanOrEqual(reply.seq);
				expect(yield* owedTo(space, "beta")).toEqual([]);
			}),
		60_000,
	);

	it.live(
		"owes what 0.9.1's read point passed, marked shown before, after a window with only that read in it",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = freshHeld();
				const me = yield* claimNow(ada, "b", "implementer");
				const atmos = yield* tokenVia(bo, "b", "atmos");
				const p1 = yield* postVia(bo, { as: atmos, text: "P1", to: ["implementer"] });
				expect(yield* owedTo(space, "implementer")).toEqual([[p1.seq, null]]);

				yield* moveBoard(space, "b", "Board", "Board091");
				const read = yield* read091(r1In(space, ADA), { for: me.token });
				expect(read.entries.map(({ seq }) => seq)).toEqual([p1.seq]);

				// The window wrote nothing: the board is caught up as it starts, and marks P1 all the same.
				yield* moveBoard(space, "b", "Board091", "Board");
				expect(yield* caughtUp(space)).toBe(true);

				expect(yield* owedTo(space, "implementer")).toEqual([[p1.seq, 0]]);
				const forMe = yield* readNow(ada, { for: me.token });
				expect(shownOf(forMe)).toEqual([[p1.seq, "addressed", "earlier_holder"]]);
			}),
		60_000,
	);

	it.live("reads a lapse this code wrote, with what was waiting in its data, as 0.9.1's own", () =>
		Effect.gen(function* () {
			const { space, ada, bo } = freshHeld();
			yield* claimNow(ada, "b", "quiet");
			const atmos = yield* tokenVia(bo, "b", "atmos");
			yield* postVia(bo, { as: atmos, text: "For you", to: ["quiet"] });
			yield* queryIn(
				"Board",
				space,
				"b",
				"UPDATE names SET heard_at = heard_at - ? WHERE name = 'quiet'",
				NAME_LEASE_MS,
			);
			yield* readNow(ada, { board: "b", after: 0 });

			const [kept] = yield* queryIn(
				"Board",
				space,
				"b",
				"SELECT data FROM entries WHERE kind = 'lapsed'",
			);

			expect(kept?.["data"]).toContain('"waiting":1');

			yield* moveBoard(space, "b", "Board", "Board091");
			const read = yield* read091(r1In(space, ADA), { board: "b", after: 0 });
			expect(read.entries.at(-1)).toMatchObject({ kind: "lapsed", holder: "quiet", epoch: 1 });
		}),
	);
});

/** What a history's calls answer that the history goes on with: a claim's token, a post's place. */
const Token = Schema.Struct({ token: Schema.String });
const Place = Schema.Struct({ seq: Schema.Number, thread: Schema.String });

/** The calls a history makes, through one code's core. */
interface Calls {
	readonly claim: (caller: MessagesCaller, input: ClaimInput) => PromiseLike<Answered>;
	readonly post: (caller: MessagesCaller, input: PostInput) => PromiseLike<Answered>;
	readonly release: (caller: MessagesCaller, input: ReleaseInput) => PromiseLike<Answered>;
	readonly removeEntry: (
		caller: MessagesCaller,
		board: string,
		seq: number,
	) => PromiseLike<Answered>;
}

/** This code's core, called as an r2 edge calls it. */
const ours: Calls = {
	claim: (caller, input) => core().claim(caller, input),
	post: (caller, input) => core().post(caller, input),
	release: (caller, input) => core().release(caller, input),
	removeEntry: (caller, board, seq) => core().removeEntry(caller, board, seq),
};

/** 0.9.1's core over its own stores. */
const theirs: Calls = {
	claim: (caller, input) => core091().claim(caller, input),
	post: (caller, input) => core091().post(caller, input),
	release: (caller, input) => core091().release(caller, input),
	removeEntry: (caller, board, seq) => core091().removeEntry(caller, board, seq),
};

/**
 * A history of every kind 0.9.1 writes but a lapse, on board `b`, through `calls`, as `ada` and `bo`:
 * claims, a take-over and a release of a name; a post addressed with labels; replies, one with `to`;
 * a label change alone; a thread claimed and released; a post removed. Answers implementer's token and
 * X's thread.
 */
const everyKind = (calls: Calls, ada: MessagesCaller, bo: MessagesCaller) =>
	Effect.gen(function* () {
		const token = (caller: MessagesCaller, input: ClaimInput) =>
			Effect.map(answered(calls.claim(caller, input), Token), ({ token: held }) => held);

		const posted = (caller: MessagesCaller, input: PostInput) =>
			answered(calls.post(caller, input), Place);

		const implementer = yield* token(ada, { board: "b", name: "implementer" });
		yield* token(bo, { board: "b", name: "reviewer" });
		const alchemy = yield* token(bo, { board: "b", name: "alchemy" });

		const x = yield* posted(ada, {
			as: implementer,
			text: "X",
			to: ["reviewer"],
			labels: { state: "open" },
		});

		yield* posted(bo, { as: alchemy, thread: x.thread, text: "alchemy on X" });
		yield* posted(ada, { as: implementer, thread: x.thread, text: "for alchemy", to: ["alchemy"] });
		yield* posted(ada, { as: implementer, thread: x.thread, labels: { state: "review" } });
		yield* answered(calls.claim(ada, { as: implementer, thread: x.thread }), Schema.Unknown);
		yield* answered(calls.release(ada, { as: implementer, thread: x.thread }), Schema.Unknown);
		const gone = yield* posted(bo, { as: alchemy, text: "to remove" });
		yield* answered(calls.removeEntry(bo, "b", gone.seq), Schema.Null);
		yield* token(bo, { board: "b", name: "alchemy", take: true });
		const leaver = yield* token(ada, { board: "b", name: "leaver" });
		yield* answered(calls.release(ada, { as: leaver }), Schema.Unknown);

		return { implementer, x };
	});

/** A board read through 0.9.1's core of everything on `b`, held to 0.9.1's own schema, strictly. */
const everything091 = (caller: MessagesCaller) =>
	Effect.flatMap(
		Effect.promise(async (): Promise<Answered> => {
			const { status, body } = await core091().read(caller, { board: "b", after: 0, limit: 500 });

			return { status, body };
		}),
		({ status, body }) =>
			status === 200
				? Schema.decodeUnknownEffect(Page091)(body, { onExcessProperty: "error" }).pipe(
						Effect.orDie,
					)
				: Effect.die(new Error(`0.9.1's read answered ${status}: ${JSON.stringify(body)}`)),
	);

/** Each entry as a reader shows it, but when it was written, which two runs never share. */
const timeless = (page: typeof Page091.Type) =>
	page.entries.map((entry) =>
		Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "at")),
	);

describe("rows 0.10.0 wrote, read by 0.9.1's own reader", () => {
	it.live(
		"show a reply with `to` without whom it addressed, pass over `unfollowed`, and read every other kind as 0.9.1 writes it",
		() =>
			Effect.gen(function* () {
				// The same history written by each code, each in a workspace of its own.
				const written = freshSpace();
				const ada = r2In(written, ADA);
				const { implementer, x } = yield* everyKind(ours, ada, r2In(written, BO));
				yield* releaseNow(ada, { as: implementer, thread: x.thread, leave: true });

				const native = freshSpace();
				yield* everyKind(theirs, r1In(native, ADA), r1In(native, BO));

				yield* moveBoard(written, "b", "Board", "Board091");
				const fromOurs = yield* everything091(r1In(written, ADA));
				const fromTheirs = yield* everything091(r1In(native, ADA));

				expect(timeless(fromOurs)).toEqual(timeless(fromTheirs));
				// The `unfollowed` entry, passed over, still moves the head on.
				expect(fromOurs.head).toBe(fromTheirs.head + 1);

				// Stamped as 0.9.1 reads them: every kind 1, but `unfollowed`, which 0.9.1 doesn't know, 2.
				const kinds = yield* queryIn(
					"Board091",
					written,
					"b",
					"SELECT kind, revision, data FROM entries ORDER BY seq",
				);

				expect(kinds.map(({ kind, revision }) => [kind, revision])).toEqual([
					["claimed", 1],
					["claimed", 1],
					["claimed", 1],
					["opened", 1],
					["post", 1],
					["labels", 1],
					["reply", 1],
					["reply", 1],
					["labels", 1],
					["claimed", 1],
					["released", 1],
					["post", 1],
					["removed", 1],
					["taken_over", 1],
					["claimed", 1],
					["released", 1],
					["unfollowed", 2],
				]);

				const addressed = fromOurs.entries.find(
					(entry) => entry.kind === "reply" && entry.text === "for alchemy",
				);

				expect(addressed).toBeDefined();
				expect(addressed).not.toHaveProperty("to");
			}),
		60_000,
	);
});
