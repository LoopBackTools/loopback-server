import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { ClaimLost } from "../../src/domain/errors.ts";
import { refusalOf } from "../../src/domain/refusals.ts";
import {
	ENDED_TOKEN_KEEP_MS,
	NAME_LEASE_MS,
	RECEIPT_KEEP_MS,
	WAIT_TASK_KEEP_MS,
} from "../../src/domain/limits.ts";
import type { MessagesCaller } from "../../src/rpc.ts";
import { ADA, BO } from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import {
	checkWaitVia,
	freshSpace,
	postVia,
	recording,
	startWaitVia,
	tokenVia,
	waitResultVia,
	waitVia,
} from "./messages.ts";
import {
	boardOf,
	claimNow,
	heldOpen,
	owedRows,
	owedSeqs,
	query,
	receiptOf,
	r1In,
	r2In,
	readNow,
	releaseNow,
	runAlarm,
	shownOf,
	waitNow,
} from "./owed.ts";

/**
 * What reached a name stays owed until acknowledged (docs/messages.md, "Acknowledging"): every answer
 * for a name that shows anything gives a receipt, and `ack` acknowledges exactly that answer. Each
 * sequence here follows the moves the answers name, from the claim's own receipt on, and loses a
 * message only where the scenario says the client did.
 */

const DAY = 86_400_000;

/** A workspace of its own, its boards' clock held a day ahead, which a test moves itself. */
const heldSpace = () => {
	const space = freshSpace();
	let now = Date.now() + DAY;
	holdWorkspace(space, now);

	return {
		space,
		ada: r2In(space, ADA),
		bo: r2In(space, BO),
		b: boardOf(space, "b"),
		/** Moves the workspace's clock on by `ms`. */
		pass: (ms: number) =>
			Effect.sync(() => {
				now += ms;
				holdWorkspace(space, now);
			}),
	};
};

/** A session's claim of `name`: its token, and the receipt its answer gives. */
const session = (caller: MessagesCaller, name: string, take?: boolean) =>
	Effect.map(claimNow(caller, "b", name, take), (claimed) => ({
		token: claimed.token,
		receipt: receiptOf(claimed),
		waiting: claimed.waiting,
		repeats: claimed.repeats,
	}));

/** A wait that answers nothing for long: a short budget, for a wait that must hold. */
const shortly = () => recording(300, 100).wait;

describe("a lost answer", () => {
	it.live(
		"comes again, marked, on the retry the last answer received names",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const z = yield* postVia(bo, { as: alchemy, text: "z", to: ["implementer"] });

				// Formed and lost.
				yield* waitNow(ada, { as: me.token, ack: me.receipt });

				const retry = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				expect(shownOf(retry)).toEqual([[z.seq, "addressed", "this_holder"]]);
			}),
		30_000,
	);

	it.live(
		"of an unlabelled wait after a label wait comes again, then is only counted",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const six = yield* postVia(bo, { as: alchemy, text: "six", to: ["implementer"] });

				const nine = yield* postVia(bo, {
					as: alchemy,
					text: "nine",
					to: ["implementer"],
					labels: { area: "auth" },
				});

				const labelled = yield* waitNow(ada, { as: me.token, ack: me.receipt, label: "area=auth" });
				expect(shownOf(labelled)).toEqual([[nine.seq, "addressed", undefined]]);
				expect(labelled.outside).toBe(1);

				// The unlabelled wait's answer, with six, is formed and lost.
				yield* waitNow(ada, { as: me.token, ack: receiptOf(labelled) });

				const retry = yield* waitNow(ada, { as: me.token, ack: receiptOf(labelled) });
				expect(shownOf(retry)).toEqual([[six.seq, "addressed", "this_holder"]]);

				// Lost too: the next retry only counts it, and a read for the name shows it.
				const held = heldOpen(ada, { as: me.token, ack: receiptOf(labelled) });
				yield* held.open;
				const later = yield* postVia(bo, { as: alchemy, text: "later", to: ["implementer"] });
				const answer = yield* held.answer;
				expect(shownOf(answer)).toEqual([[later.seq, "addressed", undefined]]);
				expect(answer.stillUnacknowledged).toBe(1);

				const read = yield* readNow(ada, { for: me.token });
				expect(shownOf(read).map(([seq]) => seq)).toContain(six.seq);
			}),
		30_000,
	);

	it.live(
		"of a held look is reported once to a wait without `ack`, then waited past",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const lost = yield* postVia(bo, { as: alchemy, text: "22", to: ["implementer"] });

				yield* waitNow(ada, { as: me.token });

				const report = yield* waitNow(ada, { as: me.token });
				expect(report.entries).toEqual([]);
				expect(report.reported).toBe(1);
				expect(report.receipt).toBeUndefined();

				const held = heldOpen(ada, { as: me.token });
				yield* held.open;
				const next = yield* postVia(bo, { as: alchemy, text: "23", to: ["implementer"] });
				const answer = yield* held.answer;
				expect(shownOf(answer)).toEqual([[next.seq, "addressed", undefined]]);
				expect(answer.stillUnacknowledged).toBe(1);

				const read = yield* readNow(ada, { for: me.token });
				expect(shownOf(read)).toEqual([
					[lost.seq, "addressed", "this_holder"],
					[next.seq, "addressed", "this_holder"],
				]);

				// The addendum: a read doesn't clear the mark, so 22, pointed out once, stays counted; 23,
				// handed and never shown again, comes once more to a wait with a known `ack`.
				const again = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				expect(shownOf(again)).toEqual([[next.seq, "addressed", "this_holder"]]);
				expect(again.stillUnacknowledged).toBe(1);
			}),
		30_000,
	);
});

describe("receipts", () => {
	it.live(
		"acknowledge exactly the answer they name",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const lost = yield* postVia(bo, { as: alchemy, text: "22", to: ["implementer"] });
				const t9 = yield* postVia(bo, { as: alchemy, text: "25", to: ["implementer"] });

				// The held answer with 22 and 25 is lost; a read of t9 hands 25.
				yield* waitNow(ada, { as: me.token, ack: me.receipt });
				const read = yield* readNow(ada, { for: me.token, thread: t9.thread });
				expect(shownOf(read)).toEqual([[t9.seq, "addressed", "this_holder"]]);

				const next = yield* waitNow(ada, { as: me.token, ack: receiptOf(read) });
				expect(yield* owedSeqs(b, "implementer")).toEqual([lost.seq]);
				expect(shownOf(next)).toEqual([[lost.seq, "addressed", "this_holder"]]);
			}),
		30_000,
	);

	it.live(
		"kept across a lapse and a new claim, acknowledge what the agent finished",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "one", to: ["implementer"] });
				yield* postVia(bo, { as: alchemy, text: "two", to: ["implementer"] });
				const r1 = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				expect(r1.entries.length).toBe(2);

				yield* pass(NAME_LEASE_MS + 1);
				const back = yield* session(ada, "implementer");
				const again = yield* tokenVia(bo, "b", "alchemy");
				const held = heldOpen(ada, { as: back.token, ack: receiptOf(r1) });
				yield* held.open;
				const three = yield* postVia(bo, { as: again, text: "three", to: ["implementer"] });
				void alchemy;
				expect(shownOf(yield* held.answer)).toEqual([[three.seq, "addressed", undefined]]);

				const holders = yield* query(
					b,
					"SELECT acked FROM holders WHERE ended_at IS NULL AND name = 'implementer'",
				);

				expect(holders).toEqual([{ acked: 1 }]);
			}),
		30_000,
	);

	it.live(
		"that can't be taken acknowledge nothing, run the call, and still say the client acknowledges",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "one", to: ["implementer"] });
				const shown = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				const other = yield* session(bo, "other");

				// Another name's receipt.
				const unknown = yield* readNow(ada, { for: me.token, ack: receiptOf(other) ?? "AAAAAAAA" });
				expect(unknown.ackUnknown).toBe(true);
				expect((yield* owedRows(b, "implementer")).length).toBe(1);

				// Acknowledging twice deletes nothing more.
				yield* readNow(ada, { for: me.token, ack: receiptOf(shown) });
				expect((yield* owedRows(b, "implementer")).length).toBe(0);
				yield* postVia(bo, { as: alchemy, text: "two", to: ["implementer"] });
				yield* readNow(ada, { for: me.token, ack: receiptOf(shown) });
				expect((yield* owedRows(b, "implementer")).length).toBe(1);

				// Older than two days.
				yield* pass(RECEIPT_KEEP_MS + 1);
				yield* runAlarm(b);
				const fresh = yield* session(ada, "implementer", true);
				const expired = yield* readNow(ada, { for: fresh.token, ack: receiptOf(shown) });
				expect(expired.ackUnknown).toBe(true);

				const acked = yield* query(
					b,
					"SELECT acked FROM holders WHERE ended_at IS NULL AND name = 'implementer'",
				);

				expect(acked).toEqual([{ acked: 1 }]);
			}),
		30_000,
	);

	it.live(
		"are handed back by an answer that shows nothing, so a quiet day expires none",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "one", to: ["implementer"] });
				const shown = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				let receipt = shown.receipt;

				let token = me.token;

				// Each step the name lapses and is claimed again, as an agent that comes back does; the
				// receipt each answer names is the one its call acknowledged, its keep restarted.
				for (let hour = 0; hour < 60; hour += 6) {
					yield* pass(6 * 60 * 60 * 1000);
					yield* runAlarm(b);
					token = (yield* session(ada, "implementer")).token;

					const idle = yield* waitVia(
						ada,
						receipt === undefined ? { as: token } : { as: token, ack: receipt },
						shortly(),
					);

					expect(idle.entries).toEqual([]);
					expect(idle.ackUnknown).toBeUndefined();
					expect(idle.receipt).toBe(shown.receipt);
					receipt = idle.receipt;
				}

				// A wait with no `ack` hands back none; one whose `ack` is unknown, the holder's last.
				const none = yield* waitVia(ada, { as: token }, shortly());
				expect(none.receipt).toBeUndefined();
				const handedBack = yield* waitVia(ada, { as: token, ack: "ZZZZZZZZ" }, shortly());
				expect(handedBack.ackUnknown).toBe(true);
				expect(handedBack.receipt).toBe(shown.receipt);
			}),
		30_000,
	);

	it.live(
		"outlive a wait task's day, so the task's `ack` is still known after it is gone",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "one", to: ["implementer"] });
				const shown = yield* waitNow(ada, { as: me.token, ack: me.receipt });

				yield* startWaitVia(ada, { as: me.token, ack: receiptOf(shown) });
				yield* pass(WAIT_TASK_KEEP_MS + 1);
				yield* runAlarm(b);
				expect(yield* query(b, "SELECT id FROM wait_tasks")).toEqual([]);

				const back = yield* session(ada, "implementer");
				const next = yield* readNow(ada, { for: back.token, ack: receiptOf(shown) });
				expect(next.ackUnknown).toBeUndefined();
			}),
		30_000,
	);
});

describe("one open wait per holder", () => {
	it.live(
		"answers a held wait that a newer one replaced at once, with no receipt",
		() =>
			Effect.gen(function* () {
				const { ada } = heldSpace();
				const me = yield* session(ada, "implementer");
				const older = heldOpen(ada, { as: me.token, ack: me.receipt });
				yield* older.open;

				// A read never ends a wait.
				yield* readNow(ada, { for: me.token });
				const newer = heldOpen(ada, { as: me.token, ack: me.receipt });
				yield* newer.open;

				const replaced = yield* older.answer;
				expect(replaced.replaced).toBe(true);
				expect(replaced.receipt).toBeUndefined();
				newer.leave();
			}),
		30_000,
	);

	it.live(
		"replaces a completed task nobody fetched, whose result is then replaced",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const first = yield* startWaitVia(ada, { as: me.token, ack: me.receipt });
				const row = yield* postVia(bo, { as: alchemy, text: "row", to: ["implementer"] });
				expect(yield* checkWaitVia(ada, first, shortly())).toBe("completed");

				const second = yield* startWaitVia(ada, { as: me.token, ack: me.receipt });
				const replaced = yield* waitResultVia(ada, first);
				expect(replaced?.replaced).toBe(true);
				expect(replaced?.entries).toEqual([]);

				expect(yield* checkWaitVia(ada, second, shortly())).toBe("completed");
				const answered = yield* waitResultVia(ada, second);
				expect(answered === null ? [] : shownOf(answered)).toEqual([
					[row.seq, "addressed", undefined],
				]);
			}),
		30_000,
	);

	it.live(
		"leaves an r1 caller's waits alone",
		() =>
			Effect.gen(function* () {
				const { space, bo } = heldSpace();
				const old = r1In(space, ADA);
				const token = (yield* claimNow(old, "b", "implementer")).token;
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const first = heldOpen(old, { as: token });
				yield* first.open;
				const second = heldOpen(old, { as: token });
				yield* second.open;
				const post = yield* postVia(bo, { as: alchemy, text: "p", to: ["implementer"] });
				const one = yield* first.answer;
				// The second wait isn't replaced: what the first was handed isn't its to answer again, so
				// it answers the next post.
				const next = yield* postVia(bo, { as: alchemy, text: "q", to: ["implementer"] });
				const two = yield* second.answer;
				expect(one.replaced).toBeUndefined();
				expect(two.replaced).toBeUndefined();
				expect(one.entries.map(({ seq }) => seq)).toEqual([post.seq]);
				expect(two.entries.map(({ seq }) => seq)).toEqual([next.seq]);
			}),
		30_000,
	);
});

describe("a wait task's result", () => {
	it.live(
		"is formed and handed at its first fetch, and the same at every fetch after",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const task = yield* startWaitVia(ada, { as: me.token, ack: me.receipt });
				const row = yield* postVia(bo, { as: alchemy, text: "row", to: ["implementer"] });
				expect(yield* checkWaitVia(ada, task, shortly())).toBe("completed");
				expect((yield* owedRows(b, "implementer"))[0]?.["handed_epoch"]).toBeNull();

				const first = yield* waitResultVia(ada, task);
				expect((yield* owedRows(b, "implementer"))[0]?.["handed_how"]).toBe("task");
				yield* postVia(bo, { as: alchemy, text: "more", to: ["implementer"] });
				const second = yield* waitResultVia(ada, task);
				expect(second?.receipt).toBe(first?.receipt);
				expect(second === null ? [] : shownOf(second)).toEqual([[row.seq, "addressed", undefined]]);
			}),
		30_000,
	);

	it.live(
		"of a holder taken over is refused, and the next holder is answered the row unmarked",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const five = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const task = yield* startWaitVia(ada, { as: five.token, ack: receiptOf(five) });
				const row = yield* postVia(bo, { as: alchemy, text: "row", to: ["implementer"] });
				expect(yield* checkWaitVia(ada, task, shortly())).toBe("completed");

				const six = yield* session(ada, "implementer", true);
				const refused = yield* Effect.flip(waitResultVia(ada, task));
				expect(refused).toEqual(refusalOf(new ClaimLost({ name: "implementer" })));

				const answer = yield* waitNow(ada, { as: six.token, ack: receiptOf(six) });
				expect(shownOf(answer)).toEqual([[row.seq, "addressed", undefined]]);
			}),
		30_000,
	);
});

describe("the bounds on what isn't acknowledged", () => {
	it.live(
		"leave the next holder only the last answer of a holder that never sent `ack`",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo } = heldSpace();
				const never = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });
				const last = yield* postVia(bo, { as: alchemy, text: "b", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });

				const next = yield* session(ada, "implementer", true);
				expect(next.waiting).toBe(1);
				expect(next.repeats).toBe(1);
				expect(yield* owedSeqs(b, "implementer")).toEqual([last.seq]);
				const answer = yield* waitNow(ada, { as: next.token, ack: receiptOf(next) });
				expect(shownOf(answer)).toEqual([[last.seq, "addressed", "earlier_holder"]]);
			}),
		30_000,
	);

	it.live(
		"keep a retried take-over from emptying a crashed session's answer",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const a = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const forty = yield* postVia(bo, { as: alchemy, text: "40", to: ["implementer"] });
				yield* waitNow(ada, { as: a.token });

				// B takes over, its claim's answer is lost, and it takes over again.
				yield* session(ada, "implementer", true);
				const c = yield* session(ada, "implementer", true);
				const answer = yield* waitNow(ada, { as: c.token, ack: receiptOf(c) });
				expect(shownOf(answer)).toEqual([[forty.seq, "addressed", "earlier_holder"]]);
			}),
		30_000,
	);

	it.live(
		"lose nothing of a holder that passes `ack`, across a filtered read, a lapse and a reclaim",
		() =>
			Effect.gen(function* () {
				const { ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const lost = yield* postVia(bo, { as: alchemy, text: "22", to: ["implementer"] });
				const t9 = yield* postVia(bo, { as: alchemy, text: "t9", to: ["implementer"] });
				yield* waitNow(ada, { as: me.token, ack: me.receipt });
				yield* readNow(ada, { for: me.token, thread: t9.thread });

				yield* pass(NAME_LEASE_MS + 1);
				const back = yield* session(ada, "implementer");
				const answer = yield* waitNow(ada, { as: back.token, ack: receiptOf(back) });
				expect(shownOf(answer)).toEqual([
					[lost.seq, "addressed", "earlier_holder"],
					[t9.seq, "addressed", "earlier_holder"],
				]);
			}),
		30_000,
	);

	it.live(
		"keep a task's result that was fetched and never shown, across a lapse",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const task = yield* startWaitVia(ada, { as: me.token, ack: me.receipt });
				const forty = yield* postVia(bo, { as: alchemy, text: "40", to: ["implementer"] });
				expect(yield* checkWaitVia(ada, task, shortly())).toBe("completed");
				yield* waitResultVia(ada, task);

				const fortyOne = yield* postVia(bo, { as: alchemy, text: "41", to: ["implementer"] });
				const next = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				expect(shownOf(next)).toEqual([[fortyOne.seq, "addressed", undefined]]);
				expect(next.inResults).toBe(1);

				yield* pass(NAME_LEASE_MS + 1);
				yield* session(ada, "implementer");
				expect(yield* owedSeqs(b, "implementer")).toContain(forty.seq);
			}),
		30_000,
	);

	it.live(
		"judge each holder once, at its own end, so a later holder's `ack` loses none of it",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo } = heldSpace();
				const a = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const t3 = yield* postVia(bo, { as: alchemy, text: "40 in t3", to: ["implementer"] });
				yield* waitNow(ada, { as: a.token });

				const bee = yield* session(ada, "implementer", true);
				let receipt = bee.receipt;

				for (let index = 0; index < 3; index++) {
					const labelled = yield* postVia(bo, {
						as: alchemy,
						text: `labelled ${index}`,
						to: ["implementer"],
						labels: { area: "other" },
					});

					const answer = yield* waitNow(ada, { as: bee.token, ack: receipt, label: "area=other" });
					expect(shownOf(answer).map(([seq]) => seq)).toContain(labelled.seq);
					receipt = receiptOf(answer);
				}

				yield* releaseNow(ada, { as: bee.token, ack: receipt });

				yield* session(ada, "implementer");
				expect(yield* owedSeqs(b, "implementer")).toEqual([t3.seq]);
			}),
		30_000,
	);

	it.live(
		"judge a released holder at its release, though its token is forgotten 30 days on",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const never = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });
				const last = yield* postVia(bo, { as: alchemy, text: "b", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });
				yield* releaseNow(ada, { as: never.token });

				yield* pass(ENDED_TOKEN_KEEP_MS + DAY);
				yield* session(bo, "someone-else");
				yield* session(bo, "implementer");
				expect(yield* owedSeqs(b, "implementer")).toEqual([last.seq]);
			}),
		30_000,
	);

	it.live(
		"acknowledge an r1 caller's answers on its next call, and replay nothing after its lapse",
		() =>
			Effect.gen(function* () {
				const { space, b, bo, pass } = heldSpace();
				const old = r1In(space, ADA);
				const token = (yield* claimNow(old, "b", "implementer")).token;
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(old, { as: token });
				expect((yield* owedRows(b, "implementer")).length).toBe(1);

				const second = yield* postVia(bo, { as: alchemy, text: "b", to: ["implementer"] });
				yield* readNow(old, { for: token });
				expect(yield* owedSeqs(b, "implementer")).toEqual([second.seq]);

				yield* pass(NAME_LEASE_MS + 1);
				const back = (yield* claimNow(old, "b", "implementer")).token;
				const writer = yield* tokenVia(bo, "b", "alchemy");
				expect(yield* owedSeqs(b, "implementer")).toEqual([]);
				const held = heldOpen(old, { as: back });
				yield* held.open;
				const third = yield* postVia(bo, { as: writer, text: "c", to: ["implementer"] });
				void alchemy;
				expect(shownOf(yield* held.answer).map(([seq]) => seq)).toEqual([third.seq]);
			}),
		30_000,
	);

	it.live(
		"come out the same past the receipts' keep, read from the owed rows alone",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const never = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });
				const last = yield* postVia(bo, { as: alchemy, text: "b", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });

				yield* pass(RECEIPT_KEEP_MS + 60_000);
				yield* runAlarm(b);
				expect(yield* query(b, "SELECT id FROM receipts")).toEqual([]);
				yield* session(ada, "implementer", true);
				expect(yield* owedSeqs(b, "implementer")).toEqual([last.seq]);
			}),
		30_000,
	);
});

describe("a lapse the board writes", () => {
	it.live(
		"through the alarm leaves a never-acknowledging holder only its last answer",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const never = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });
				const last = yield* postVia(bo, { as: alchemy, text: "b", to: ["implementer"] });
				yield* waitNow(ada, { as: never.token });

				yield* pass(NAME_LEASE_MS + 1);
				yield* runAlarm(b);
				expect(yield* query(b, "SELECT kind FROM entries WHERE kind = 'lapsed'")).not.toEqual([]);
				expect(yield* owedSeqs(b, "implementer")).toEqual([last.seq]);
			}),
		30_000,
	);

	it.live(
		"through the alarm replays nothing to an r1 caller",
		() =>
			Effect.gen(function* () {
				const { space, b, bo, pass } = heldSpace();
				const old = r1In(space, ADA);
				const token = (yield* claimNow(old, "b", "implementer")).token;
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(old, { as: token });

				yield* pass(NAME_LEASE_MS + 1);
				yield* runAlarm(b);
				expect(yield* owedSeqs(b, "implementer")).toEqual([]);
			}),
		30_000,
	);

	it.live(
		"through the alarm or the next call loses nothing of a holder that acknowledges, 30 days on",
		() =>
			Effect.gen(function* () {
				const { b, ada, bo, pass } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const a = yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(ada, { as: me.token, ack: me.receipt });

				yield* pass(NAME_LEASE_MS + 1);
				yield* runAlarm(b);
				const other = yield* session(bo, "other");
				yield* pass(NAME_LEASE_MS + 1);
				// The lapse of `other` is written by the call's own settling, before it.
				yield* session(bo, "another");
				yield* pass(ENDED_TOKEN_KEEP_MS + DAY);
				yield* session(bo, "third");
				expect(other.token).toBeDefined();

				const back = yield* session(ada, "implementer");
				const answer = yield* waitNow(ada, { as: back.token, ack: receiptOf(back) });
				expect(shownOf(answer)).toEqual([[a.seq, "addressed", "earlier_holder"]]);
			}),
		30_000,
	);
});

describe("showing again and pointing out once", () => {
	it.live(
		"reports, then reads, then waits; and an idle answer counts with no move",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				yield* postVia(bo, { as: alchemy, text: "a", to: ["implementer"] });
				yield* waitNow(ada, { as: me.token });

				const report = yield* waitNow(ada, { as: me.token });
				expect(report.reported).toBe(1);

				const read = yield* readNow(ada, { for: me.token });
				expect(read.entries.length).toBe(1);

				const held = heldOpen(ada, { as: me.token });
				yield* held.open;
				const b2 = yield* postVia(bo, { as: alchemy, text: "b", to: ["implementer"] });
				const answer = yield* held.answer;
				expect(shownOf(answer)).toEqual([[b2.seq, "addressed", undefined]]);
			}),
		30_000,
	);

	it.live(
		"shows a row once more to a wait made mid-task, then only counts it",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const forty = yield* postVia(bo, { as: alchemy, text: "40", to: ["implementer"] });
				const r1 = me.receipt;
				const first = yield* waitNow(ada, { as: me.token, ack: r1 });
				expect(shownOf(first)).toEqual([[forty.seq, "addressed", undefined]]);

				yield* postVia(ada, { as: me.token, thread: `t${forty.seq}`, text: "a question" });
				const again = yield* waitNow(ada, { as: me.token, ack: r1 });
				expect(shownOf(again)).toEqual([[forty.seq, "addressed", "this_holder"]]);

				const held = heldOpen(ada, { as: me.token, ack: r1 });
				yield* held.open;
				const reply = yield* postVia(bo, { as: alchemy, thread: `t${forty.seq}`, text: "41" });
				const answer = yield* held.answer;
				expect(shownOf(answer)).toEqual([[reply.seq, "addressed", undefined]]);
				expect(answer.stillUnacknowledged).toBe(1);
			}),
		30_000,
	);

	it.live(
		"reports rows handed in a task's result once to a wait with `ack`",
		() =>
			Effect.gen(function* () {
				const { ada, bo } = heldSpace();
				const me = yield* session(ada, "implementer");
				const alchemy = yield* tokenVia(bo, "b", "alchemy");
				const task = yield* startWaitVia(ada, { as: me.token, ack: me.receipt });
				yield* postVia(bo, { as: alchemy, text: "40", to: ["implementer"] });
				expect(yield* checkWaitVia(ada, task, shortly())).toBe("completed");
				yield* waitResultVia(ada, task);

				const report = yield* waitNow(ada, { as: me.token, ack: me.receipt });
				expect(report.entries).toEqual([]);
				expect(report.reported).toBe(1);
				expect(report.receipt).toBe(me.receipt);
			}),
		30_000,
	);
});
