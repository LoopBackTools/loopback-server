import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject } from "cloudflare:test";
import { Effect, Schema } from "effect";
import { vi } from "vitest";
import { TooManyAddressees } from "../../src/domain/errors.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import { refusalOf } from "../../src/domain/refusals.ts";
import { EVENTS } from "../../src/log/index.ts";
import { ADA, BO, stubOf } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { answered, core, freshSpace, postVia, startWaitVia, tokenVia } from "./messages.ts";
import {
	alarmOf,
	boardOf,
	claimNow,
	claimThreadNow,
	heldOpen,
	owedRows,
	owedSeqs,
	query,
	receiptOf,
	r1In,
	r2In,
	readNow,
	refusedWith,
	releaseNow,
	shownOf,
	waitNow,
	watchStatements,
} from "./owed.ts";

/**
 * Who a post reaches is decided as it is written (docs/messages.md, "Who a post reaches"): a projection
 * of the board's log, run inside `Entries.append`, writes each entry's recipients and what each name
 * is owed, and every answer for a name reads what it is owed. A reply reaches the thread's audience,
 * its starter, its holder at that moment and every name that took part; a reply's own `to` reaches its
 * names for that reply alone; `release` with `leave` stops a name following a thread.
 */

const DAY = 86_400_000;

/** A label change's routing keys, as the board writes them in `label_routes`. */
const decodeRoutes = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** A workspace of its own, its boards' clock held a day ahead, so a test moves time itself. */
const heldSpace = () => {
	const space = freshSpace();
	const start = Date.now() + DAY;
	holdWorkspace(space, start);

	return { space, start, ada: r2In(space, ADA), bo: r2In(space, BO) };
};

describe("who a post reaches", () => {
	it.live(
		"decides a reply's holder as it is written, whatever happens to the claim after",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const atmos = yield* tokenVia(ada, "b", "atmos");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const x = yield* postVia(ada, { as: atmos, text: "X" });

				yield* claimThreadNow(ada, implementer, x.thread);
				const reply = yield* postVia(bo, { as: alchemy, thread: x.thread, text: "on X" });
				yield* releaseNow(ada, { as: implementer, thread: x.thread });

				const first = yield* waitNow(ada, { as: implementer });
				expect(shownOf(first)).toEqual([[reply.seq, "holds", undefined]]);

				// A reply written before a claim doesn't reach the name that claims the thread after it.
				const y = yield* postVia(ada, { as: atmos, text: "Y" });
				yield* postVia(bo, { as: alchemy, thread: y.thread, text: "early on Y" });
				yield* claimThreadNow(ada, implementer, y.thread);
				const later = yield* postVia(ada, { as: atmos, text: "for you", to: ["implementer"] });

				const next = yield* waitNow(ada, { as: implementer, ack: receiptOf(first) });
				expect(shownOf(next)).toEqual([[later.seq, "addressed", undefined]]);
			}),
		30_000,
	);

	it.live(
		"reaches every name that took part, never the author, and not a bystander",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const bystander = yield* tokenVia(bo, "b", "bystander");
				const x = yield* postVia(ada, { as: implementer, text: "X" });
				const theirs = yield* postVia(bo, { as: alchemy, thread: x.thread, text: "alchemy on X" });
				const mine = yield* postVia(ada, { as: implementer, thread: x.thread, text: "back" });

				const heard = yield* waitNow(bo, { as: alchemy });
				expect(shownOf(heard)).toEqual([[mine.seq, "took_part", undefined]]);

				const started = yield* waitNow(ada, { as: implementer });
				expect(shownOf(started)).toEqual([[theirs.seq, "started", undefined]]);

				// A reply posted with `release`'s text reaches alchemy too, and the next wait with the receipt
				// shows nothing it showed before.
				const parting = yield* releaseNow(ada, { as: implementer, thread: x.thread, text: "bye" });
				const again = yield* waitNow(bo, { as: alchemy, ack: receiptOf(heard) });
				expect(shownOf(again)).toEqual([[parting.replied, "took_part", undefined]]);

				// The bystander is owed only what is addressed to it.
				const addressed = yield* postVia(ada, { as: implementer, text: "B", to: ["bystander"] });
				expect(yield* owedSeqs(boardOf(space, "b"), "bystander")).toEqual([addressed.seq]);
				const theBystander = yield* waitNow(bo, { as: bystander });
				expect(shownOf(theBystander)).toEqual([[addressed.seq, "addressed", undefined]]);
			}),
		30_000,
	);

	it.live(
		"reaches a reply's `to` for that reply alone, until the name replies itself",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const reviewer = yield* tokenVia(bo, "b", "reviewer");
				const x = yield* postVia(ada, { as: implementer, text: "X" });

				const asked = yield* postVia(ada, {
					as: implementer,
					thread: x.thread,
					text: "Can you look?",
					to: ["reviewer"],
				});

				yield* postVia(ada, { as: implementer, thread: x.thread, text: "not for reviewer" });

				expect(yield* owedSeqs(boardOf(space, "b"), "reviewer")).toEqual([asked.seq]);

				const looked = yield* waitNow(bo, { as: reviewer });
				expect(shownOf(looked)).toEqual([[asked.seq, "addressed", undefined]]);

				yield* postVia(bo, { as: reviewer, thread: x.thread, text: "Looking" });
				const after = yield* postVia(ada, { as: implementer, thread: x.thread, text: "thanks" });
				const next = yield* waitNow(bo, { as: reviewer, ack: receiptOf(looked) });
				expect(shownOf(next)).toEqual([[after.seq, "took_part", undefined]]);

				// The reply carries whom it addressed; the thread keeps its own addressees.
				const read = yield* readNow(ada, { board: "b", thread: x.thread });
				const reply = read.entries.find((entry) => entry.seq === asked.seq);
				expect(reply?.kind === "reply" ? reply.to : undefined).toEqual(["reviewer"]);
				expect(read.threads[0]?.to).toEqual([]);
			}),
		30_000,
	);

	it.live(
		"refuses a reply that addresses names with no text, and more than 16 names",
		() =>
			Effect.gen(function* () {
				const { ada } = heldSpace();
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const x = yield* postVia(ada, { as: implementer, text: "X" });

				const empty = yield* Effect.flip(
					postVia(ada, {
						as: implementer,
						thread: x.thread,
						to: ["reviewer"],
						labels: { state: "open" },
					}),
				);

				expect(refusedWith(empty)).toEqual({ status: 422, code: "post.to_without_text" });

				// More than 16 names never reach the board, whose schema holds `to` to 16: the domain's
				// refusal says so of a reply as of a thread.
				expect(refusalOf(new TooManyAddressees()).body.message).toBe(
					"A thread, or a reply, is addressed to at most 16 names.",
				);
			}),
		30_000,
	);

	it.live(
		"passes over an r1 caller's `to` on a reply, as 0.9.1 does",
		() =>
			Effect.gen(function* () {
				const { space, ada } = heldSpace();
				const old = r1In(space, ADA);
				const implementer = yield* tokenVia(ada, "b", "implementer");
				yield* tokenVia(ada, "b", "reviewer");
				const x = yield* postVia(ada, { as: implementer, text: "X" });
				yield* postVia(old, { as: implementer, thread: x.thread, text: "hi", to: ["reviewer"] });

				expect(yield* owedSeqs(boardOf(space, "b"), "reviewer")).toEqual([]);
			}),
		30_000,
	);
});

describe("releasing and leaving a thread", () => {
	it.live(
		"acknowledges a release's `ack`, and leaves a released name's threads behind it",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const x = yield* postVia(bo, { as: alchemy, text: "X", to: ["implementer"] });
				yield* postVia(ada, { as: implementer, thread: x.thread, text: "on it" });
				const shown = yield* waitNow(ada, { as: implementer });

				yield* releaseNow(ada, { as: implementer, ack: receiptOf(shown) });
				expect(yield* owedSeqs(boardOf(space, "b"), "implementer")).toEqual([]);

				// Another person's agent takes the released name: it took part in nothing.
				const taker = (yield* claimNow(bo, "b", "implementer")).token;
				const later = yield* postVia(bo, { as: alchemy, thread: x.thread, text: "later" });
				const owed = yield* owedSeqs(boardOf(space, "b"), "implementer");
				// Still addressed by the thread's `to`, so it reaches the name as addressed, not as took_part.
				expect(owed).toEqual([later.seq]);
				const answer = yield* waitNow(bo, { as: taker });
				expect(shownOf(answer)).toEqual([[later.seq, "addressed", undefined]]);
			}),
		30_000,
	);

	it.live(
		"posts a release's text every time, saying so, and still follows the thread",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const holder = yield* tokenVia(bo, "b", "holder");
				const t3 = yield* postVia(bo, { as: holder, text: "T3" });
				yield* claimThreadNow(ada, implementer, t3.thread);

				const first = yield* releaseNow(ada, { as: implementer, thread: t3.thread, text: "done" });
				expect(first).toMatchObject({ released: "thread", freed: true, following: true });

				// The answer was lost; the retry posts the reply again, and says no claim changed.
				const retry = yield* releaseNow(ada, { as: implementer, thread: t3.thread, text: "done" });
				expect(retry).toMatchObject({ released: "thread", freed: false, following: true });
				expect(retry.replied).toBeGreaterThan(first.replied ?? 0);

				// Without text, on a thread another name holds, it writes nothing and names the holder.
				yield* claimThreadNow(bo, holder, t3.thread);
				const none = yield* releaseNow(ada, { as: implementer, thread: t3.thread });
				expect(none).toMatchObject({ released: "thread", freed: false, heldBy: "holder" });
			}),
		30_000,
	);

	it.live(
		"stops a thread reaching a name that leaves it, until it is addressed or replies",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const x = yield* postVia(bo, { as: alchemy, text: "X" });
				yield* postVia(ada, { as: implementer, thread: x.thread, text: "joining" });

				const left = yield* releaseNow(ada, { as: implementer, thread: x.thread, leave: true });
				expect(left).toMatchObject({ unfollowed: true, following: false });

				const kinds = yield* query(
					b,
					"SELECT kind, revision FROM entries WHERE kind = 'unfollowed'",
				);

				expect(kinds).toEqual([{ kind: "unfollowed", revision: 2 }]);

				// Caught up and not following: a retry writes nothing.
				yield* releaseNow(ada, { as: implementer, thread: x.thread, leave: true });
				expect((yield* query(b, "SELECT seq FROM entries WHERE kind = 'unfollowed'")).length).toBe(
					1,
				);

				yield* postVia(bo, { as: alchemy, thread: x.thread, text: "not for implementer" });
				expect(yield* owedSeqs(b, "implementer")).toEqual([]);

				const asked = yield* postVia(bo, {
					as: alchemy,
					thread: x.thread,
					text: "but this is",
					to: ["implementer"],
				});

				expect(yield* owedSeqs(b, "implementer")).toEqual([asked.seq]);

				yield* postVia(ada, { as: implementer, thread: x.thread, text: "back" });

				const rejoined = yield* postVia(bo, {
					as: alchemy,
					thread: x.thread,
					text: "welcome back",
				});

				expect(yield* owedSeqs(b, "implementer")).toEqual([asked.seq, rejoined.seq]);
			}),
		30_000,
	);

	it.live(
		"refuses `leave` without a thread, and keeps 0.9.1's meaning for an r1 caller",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const old = r1In(space, ADA);
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const holder = yield* tokenVia(bo, "b", "holder");
				const t = yield* postVia(bo, { as: holder, text: "T" });
				yield* claimThreadNow(bo, holder, t.thread);

				const refused = yield* Effect.flip(
					answered(core().release(old, { as: implementer, thread: t.thread }), Schema.Unknown),
				);

				expect(refusedWith(refused)).toEqual({ status: 409, code: "thread.held" });

				const free = yield* postVia(bo, { as: holder, text: "free" });

				const replied = yield* answered(
					core().release(old, { as: implementer, thread: free.thread, text: "a reply" }),
					Schema.Unknown,
				);

				expect(replied).toEqual({ released: "thread" });
			}),
		30_000,
	);
});

describe("the projection", () => {
	it.live(
		"wakes an open wait after any write, a lapse and a leave included",
		() =>
			Effect.gen(function* () {
				const { space, start, ada, bo } = heldSpace();
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const other = yield* tokenVia(bo, "b", "other");
				const x = yield* postVia(bo, { as: alchemy, text: "X" });
				yield* postVia(ada, { as: implementer, thread: x.thread, text: "on X" });

				const writes: ReadonlyArray<() => Effect.Effect<unknown, unknown>> = [
					() => claimThreadNow(bo, other, x.thread),
					() => releaseNow(bo, { as: other, thread: x.thread }),
					() =>
						Effect.gen(function* () {
							const p = yield* postVia(bo, { as: other, text: "to remove" });
							yield* answered(core().removeEntry(bo, "b", p.seq), Schema.Null);
						}),
					() => releaseNow(ada, { as: implementer, thread: x.thread, leave: true }),
				];

				for (const write of writes) {
					const held = heldOpen(ada, { as: implementer });
					yield* held.open;
					yield* write();
					const post = yield* postVia(bo, { as: alchemy, text: "for you", to: ["implementer"] });
					const answer = yield* held.answer;
					expect(answer.entries.map(({ seq }) => seq)).toContain(post.seq);
					yield* readNow(ada, { for: implementer, ack: receiptOf(answer) });
				}

				// A lapse that `settle` writes, of another name, as the next call arrives.
				holdWorkspace(space, start + NAME_LEASE_MS - 1);
				const held = heldOpen(ada, { as: implementer });
				yield* held.open;
				holdWorkspace(space, start + NAME_LEASE_MS + 10);

				const post = yield* postVia(ada, {
					as: yield* tokenVia(ada, "b", "fresh"),
					text: "hi",
					to: ["implementer"],
				});

				expect((yield* held.answer).entries.map(({ seq }) => seq)).toContain(post.seq);

				const lapsed = yield* query(
					boardOf(space, "b"),
					"SELECT kind FROM entries WHERE kind = 'lapsed'",
				);

				expect(lapsed.length).toBeGreaterThan(0);
			}),
		30_000,
	);

	it.live(
		"leaves an entry the checkpoint is behind for the catch-up, arming the alarm in its transaction",
		() =>
			Effect.gen(function* () {
				const { space, start, ada } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				yield* postVia(ada, { as: implementer, text: "first" });

				// Older code wrote an entry without projecting it.
				yield* query(
					b,
					"INSERT INTO entries (seq, at, kind, thread, author, person, body, data, revision) SELECT MAX(seq) + 1, 0, 'opened', NULL, NULL, NULL, NULL, NULL, 1 FROM entries",
				);
				const posted = yield* postVia(ada, { as: implementer, text: "second" });
				const through = yield* query(b, "SELECT seq FROM recipients_through");
				expect(through[0]?.["seq"]).toBeLessThan(posted.seq);
				expect(yield* alarmOf(b)).toBeLessThanOrEqual(start);
			}),
		30_000,
	);
});

describe("no statement binds more than 100 values", () => {
	it.live(
		"on a read of 500, a reply to 40 participants, and a task's result of 100",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const x = yield* postVia(bo, { as: yield* tokenVia(bo, "b", "starter"), text: "X" });

				const parts: Array<string> = [];

				for (let index = 0; index < 40; index++) {
					const name = yield* tokenVia(bo, "b", `part-${index}`);
					parts.push(name);
					yield* postVia(bo, { as: name, thread: x.thread, text: `part ${index}` });
				}

				const ran = yield* watchStatements(b);
				yield* postVia(ada, { as: implementer, thread: x.thread, text: "to all 41" });
				expect(
					(yield* query(
						b,
						"SELECT COUNT(*) AS n FROM owed WHERE seq = (SELECT MAX(seq) FROM entries WHERE kind = 'reply')",
					))[0]?.["n"],
				).toBe(41);

				const page = yield* readNow(bo, { for: parts[0] ?? "", limit: 500 });
				expect(page.receipt).toBeDefined();
				yield* readNow(bo, { for: parts[0] ?? "", ack: receiptOf(page) });

				const task = yield* startWaitVia(ada, { as: implementer });
				expect(task).toBeDefined();
				expect(ran.filter(({ bound }) => bound > 100)).toEqual([]);
			}),
		30_000,
	);
});

describe("the next release's rules", () => {
	it.live(
		"R1: writes each label change's routing keys, plain, with the entry it accompanies",
		() =>
			Effect.gen(function* () {
				const { space, ada } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const x = yield* postVia(ada, { as: implementer, text: "X", labels: { state: "open" } });

				const reply = yield* postVia(ada, {
					as: implementer,
					thread: x.thread,
					text: "moving on",
					labels: { state: "review" },
				});

				yield* postVia(ada, { as: implementer, thread: x.thread, labels: { owner: "ada" } });
				yield* postVia(ada, { as: implementer, thread: x.thread, labels: { owner: null } });

				const routes = (yield* query(
					b,
					"SELECT label_routes FROM entries WHERE kind = 'labels' ORDER BY seq",
				)).map(({ label_routes }) => decodeRoutes(label_routes));

				const indexes = yield* query(b, "SELECT key, value_index FROM thread_labels ORDER BY key");

				expect(routes[0]).toEqual({ set: [["state", expect.any(String)]], with: x.seq });
				expect(routes[1]).toEqual({
					set: [["state", indexes.find((row) => row["key"] === "state")?.["value_index"]]],
					with: reply.seq,
				});
				expect(routes[2]).toEqual({ set: [["owner", expect.any(String)]] });
				expect(routes[3]).toEqual({ set: [] });
			}),
		30_000,
	);

	it.live(
		"R2: answers no caller a reason its revision doesn't know",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const b = boardOf(space, "b");
				yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const later = yield* postVia(bo, { as: alchemy, text: "labelled for a later release" });
				yield* query(
					b,
					"INSERT INTO recipients (name, seq, reason) VALUES ('implementer', ?, 'labelled')",
					later.seq,
				);
				yield* query(
					b,
					"INSERT INTO owed (name, seq, reason) VALUES ('implementer', ?, 'labelled')",
					later.seq,
				);

				for (const caller of [ada, r1In(space, ADA)]) {
					const claimed = yield* claimNow(caller, "b", "implementer", true);
					expect(claimed.waiting).toBe(0);
					expect((yield* readNow(caller, { for: claimed.token })).entries).toEqual([]);
				}

				const token = (yield* claimNow(ada, "b", "implementer", true)).token;
				const held = heldOpen(ada, { as: token });
				yield* held.open;
				const post = yield* postVia(bo, { as: alchemy, text: "known", to: ["implementer"] });
				expect(shownOf(yield* held.answer)).toEqual([[post.seq, "addressed", undefined]]);

				// An `everything` wait's board part shows what reached the name only by a later reason.
				const everything = yield* waitNow(ada, {
					as: token,
					everything: true,
					after: later.seq - 1,
				});

				expect(everything.entries.map(({ seq }) => seq)).toContain(later.seq);
				expect(
					(yield* owedRows(b, "implementer")).some((row) => row["reason"] === "labelled"),
				).toBe(true);
			}),
		30_000,
	);

	it.live(
		"R2: passes over an entry stamped above its revision, logging nothing",
		() =>
			Effect.gen(function* () {
				const { space, ada } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				yield* postVia(ada, { as: implementer, text: "X" });
				const logged = vi.spyOn(console, "warn");

				yield* query(
					b,
					"INSERT INTO entries (seq, at, kind, thread, author, person, body, data, revision) SELECT MAX(seq) + 1, 0, 'subscribed', NULL, 'implementer', 'ada', NULL, '{}', 3 FROM entries",
				);
				yield* readNow(ada, { for: implementer });

				const head = (yield* query(b, "SELECT MAX(seq) AS head FROM entries"))[0]?.["head"];

				expect(head).toBeTypeOf("number");
				expect((yield* query(b, "SELECT seq FROM recipients_through"))[0]?.["seq"]).toBe(head);
				expect(logged.mock.calls.flat().join("\n")).not.toContain(EVENTS.projectionSkipped);
				logged.mockRestore();
			}),
		30_000,
	);

	it.live(
		"R3: marks a known-reason row shown before at a board start, and leaves a later reason's",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const b = boardOf(space, "b");
				yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const known = yield* postVia(bo, { as: alchemy, text: "known", to: ["implementer"] });
				const later = yield* postVia(bo, { as: alchemy, text: "later" });
				yield* query(
					b,
					"INSERT INTO owed (name, seq, reason) VALUES ('implementer', ?, 'labelled')",
					later.seq,
				);
				yield* query(b, "UPDATE names SET cursor = ? WHERE name = 'implementer'", later.seq);

				yield* Effect.promise(() => evictDurableObject(stubOf(b)));
				yield* readNow(bo, { board: "b" });

				const rows = yield* owedRows(b, "implementer");
				expect(rows.map((row) => [row["seq"], row["handed_epoch"]])).toEqual([
					[known.seq, 0],
					[later.seq, null],
				]);
			}),
		30_000,
	);

	it.live(
		"R4: erases every entry of a removed person's that it can't read, and its rows",
		() =>
			Effect.gen(function* () {
				const { space, ada } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const x = yield* postVia(ada, { as: implementer, text: "X", labels: { state: "open" } });
				yield* query(
					b,
					"INSERT INTO entries (seq, at, kind, thread, author, person, person_name, body, data, revision, label_routes) SELECT MAX(seq) + 1, 0, 'subscribed', ?, 'implementer', 'ada', NULL, NULL, '{}', 3, '{}' FROM entries",
					x.seq,
				);
				yield* query(b, "UPDATE recipients_through SET seq = (SELECT MAX(seq) FROM entries)");

				yield* Effect.promise(() => core().removePerson(space, ADA.id));

				const erased = yield* query(
					b,
					"SELECT kind, body, data, author, person_name, label_routes, removed FROM entries WHERE kind IN ('labels', 'subscribed') ORDER BY seq",
				);

				expect(erased).toEqual([
					{
						kind: "labels",
						body: null,
						data: null,
						author: null,
						person_name: null,
						label_routes: null,
						removed: 1,
					},
					{
						kind: "subscribed",
						body: null,
						data: null,
						author: null,
						person_name: null,
						label_routes: null,
						removed: 1,
					},
				]);
			}),
		30_000,
	);
});

describe("removal", () => {
	it.live(
		"takes a removed entry out of what is owed, a task's result and the next wait",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const task = yield* startWaitVia(ada, { as: implementer });
				const gone = yield* postVia(bo, { as: alchemy, text: "a secret", to: ["implementer"] });
				const ran = yield* watchStatements(b);
				yield* answered(core().removeEntry(bo, "b", gone.seq), Schema.Null);

				expect(yield* owedSeqs(b, "implementer")).toEqual([]);

				for (const table of ["recipients", "owed", "receipt_rows"]) {
					expect(ran.filter(({ sql }) => sql.startsWith(`DELETE FROM ${table}`)).length).toBe(1);
				}

				const result = yield* answered(core().waitResult(ada, task), Schema.NullOr(Schema.Unknown));
				expect(JSON.stringify(result ?? {})).not.toContain(`"seq":${gone.seq}`);
				expect((yield* claimNow(ada, "b", "implementer", true)).waiting).toBe(0);

				const token = (yield* claimNow(ada, "b", "implementer", true)).token;
				const held = heldOpen(ada, { as: token });
				yield* held.open;
				const later = yield* postVia(bo, { as: alchemy, text: "later", to: ["implementer"] });
				expect(shownOf(yield* held.answer)).toEqual([[later.seq, "addressed", undefined]]);
			}),
		30_000,
	);

	it.live(
		"recomputes a removed reply's author's standing from the log",
		() =>
			Effect.gen(function* () {
				const { space, ada, bo } = heldSpace();
				const b = boardOf(space, "b");
				const implementer = yield* tokenVia(ada, "b", "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const x = yield* postVia(bo, { as: alchemy, text: "X" });
				yield* postVia(ada, { as: implementer, thread: x.thread, text: "r1" });
				yield* releaseNow(ada, { as: implementer, thread: x.thread, leave: true });
				const r2 = yield* postVia(ada, { as: implementer, thread: x.thread, text: "r2" });
				yield* answered(core().removeEntry(ada, "b", r2.seq), Schema.Null);

				expect(
					yield* query(b, "SELECT standing FROM thread_followers WHERE name = 'implementer'"),
				).toEqual([{ standing: "unfollowed" }]);

				// A name released, then taken by another person's agent, whose reply is removed: no standing.
				const n = yield* tokenVia(ada, "b", "n");
				yield* postVia(ada, { as: n, thread: x.thread, text: "n's" });
				yield* releaseNow(ada, { as: n });
				const theirs = (yield* claimNow(bo, "b", "n")).token;
				const removed = yield* postVia(bo, { as: theirs, thread: x.thread, text: "the new n's" });
				yield* answered(core().removeEntry(bo, "b", removed.seq), Schema.Null);
				expect(yield* query(b, "SELECT standing FROM thread_followers WHERE name = 'n'")).toEqual(
					[],
				);
			}),
		30_000,
	);
});
