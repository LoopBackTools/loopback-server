import { describe, expect, it } from "@effect/vitest";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Effect, Predicate } from "effect";
import { vi } from "vitest";
import { ClaimLost, NameOwned, ThreadHeld } from "../../src/domain/errors.ts";
import { NAME_LEASE_MS, RECEIPT_KEEP_MS, sweptAt } from "../../src/domain/limits.ts";
import { EVENTS } from "../../src/log/index.ts";
import type { BoardEnvelope } from "../../src/core/rpc.ts";
import {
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
} from "./board.ts";
import { holdWorkspace } from "./clock.ts";
import { core, freshSpace, postVia } from "./messages.ts";
import { boardOf, claimNow, r2In } from "./owed.ts";

/**
 * A name stays live while its agent is heard from within its lease, by a call or a wait held open,
 * and lapses once it isn't: its holder's token is told its claim was lost, its threads are free for
 * any name to claim, and the name waits for its own person's next agent. Every call the board takes
 * finds what has lapsed by then, and so does its one alarm, set for the earliest lease to run out,
 * so no lapse waits on either alone (docs/messages.md, "Claims" and "The history").
 */

const DAY = 86_400_000;

/**
 * A board no test has touched, its clock held a day ahead, so the alarm a claim sets is a day out in
 * real time, and runs only when a test runs it. Answers the board and the moment held.
 */
const heldBoard = () => {
	const board = freshBoard();
	const start = Date.now() + DAY;
	holdWorkspace(board.space, start);

	return { board, start };
};

/** Holds the board's clock at `moment`. */
const holdAt = (board: BoardEnvelope, moment: number) =>
	Effect.sync(() => holdWorkspace(board.space, moment));

/** When the board's alarm is set for, read inside its object; none while it isn't set. */
const alarmOf = (board: BoardEnvelope) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => state.storage.getAlarm()),
	);

/** Deletes the board's alarm, as one the runtime gave up trying is gone. */
const loseAlarm = (board: BoardEnvelope) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => state.storage.deleteAlarm()),
	);

/** Runs the board's alarm now, if it is set, and answers whether it ran. */
const runAlarm = (board: BoardEnvelope) =>
	Effect.promise(() => runDurableObjectAlarm(stubOf(board)));

/**
 * The kinds of the board's entries, oldest first, read inside its object, so no call is made that
 * would find what has lapsed first.
 */
const kindsOf = (board: BoardEnvelope) =>
	Effect.map(rowsOf(board, "entries"), (rows) => rows.map(({ kind }) => kind));

/** The name `name` as the board keeps it, read inside its object. */
const nameRow = (board: BoardEnvelope, name: string) =>
	Effect.map(rowsOf(board, "names"), (rows) => rows.find((row) => row["name"] === name));

/** Closes every wait open for the name `name` on the board. */
const closeWaits = (board: BoardEnvelope, name: string) =>
	Effect.promise(() =>
		runInDurableObject(stubOf(board), (_board, state) => {
			for (const socket of state.getWebSockets(`wait:${name}`)) {
				socket.close(1000, "The wait ended.");
			}
		}),
	);

/**
 * Asks the board for a wait as the name `name`, of its first holder, ada, as a core opens one for a
 * waiting agent: through the board's own upgrade. Answers the board's response, its socket accepted
 * where it gave one.
 */
const upgradeAs = (board: BoardEnvelope, name: string) =>
	Effect.promise(async () => {
		const url = new URL("http://board/wait");
		url.searchParams.set("person", "ada");
		url.searchParams.set("after", "0");
		url.searchParams.set("everything", "0");
		url.searchParams.set("name", name);
		url.searchParams.set("epoch", "1");

		const response = await stubOf(board).fetch(
			new Request(url, { headers: { Upgrade: "websocket" } }),
		);

		response.webSocket?.accept();

		return response;
	});

/**
 * Opens a wait for the name `name` on the board, as `upgradeAs` asks for one. The agent's end is
 * accepted, which holds it open: an end that nothing holds is collected as garbage sooner or later,
 * and that closes the board's end under the wait, so the name would lapse now and then.
 */
const openWait = (board: BoardEnvelope, name: string) =>
	Effect.map(upgradeAs(board, name), ({ status }) => {
		expect(status).toBe(101);
	});

/** A name's own lapse, as the board's history shows it. */
const lapsedEntry = (name: string, epoch: number, at: number) => ({
	kind: "lapsed",
	seq: expect.any(Number),
	at: new Date(at).toISOString(),
	key: `name:${name}`,
	holder: name,
	epoch,
});

describe("a name's lease", () => {
	it.effect(
		"lapses a silent name at its lease, writing lapsed, without waiting for the alarm",
		() =>
			Effect.gen(function* () {
				const { board, start } = heldBoard();
				const { token } = yield* claim(board, "reviewer");

				// A moment short of its lease, the name is live, and nothing lapsed.
				yield* holdAt(board, start + NAME_LEASE_MS - 1);
				expect((yield* read(board)).entries.map(({ kind }) => kind)).toEqual(["claimed"]);

				// At its lease, the next call the board takes finds it lapsed, and writes so, even one it
				// refuses: its holder's own, too late.
				yield* holdAt(board, start + NAME_LEASE_MS);
				expect(yield* Effect.flip(post(board, { as: token, text: "Still here" }))).toEqual(
					new ClaimLost({ name: "reviewer" }),
				);
				expect(yield* kindsOf(board)).toEqual(["claimed", "lapsed"]);

				// Once: a read after finds it written, and writes nothing more.
				expect((yield* read(board)).entries).toEqual([
					expect.objectContaining({ kind: "claimed", seq: 1 }),
					{ ...lapsedEntry("reviewer", 1, start + NAME_LEASE_MS), seq: 2 },
				]);
				expect(yield* head(board)).toBe(2);

				// Its holder is gone, its owner and epoch stay, and its token's claim ended then.
				expect(yield* nameRow(board, "reviewer")).toMatchObject({
					owner: "ada",
					holder_person: null,
					heard_at: null,
					epoch: 1,
				});
				expect(yield* rowsOf(board, "holders")).toMatchObject([
					{ name: "reviewer", epoch: 1, ended_at: start + NAME_LEASE_MS },
				]);

				// The alarm the claim set never ran: the calls wrote the lapse.
				expect(yield* alarmOf(board)).toBe(start + NAME_LEASE_MS);
			}),
	);

	it.effect("lapses it from the alarm when nothing touches the board", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			yield* claim(board, "reviewer");
			yield* holdAt(board, start + 30_000);
			yield* claim(board, "planner");

			// The alarm is set for the earliest lease to run out: the reviewer's.
			expect(yield* alarmOf(board)).toBe(start + NAME_LEASE_MS);

			// Run before any lease runs out, it lapses nothing, and is set for the earliest again.
			yield* holdAt(board, start + 60_000);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).toEqual(["claimed", "claimed"]);
			expect(yield* alarmOf(board)).toBe(start + NAME_LEASE_MS);

			// At the reviewer's lease, it lapses the reviewer alone, and is set for the planner's.
			yield* holdAt(board, start + NAME_LEASE_MS);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).toEqual(["claimed", "claimed", "lapsed"]);
			expect(yield* nameRow(board, "reviewer")).toMatchObject({ holder_person: null });
			expect(yield* nameRow(board, "planner")).toMatchObject({ holder_person: "ada" });
			expect(yield* alarmOf(board)).toBe(start + 30_000 + NAME_LEASE_MS);

			// At the planner's, it lapses the planner, and with no name held, it is set for nothing but
			// the first claim's receipt, kept two days.
			yield* holdAt(board, start + 30_000 + NAME_LEASE_MS);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).toEqual(["claimed", "claimed", "lapsed", "lapsed"]);
			expect(yield* alarmOf(board)).toBe(sweptAt(start + RECEIPT_KEEP_MS));

			expect((yield* read(board)).entries.slice(2)).toEqual([
				{ ...lapsedEntry("reviewer", 1, start + NAME_LEASE_MS), seq: 3 },
				{ ...lapsedEntry("planner", 1, start + 30_000 + NAME_LEASE_MS), seq: 4 },
			]);
		}),
	);

	it.effect("renews a name whose agent holds a wait open", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			const { token } = yield* claim(board, "reviewer");
			yield* openWait(board, "reviewer");

			// The alarm finds the lease run out, and the name's wait open: the name is heard from now.
			yield* holdAt(board, start + NAME_LEASE_MS);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).toEqual(["claimed"]);
			expect(yield* nameRow(board, "reviewer")).toMatchObject({
				holder_person: "ada",
				heard_at: start + NAME_LEASE_MS,
			});
			expect(yield* alarmOf(board)).toBe(start + 2 * NAME_LEASE_MS);

			// Past that lease too, with no alarm run, a call finds the wait still open, and so does it,
			// setting the alarm for the lease it renewed, even one the runtime gave up on.
			yield* loseAlarm(board);
			yield* holdAt(board, start + 3 * NAME_LEASE_MS);
			expect(yield* post(board, { as: token, text: "Still waiting" })).toEqual({
				seq: 3,
				thread: "t3",
			});
			expect(yield* kindsOf(board)).toEqual(["claimed", "opened", "post"]);
			expect(yield* alarmOf(board)).toBe(start + 4 * NAME_LEASE_MS);

			// Once the wait closes, the name is silent, and lapses a lease after it was last heard.
			yield* closeWaits(board, "reviewer");
			yield* holdAt(board, start + 4 * NAME_LEASE_MS - 1);
			expect(yield* head(board)).toBe(3);
			yield* holdAt(board, start + 4 * NAME_LEASE_MS);
			expect((yield* read(board, { after: 3 })).entries).toEqual([
				{ ...lapsedEntry("reviewer", 1, start + 4 * NAME_LEASE_MS), seq: 4 },
			]);
		}),
	);

	it.effect(
		"runs the alarm at most twice a minute for a board of many names whose agents hold waits open, lapsing none",
		() =>
			Effect.gen(function* () {
				const { board, start } = heldBoard();
				const names = 24;

				// Twenty-four names, claimed 5 s apart, each holding a wait open and making no call.
				for (let index = 0; index < names; index++) {
					yield* holdAt(board, start + index * 5000);
					yield* claim(board, `agent-${index}`);
					yield* openWait(board, `agent-${index}`);
				}

				// For ten minutes the alarm runs whenever it is due, and nothing else touches the board.
				const runs: Array<number> = [];

				for (
					let due = yield* alarmOf(board);
					due !== null && due <= start + 10 * 60_000;
					due = yield* alarmOf(board)
				) {
					yield* holdAt(board, due);
					expect(yield* runAlarm(board)).toBe(true);
					runs.push(due);
				}

				expect(yield* kindsOf(board)).not.toContain("lapsed");

				const busiest = Math.max(
					...runs.map((run) => runs.filter((other) => other >= run && other < run + 60_000).length),
				);

				expect(busiest).toBeLessThanOrEqual(2);

				for (let index = 0; index < names; index++) {
					yield* closeWaits(board, `agent-${index}`);
				}
			}),
	);

	it.effect("keeps a busy name held past its first lease, renewed by its holder's calls", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			const { token } = yield* claim(board, "reviewer");
			const { thread } = yield* post(board, { as: token, text: "Busy" });

			/** A reply in the thread from the reviewer, `ms` after its claim. */
			const replyAt = (ms: number) =>
				Effect.andThen(holdAt(board, start + ms), post(board, { as: token, thread, text: "More" }));

			// A call with more than a minute of the lease left writes nothing of it.
			yield* replyAt(30_000);
			expect(yield* nameRow(board, "reviewer")).toMatchObject({ heard_at: start });

			// One with less renews it from then.
			yield* replyAt(61_000);
			expect(yield* nameRow(board, "reviewer")).toMatchObject({ heard_at: start + 61_000 });

			// The alarm set by the claim finds the lease renewed, lapses nothing, and is set for its end.
			yield* holdAt(board, start + NAME_LEASE_MS);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* alarmOf(board)).toBe(start + 61_000 + NAME_LEASE_MS);

			// A renewal sets the alarm for its lease's end too, so one the runtime gave up on is set again.
			yield* loseAlarm(board);
			yield* replyAt(170_000);
			expect(yield* alarmOf(board)).toBe(start + 170_000 + NAME_LEASE_MS);

			// So the name stays held for as long as its holder keeps calling.
			for (const ms of [250_000, 360_000, 470_000]) {
				yield* replyAt(ms);
			}

			expect(yield* nameRow(board, "reviewer")).toMatchObject({
				holder_person: "ada",
				heard_at: start + 470_000,
			});
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).not.toContain("lapsed");
			expect(yield* claimThread(board, token, thread)).toEqual({ thread, epoch: 1 });
		}),
	);

	it.effect("keeps a name held while its holder's calls are refused", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			const reviewer = yield* claim(board, "reviewer");
			const planner = yield* claim(board, "planner");
			const { thread } = yield* post(board, { as: planner.token, text: "Mine" });
			yield* claimThread(board, planner.token, thread);

			// The reviewer keeps asking for the planner's thread, and is refused every time, well past
			// its first lease: each call is its holder heard from, refused or not.
			for (const ms of [30_000, 61_000, 100_000, 150_000, 200_000, 250_000]) {
				yield* holdAt(board, start + ms);
				yield* claimThread(board, planner.token, thread);
				expect(yield* Effect.flip(claimThread(board, reviewer.token, thread))).toEqual(
					new ThreadHeld({ thread }),
				);
			}

			expect(yield* nameRow(board, "reviewer")).toMatchObject({
				holder_person: "ada",
				heard_at: start + 250_000,
			});
			expect(yield* kindsOf(board)).not.toContain("lapsed");
			expect(yield* post(board, { as: reviewer.token, text: "Still here" })).toMatchObject({
				thread: expect.any(String),
			});
		}),
	);

	it.effect(
		"renews nothing for a token whose claim has ended, nor for a person's own credential",
		() =>
			Effect.gen(function* () {
				const { board, start } = heldBoard();
				const first = yield* claim(board, "reviewer");
				yield* holdAt(board, start + 10_000);
				const second = yield* claim(board, "reviewer", true);

				// Less than a minute of the new holder's lease is left, so its own call would renew it.
				yield* holdAt(board, start + 80_000);

				// The old holder's token, taken over, is refused, and hears from no one.
				expect(yield* Effect.flip(post(board, { as: first.token, text: "Late" }))).toEqual(
					new ClaimLost({ name: "reviewer" }),
				);
				expect(yield* Effect.flip(claimThread(board, first.token, "t1"))).toEqual(
					new ClaimLost({ name: "reviewer" }),
				);

				// The holder's own call does.
				yield* read(board, { for: second.token });
				expect(yield* nameRow(board, "reviewer")).toMatchObject({ heard_at: start + 80_000 });
			}),
	);

	// Review Focus 5: a lapsed holder comes back with its old token, and nobody else took the name.
	it.effect(
		"refuses a lapsed holder's old token as claim.lost, then gives it back its threads when it claims again",
		() =>
			Effect.gen(function* () {
				const { board, start } = heldBoard();
				const reviewer = yield* claim(board, "reviewer");
				const { thread } = yield* post(board, { as: reviewer.token, text: "Token refresh race" });
				yield* claimThread(board, reviewer.token, thread);

				yield* holdAt(board, start + 100_000);
				const planner = yield* claim(board, "planner");

				// The reviewer goes quiet past its lease, and what reaches it arrives meanwhile.
				yield* holdAt(board, start + NAME_LEASE_MS);
				const dm = yield* post(board, { as: planner.token, to: ["reviewer"], text: "Look?" });
				const reply = yield* post(board, { as: planner.token, thread, text: "Found it." });

				// Its old token is told its claim was lost, for every write and every read for it.
				const lost = new ClaimLost({ name: "reviewer" });
				expect(yield* Effect.flip(post(board, { as: reviewer.token, text: "Back" }))).toEqual(lost);
				expect(yield* Effect.flip(read(board, { for: reviewer.token }))).toEqual(lost);
				expect(yield* Effect.flip(claimThread(board, reviewer.token, thread))).toEqual(lost);
				expect(yield* Effect.flip(release(board, { token: reviewer.token }))).toEqual(lost);

				// Claimed again by its person's agent, the name gives back its thread and what waited.
				const again = yield* claim(board, "reviewer");
				expect(again).toMatchObject({ epoch: 2, waiting: 2, threads: [thread] });
				expect((yield* read(board, { for: again.token })).entries.map(({ seq }) => seq)).toEqual([
					dm.seq,
					reply.seq,
				]);
				expect(yield* claimThread(board, again.token, thread)).toEqual({ thread, epoch: 1 });

				// The old token stays lost.
				expect(yield* Effect.flip(post(board, { as: reviewer.token, text: "Back" }))).toEqual(lost);
				expect(yield* kindsOf(board)).toEqual([
					"claimed",
					"opened",
					"post",
					"claimed",
					"claimed",
					"lapsed",
					"post",
					"reply",
					"claimed",
				]);
			}),
	);

	it.effect("frees a lapsed name's threads to another name", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			const reviewer = yield* claim(board, "reviewer");
			const { thread } = yield* post(board, { as: reviewer.token, text: "Token refresh race" });
			yield* claimThread(board, reviewer.token, thread);

			// Another person's agent is refused the thread while the reviewer is live.
			const asBo = { ...board, person: BO };
			yield* holdAt(board, start + 100_000);
			const planner = yield* claim(asBo, "planner");
			expect(yield* Effect.flip(claimThread(asBo, planner.token, thread))).toEqual(
				new ThreadHeld({ thread }),
			);

			// Once the reviewer lapses, its thread is free, and passes on at a higher epoch.
			yield* holdAt(board, start + NAME_LEASE_MS);
			expect(yield* claimThread(asBo, planner.token, thread)).toEqual({ thread, epoch: 2 });
			expect((yield* read(board, { after: 5 })).entries).toEqual([
				{ ...lapsedEntry("reviewer", 1, start + NAME_LEASE_MS), seq: 6 },
				expect.objectContaining({ kind: "claimed", key: `thread:${thread}`, holder: "planner" }),
			]);

			// The reviewer, claimed again, no longer holds it.
			yield* holdAt(board, start + NAME_LEASE_MS + 1000);
			expect(yield* claim(board, "reviewer")).toMatchObject({ epoch: 2, threads: [] });
		}),
	);

	it.effect("keeps a lapsed name its person's, refusing another person's agent as name.owned", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			yield* claim(board, "reviewer");

			// Lapsed, the name is still Ada's: Bo's agent is refused it, taking or not.
			yield* holdAt(board, start + NAME_LEASE_MS);
			const asBo = { ...board, person: BO };
			const owned = new NameOwned({ name: "reviewer" });
			expect(yield* Effect.flip(claim(asBo, "reviewer"))).toEqual(owned);
			expect(yield* Effect.flip(claim(asBo, "reviewer", true))).toEqual(owned);

			// Ada's next agent claims it, at the next epoch, with no take-over.
			expect(yield* claim(board, "reviewer")).toMatchObject({ epoch: 2 });
			expect(yield* kindsOf(board)).toEqual(["claimed", "lapsed", "claimed"]);
		}),
	);

	it.effect("sets the alarm no later than 2189", () =>
		Effect.gen(function* () {
			// The clock past the last date the alarm takes: 9.3e12 ms, which `setAlarm` refuses.
			const board = freshBoard();
			const far = 9_300_000_000_000;
			const latest = Date.UTC(2190, 0, 1) - 1;
			yield* holdAt(board, far);

			// A claim sets the alarm, bounded, and so does a call that renews the name.
			const { token } = yield* claim(board, "reviewer");
			expect(yield* alarmOf(board)).toBeLessThanOrEqual(latest);
			yield* holdAt(board, far + 61_000);
			expect(yield* post(board, { as: token, text: "Far off" })).toMatchObject({ seq: 3 });
			expect(yield* alarmOf(board)).toBeLessThanOrEqual(latest);

			// And so does the alarm, setting itself for a lease it renewed.
			yield* openWait(board, "reviewer");
			yield* holdAt(board, far + 61_000 + NAME_LEASE_MS);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* nameRow(board, "reviewer")).toMatchObject({
				heard_at: far + 61_000 + NAME_LEASE_MS,
			});
			expect(yield* alarmOf(board)).toBeLessThanOrEqual(latest);
			yield* closeWaits(board, "reviewer");
		}),
	);

	// A wait's own socket must not keep its name live: the board's claim check finds the socket,
	// tagged for the name, before the wait is open, so a name that counted it would never lapse.
	it.effect(
		"refuses a wait for a name that lapsed before the alarm wrote it, as its claim lost",
		() =>
			Effect.gen(function* () {
				const { board, start } = heldBoard();
				yield* claim(board, "reviewer");

				// The alarm is lost, and ten leases pass with nothing touching the board.
				yield* loseAlarm(board);
				yield* holdAt(board, start + 10 * NAME_LEASE_MS);

				const answer = yield* upgradeAs(board, "reviewer");

				expect(answer.status).toBe(409);
				expect(answer.webSocket).toBeNull();
				expect(yield* nameRow(board, "reviewer")).toMatchObject({ heard_at: start });
			}),
	);

	// The runtime closes a board's sockets as it resets it, for an update or an eviction, and the
	// board started again hears no close of them: a waiting name must stay live through that, its
	// lease renewed while its wait was open, not owed to a close that never comes.
	it.effect("keeps a long-waiting name live through a reset that closes its wait", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			const { token } = yield* claim(board, "reviewer");
			const answer = yield* upgradeAs(board, "reviewer");

			expect(answer.status).toBe(101);

			// Five leases pass with the wait open, the alarm running whenever it is due.
			for (
				let due = yield* alarmOf(board);
				due !== null && due <= start + 5 * NAME_LEASE_MS;
				due = yield* alarmOf(board)
			) {
				yield* holdAt(board, due);
				expect(yield* runAlarm(board)).toBe(true);
			}

			yield* holdAt(board, start + 5 * NAME_LEASE_MS + 10_000);
			yield* Effect.promise(() => evictDurableObject(stubOf(board), { webSockets: "close" }));

			// Its agent calls again on a fresh wait's way, and holds the name.
			yield* holdAt(board, start + 5 * NAME_LEASE_MS + 20_000);
			expect(yield* post(board, { as: token, text: "Back" })).toMatchObject({
				thread: expect.any(String),
			});
			expect(yield* kindsOf(board)).not.toContain("lapsed");
		}),
	);

	it.effect("holds no timer, so an eviction returns at once", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			yield* claim(board, "reviewer");

			// The lease is kept in storage and the alarm, so the object has nothing to finish.
			const began = Date.now();
			yield* Effect.promise(() => evictDurableObject(stubOf(board)));
			expect(Date.now() - began).toBeLessThan(1000);

			// And the lease runs out as it would have, in the object started again.
			yield* holdAt(board, start + NAME_LEASE_MS);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).toEqual(["claimed", "lapsed"]);
		}),
	);

	it.effect("logs a failing alarm once and sets it again ten seconds on", () =>
		Effect.gen(function* () {
			const { board, start } = heldBoard();
			yield* claim(board, "reviewer");
			yield* holdAt(board, start + NAME_LEASE_MS);

			// The board's names can't be read, so the alarm fails.
			const away = (from: string, to: string) =>
				Effect.promise(() =>
					runInDurableObject(stubOf(board), (_board, state) => {
						state.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
					}),
				);

			yield* away("names", "names_away");
			// Caught, not written: the line is the test's to read.
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			const ran = yield* runAlarm(board);

			const failed = logged.mock.calls.filter(
				([line]) => Predicate.hasProperty(line, "event") && line.event === EVENTS.alarmFailed,
			);

			logged.mockRestore();
			yield* away("names_away", "names");

			expect(ran).toBe(true);
			expect(failed).toHaveLength(1);
			expect(yield* alarmOf(board)).toBe(start + NAME_LEASE_MS + 10_000);

			// Run again, it lapses the name, and is set for nothing but the claim's receipt's keep.
			yield* holdAt(board, start + NAME_LEASE_MS + 10_000);
			expect(yield* runAlarm(board)).toBe(true);
			expect(yield* kindsOf(board)).toEqual(["claimed", "lapsed"]);
			expect(yield* alarmOf(board)).toBe(sweptAt(start + RECEIPT_KEEP_MS));
		}),
	);

	it.effect(
		"throws only fixed text, with no cause, for a failing alarm that can't be set again, and logs why in its one line",
		() =>
			Effect.gen(function* () {
				const { board, start } = heldBoard();
				yield* claim(board, "reviewer");
				yield* holdAt(board, start + NAME_LEASE_MS);
				const words = `words-${crypto.randomUUID()}`;

				// The board's names can't be read, so the alarm fails, and its storage refuses the alarm
				// too, with an error quoting the words.
				yield* Effect.promise(() =>
					runInDurableObject(stubOf(board), (_board, state) => {
						state.storage.sql.exec("ALTER TABLE names RENAME TO names_away");
						Object.assign(state.storage, {
							setAlarm: async () => {
								throw new Error(`No alarm for ${words}`);
							},
						});
					}),
				);

				// Caught, not written: the line is the test's to read.
				const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

				// What the alarm threw, as the cause of the failure Effect wraps it in.
				const { cause: thrown } = yield* Effect.flip(
					Effect.tryPromise(() => runDurableObjectAlarm(stubOf(board))),
				);

				const failed = logged.mock.calls.filter(
					([line]) => Predicate.hasProperty(line, "event") && line.event === EVENTS.alarmFailed,
				);

				logged.mockRestore();

				expect(failed).toEqual([
					[
						expect.objectContaining({
							message: "A board's alarm failed, and is tried again",
							// Why it couldn't be set again, first: the error the storage threw here.
							"exception.type": "Error",
							"exception.stacktrace": expect.stringMatching(/^Error\n +at [^\n]*leases\.test\.ts/),
							"loopback.failures": 2,
						}),
					],
				]);
				expect(JSON.stringify(failed)).not.toContain(words);
				// The runtime is handed fixed text alone: no cause, which it may report too.
				expect(thrown).toMatchObject({
					name: "AlarmFailed",
					message: "A board's alarm failed. The board logged why.",
				});
				expect(thrown).not.toHaveProperty("cause");
			}),
	);

	it.effect(
		"keeps with a lapse how many messages were waiting, from a call and from the alarm",
		() =>
			Effect.gen(function* () {
				const space = freshSpace();
				const board = boardOf(space, "b");
				const start = Date.now() + DAY;
				holdWorkspace(space, start);
				const ada = r2In(space);
				yield* claimNow(ada, "b", "reviewer");
				yield* claimNow(ada, "b", "idle");
				yield* holdAt(board, start + 60_000);
				const planner = yield* claimNow(ada, "b", "planner");

				for (const text of ["One", "Two"]) {
					yield* postVia(ada, { as: planner.token, text, to: ["reviewer"] });
				}

				yield* postVia(ada, { as: planner.token, text: "Three", to: ["planner", "reviewer"] });

				/** What the core says of each lapse beside a page of the whole board, by the name's. */
				const lapses = Effect.promise(async () => {
					const answer = await core().read(ada, { board: "b", after: 0 });

					if (answer.status !== 200 || !("entries" in answer.body)) {
						throw new Error(`No page: ${JSON.stringify(answer)}`);
					}

					expect(answer.body).not.toHaveProperty("lapses");

					return answer.body.entries.flatMap((entry) =>
						entry.kind === "lapsed" ? [[entry.holder, answer.lapses?.[String(entry.seq)]]] : [],
					);
				});

				// The read itself finds the first two lapsed.
				yield* holdAt(board, start + NAME_LEASE_MS);
				expect(yield* lapses).toEqual([
					["idle", { waiting: 0, leaseMs: NAME_LEASE_MS }],
					["reviewer", { waiting: 3, leaseMs: NAME_LEASE_MS }],
				]);

				// The row's own shape, which every later release reads.
				expect(
					(yield* rowsOf(board, "entries")).flatMap(({ kind, data }) =>
						kind === "lapsed" ? [data] : [],
					),
				).toEqual([
					'{"holder":"idle","epoch":1,"lapse":{"waiting":0,"leaseMs":120000}}',
					'{"holder":"reviewer","epoch":1,"lapse":{"waiting":3,"leaseMs":120000}}',
				]);

				// The planner is owed nothing of its own, until the reviewer, back, addresses it.
				const back = yield* claimNow(ada, "b", "reviewer");
				yield* postVia(ada, { as: back.token, text: "Four", to: ["planner"] });
				yield* holdAt(board, start + 60_000 + NAME_LEASE_MS);
				expect(yield* runAlarm(board)).toBe(true);
				expect(yield* kindsOf(board)).toHaveLength(12);
				expect((yield* lapses).at(-1)).toEqual(["planner", { waiting: 1, leaseMs: NAME_LEASE_MS }]);
			}),
	);
});
