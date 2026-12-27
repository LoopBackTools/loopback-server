import type { Ask, Feed, QuestionInput, ServerEvent, Snapshot } from "@loopbacktools/contract";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { archive } from "../../src/core/space/marks.ts";
import { open, reply } from "../../src/core/space/operations.ts";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { drain, inStore, personStub } from "./stores.ts";
import { ok } from "./answered.ts";

/**
 * Snooze and archive, through the binding as an edge reaches the core. They belong to the person,
 * not the ask: on a shared ask, one person snoozing it or archiving it mustn't hide it from another.
 * Every read of an ask carries the reader's own `snoozedUntil` and `archivedAt`: the snapshot, a
 * read, history, and each frame an inbox's socket hears. See docs/agent-tools.md, "The inbox API".
 *
 * An ask both people read is Cy's, shared with the whole workspace: each person's marks on it are
 * their own. An ask Ada's agent raises is in her store, and named by her as its owner.
 */

/** Two people in one space, each reading it through their own inbox. */
const sharing = () => {
	const space = crypto.randomUUID();
	const ada: Caller = callerFor("ada", space);
	const ben: Caller = callerFor("ben", space);

	return { space, ada, ben };
};

/** Whose ask both people read: Cy's. */
const SHARER = "cy";

/**
 * An ask Cy's agent raises, shared with everyone in the workspace, so both people read it on their
 * workspace's feed: open, or closed by Cy when `closed`. Relayed to the workspace's store before it
 * is answered.
 */
const shared = async (space: string, closed = false) => {
	const cy = callerFor(SHARER, space);
	const askId = await ask(cy);

	const set = await core().Asks_setAudience(cy, {
		id: askId,
		owner: SHARER,
		workspace: true,
		groups: [],
		canDecide: false,
	});

	if (set.status !== 200) {
		throw new Error(JSON.stringify(set));
	}

	if (closed) {
		const dismissed = await core().Asks_reply(cy, {
			id: askId,
			owner: SHARER,
			reply: { outcome: "dismissed" },
		});

		if (dismissed.status !== 200) {
			throw new Error(JSON.stringify(dismissed));
		}
	}

	await drain(personStub(space, SHARER), "relay");

	return askId;
};

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "loopback",
};

/** A question opened in the caller's space, not waited on. */
const ask = async (caller: Caller, input: QuestionInput = colour) => {
	const opened = await core().askQuestion(caller, input, undefined, undefined, undefined);

	if (opened.outcome !== "started") {
		throw new Error(opened.outcome);
	}

	return opened.askId;
};

/** A question opened and dismissed: a closed ask. Each asks something else, so none rejoins another. */
const closedAsk = async (caller: Caller, question = "Which colour should the button be?") => {
	const askId = await ask(caller, { questions: [{ question }], project: "loopback" });

	const dismissed = await core().Asks_reply(caller, {
		id: askId,
		owner: caller.actor.id,
		reply: { outcome: "dismissed" },
	});

	if (dismissed.status !== 200) {
		throw new Error(JSON.stringify(dismissed));
	}

	return askId;
};

/**
 * More closed asks of the caller's, asking "Is `index` the one?" for each index from `from` up to
 * `to`, opened and dismissed by their store's own operations inside it, in one call (`inStore`), as
 * each call into a store waits its turn in a loaded full run. The caller has made one through the
 * core first (`closedAsk`), so the store knows whose it is. Answers their ids, in order.
 */
const closedInStore = (caller: Caller, from: number, to: number) =>
	inStore(
		personStub(caller.space, caller.actor.id),
		caller.actor.id,
		Effect.forEach(
			Array.from({ length: to - from }, (_, index) => from + index),
			(index) =>
				open({
					actor: caller.actor,
					kind: "question",
					input: { questions: [{ question: `Is ${index} the one?` }], project: "loopback" },
				}).pipe(
					Effect.tap((openedAsk) => reply(openedAsk.id, { outcome: "dismissed" }, caller.actor)),
					Effect.map((dismissedAsk) => dismissedAsk.id),
				),
		),
	);

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

const snapshotOf = async (caller: Caller): Promise<Snapshot> => {
	const read = ok(await core().Snapshots_read(caller, {}));

	if (read.status !== 200) {
		throw new Error(JSON.stringify(read));
	}

	return read.body;
};

/** An ask as the caller reads it, named by its owner: Cy's shared ask, unless `owner` says. */
const readAs = async (caller: Caller, askId: string, owner = SHARER): Promise<Ask> => {
	const read = await core().Asks_read(caller, { id: askId, owner });

	if (read.status !== 200) {
		throw new Error(JSON.stringify(read));
	}

	return read.body;
};

const historyOf = async (caller: Caller): Promise<ReadonlyArray<Ask>> => {
	const page = await core().Asks_list(caller, { limit: 100 });

	if (page.status !== 200) {
		throw new Error(JSON.stringify(page));
	}

	return page.body.items;
};

const find = (asks: ReadonlyArray<Ask>, askId: string): Ask => {
	const found = asks.find((item) => item.id === askId);

	if (found === undefined) {
		throw new Error(`No ask ${askId} among ${asks.length}.`);
	}

	return found;
};

/**
 * An inbox's event socket, opened with a ticket issued to `caller` onto one of their feeds (the
 * workspace's, by default, where an ask everyone reads is), and the frames it hears.
 */
const inbox = async (
	caller: Caller,
	headers: Record<string, string> = {},
	feed: Feed = "workspace",
) => {
	const issued = await core().EventTickets_issue(caller, { feed, until: null });

	if (issued.status !== 201) {
		throw new Error(String(issued.status));
	}

	const upgrade = await core().fetch(
		eventsUpgrade(issued.body.ticket, { ...headers, Upgrade: "websocket" }),
	);

	expect(upgrade.status).toBe(101);
	const socket = upgrade.webSocket;

	if (socket === null) {
		throw new Error("No socket.");
	}

	const frames: Array<ServerEvent> = [];
	const listeners = new Set<() => void>();
	socket.addEventListener("message", (event) => {
		const frame: ServerEvent = JSON.parse(String(event.data));

		// Which code serves the inbox is the sockets' tests' to read: these are about its asks.
		if (frame.type === "version") {
			return;
		}

		frames.push(frame);

		for (const listener of listeners) {
			listener();
		}
	});
	socket.accept();

	/** Resolves once `count` frames have arrived. */
	const until = (count: number) =>
		new Promise<Array<ServerEvent>>((resolve) => {
			const check = () => {
				if (frames.length >= count) {
					listeners.delete(check);
					resolve(frames.slice());
				}
			};

			listeners.add(check);
			check();
		});

	return { socket, frames, until };
};

/** The ask a frame carries, for an `ask.opened` or `ask.updated` frame. */
const askIn = (frame: ServerEvent | undefined): Ask => {
	if (frame?.type !== "ask.opened" && frame?.type !== "ask.updated") {
		throw new Error(JSON.stringify(frame));
	}

	return frame.ask;
};

describe("a person's snooze", () => {
	it("shows to the person who snoozed the ask, in their snapshot and reads, and to no one else", async () => {
		const { space, ada, ben } = sharing();
		const askId = await shared(space);
		const until = inAnHour();
		const snoozed = await core().Asks_snooze(ada, { id: askId, owner: SHARER, until });
		expect(snoozed).toMatchObject({ status: 200, body: { id: askId, snoozedUntil: until } });

		expect(find((await snapshotOf(ada)).open, askId).snoozedUntil).toBe(until);
		expect(find((await snapshotOf(ben)).open, askId)).not.toHaveProperty("snoozedUntil");
		expect((await readAs(ada, askId)).snoozedUntil).toBe(until);
		expect(await readAs(ben, askId)).not.toHaveProperty("snoozedUntil");
	});

	it("moves to the later time when snoozed again, and the agent still waits", async () => {
		const { ada } = sharing();
		const askId = await ask(ada);
		await core().Asks_snooze(ada, { id: askId, owner: "ada", until: inAnHour() });
		const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
		const again = await core().Asks_snooze(ada, { id: askId, owner: "ada", until: later });
		expect(again).toMatchObject({ status: 200, body: { snoozedUntil: later } });
		expect(find((await snapshotOf(ada)).open, askId)).toMatchObject({
			status: "awaiting_human",
			snoozedUntil: later,
		});
	});

	it("is refused for a time that isn't in the future, with 422", async () => {
		const { ada } = sharing();
		const askId = await ask(ada);
		const past = new Date(Date.now() - 60 * 1000).toISOString();
		expect(await core().Asks_snooze(ada, { id: askId, owner: "ada", until: past })).toEqual({
			status: 422,
			body: { code: "snooze.invalid", message: "Snooze it until a time in the future." },
		});
		expect(await readAs(ada, askId, "ada")).not.toHaveProperty("snoozedUntil");
	});

	it("is refused on a closed ask, with 409", async () => {
		const { ada } = sharing();
		const askId = await closedAsk(ada);
		expect(await core().Asks_snooze(ada, { id: askId, owner: "ada", until: inAnHour() })).toEqual({
			status: 409,
			body: { code: "ask.closed", message: "Only an open thread can be snoozed." },
		});
	});

	it("ends when the person wakes the ask, and waking one not snoozed changes nothing", async () => {
		const { ada } = sharing();
		const askId = await ask(ada);
		await core().Asks_snooze(ada, { id: askId, owner: "ada", until: inAnHour() });
		const woken = await core().Asks_wake(ada, { id: askId, owner: "ada" });
		expect(woken).toMatchObject({ status: 200, body: { id: askId } });
		expect(woken.body).not.toHaveProperty("snoozedUntil");
		expect(await readAs(ada, askId, "ada")).not.toHaveProperty("snoozedUntil");
		const again = await core().Asks_wake(ada, { id: askId, owner: "ada" });
		expect(again).toEqual({ status: 200, body: await readAs(ada, askId, "ada") });
	});

	it("stops showing once the ask closes", async () => {
		const { ada } = sharing();
		const askId = await ask(ada);
		await core().Asks_snooze(ada, { id: askId, owner: "ada", until: inAnHour() });

		const dismissed = await core().Asks_reply(ada, {
			id: askId,
			owner: "ada",
			reply: { outcome: "dismissed" },
		});

		expect(dismissed.status).toBe(200);
		expect(dismissed.body).not.toHaveProperty("snoozedUntil");
		expect(find((await snapshotOf(ada)).recent, askId)).not.toHaveProperty("snoozedUntil");
	});
});

describe("a person's archive", () => {
	it("is refused on an open ask, with 409", async () => {
		const { ada } = sharing();
		const askId = await ask(ada);
		expect(await core().Asks_archive(ada, { id: askId, owner: "ada" })).toEqual({
			status: 409,
			body: { code: "ask.open", message: "Only a closed thread can be archived." },
		});
		expect(await readAs(ada, askId, "ada")).not.toHaveProperty("archivedAt");
	});

	it("takes the ask out of the archiver's closed asks alone, snapshot and history, and leaves it in their reads", async () => {
		const { space, ada, ben } = sharing();
		const askId = await shared(space, true);
		const archived = await core().Asks_archive(ada, { id: askId, owner: SHARER });
		expect(archived).toMatchObject({ status: 200, body: { id: askId, status: "closed" } });
		const archivedAt = archived.status === 200 ? archived.body.archivedAt : undefined;
		expect(archivedAt).toEqual(expect.any(String));

		expect((await snapshotOf(ada)).recent.map((item) => item.id)).not.toContain(askId);
		expect(find((await snapshotOf(ben)).recent, askId)).not.toHaveProperty("archivedAt");
		expect((await readAs(ada, askId)).archivedAt).toBe(archivedAt);
		expect((await historyOf(ada)).map((item) => item.id)).not.toContain(askId);
		expect(find(await historyOf(ben), askId)).not.toHaveProperty("archivedAt");
		expect(await readAs(ben, askId)).not.toHaveProperty("archivedAt");
	});

	it("keeps the first time when the ask is archived again", async () => {
		const { ada } = sharing();
		const askId = await closedAsk(ada);
		const first = await core().Asks_archive(ada, { id: askId, owner: "ada" });
		const again = await core().Asks_archive(ada, { id: askId, owner: "ada" });
		expect(again).toEqual(first);
	});

	it("is undone by unarchiving, back among the recent asks, and unarchiving one not archived changes nothing", async () => {
		const { ada } = sharing();
		const askId = await closedAsk(ada);
		await core().Asks_archive(ada, { id: askId, owner: "ada" });
		const unarchived = await core().Asks_unarchive(ada, { id: askId, owner: "ada" });
		expect(unarchived).toMatchObject({ status: 200, body: { id: askId } });
		expect(unarchived.body).not.toHaveProperty("archivedAt");
		expect((await snapshotOf(ada)).recent.map((item) => item.id)).toContain(askId);
		const again = await core().Asks_unarchive(ada, { id: askId, owner: "ada" });
		expect(again).toEqual({ status: 200, body: await readAs(ada, askId, "ada") });
	});

	it("leaves the snapshot's fifty recent asks fifty, of those the reader hasn't archived", async () => {
		const { ada } = sharing();
		const closed = [await closedAsk(ada, "Is 0 the one?"), ...(await closedInStore(ada, 1, 51))];
		const newest = closed.at(-1) ?? "";
		await core().Asks_archive(ada, { id: newest, owner: "ada" });
		const { recent } = await snapshotOf(ada);
		// Asks closed in the same millisecond come in either order, so only which are there is held.
		expect(recent.map((item) => item.id).toSorted()).toEqual(closed.slice(0, 50).toSorted());
	});
	it("pages on past the asks the reader archived, a page that ran out of rows to examine coming back short, skipping none", async () => {
		const { ada } = sharing();
		await closedAsk(ada, "Is 0 the one?");
		await closedInStore(ada, 1, 14);
		const listed = (await historyOf(ada)).map((item) => item.id);
		// The newest twelve archived by Ada's store's own operation, in one call into it.
		await inStore(
			personStub(ada.space, "ada"),
			"ada",
			Effect.forEach(listed.slice(0, 12), (id) => archive(id, "ada"), { discard: true }),
		);
		// A page of two examines at most four pages of three rows: the twelve archived, and no more.
		const first = await core().Asks_list(ada, { limit: 2 });

		if (first.status !== 200) {
			throw new Error(JSON.stringify(first));
		}

		expect(first.body.items).toEqual([]);
		const before = first.body.nextBefore ?? "";
		expect(before).not.toBe("");
		const rest = await core().Asks_list(ada, { limit: 2, before });

		if (rest.status !== 200) {
			throw new Error(JSON.stringify(rest));
		}

		expect(rest.body.items.map((item) => item.id)).toEqual(listed.slice(12));
		expect(rest.body).not.toHaveProperty("nextBefore");
	});
});

describe("marks on an ask the space doesn't hold", () => {
	it("are each refused with 404", async () => {
		const { ada } = sharing();
		const refused = { status: 404, body: { code: "not_found", message: "No thread nope." } };
		expect(await core().Asks_snooze(ada, { id: "nope", owner: "ada", until: inAnHour() })).toEqual(
			refused,
		);
		expect(await core().Asks_wake(ada, { id: "nope", owner: "ada" })).toEqual(refused);
		expect(await core().Asks_archive(ada, { id: "nope", owner: "ada" })).toEqual(refused);
		expect(await core().Asks_unarchive(ada, { id: "nope", owner: "ada" })).toEqual(refused);
	});
});

/** Cy asks back on the ask they share, a change everyone it's shared with hears. */
const sharerAsksBack = async (space: string, askId: string) => {
	const asked = await core().Asks_reply(callerFor(SHARER, space), {
		id: askId,
		owner: SHARER,
		reply: { outcome: "follow_up", question: "Why?" },
	});

	expect(asked.status).toBe(200);
	await drain(personStub(space, SHARER), "relay");
};

const minutes = (count: number) => new Date(Date.now() + count * 60 * 1000).toISOString();

describe("an inbox's socket", () => {
	it("starts from the space as its own person reads it", async () => {
		const { space, ada, ben } = sharing();
		const askId = await shared(space);
		const until = inAnHour();
		await core().Asks_snooze(ada, { id: askId, owner: SHARER, until });
		const [adas, bens] = [await inbox(ada), await inbox(ben)];
		const [first] = await adas.until(1);
		const [theirs] = await bens.until(1);

		if (first?.type !== "snapshot" || theirs?.type !== "snapshot") {
			throw new Error("No snapshot.");
		}

		expect(find(first.snapshot.open, askId).snoozedUntil).toBe(until);
		expect(find(theirs.snapshot.open, askId)).not.toHaveProperty("snoozedUntil");
		adas.socket.close();
		bens.socket.close();
	});

	it("hears its own person's marks change, and no one else's", async () => {
		const { space, ada, ben } = sharing();
		const askId = await shared(space);
		const [adas, bens] = [await inbox(ada), await inbox(ben)];
		await adas.until(1);
		await bens.until(1);
		const until = inAnHour();
		await core().Asks_snooze(ada, { id: askId, owner: SHARER, until });
		expect(askIn((await adas.until(2))[1])).toMatchObject({ id: askId, snoozedUntil: until });
		// Ben's next frame is the reply's change, which every inbox hears: never Ada's snooze.
		await sharerAsksBack(space, askId);
		const [, benHeard] = await bens.until(2);
		expect(askIn(benHeard)).not.toHaveProperty("snoozedUntil");
		expect(askIn(benHeard).thread).toHaveLength(1);
		adas.socket.close();
		bens.socket.close();
	});

	it("hears every change to an ask with its own person's marks", async () => {
		const { space, ada, ben } = sharing();
		const askId = await shared(space);
		const until = inAnHour();
		await core().Asks_snooze(ada, { id: askId, owner: SHARER, until });
		const [adas, bens] = [await inbox(ada), await inbox(ben)];
		await adas.until(1);
		await bens.until(1);
		await sharerAsksBack(space, askId);
		const [, adaHeard] = await adas.until(2);
		const [, benHeard] = await bens.until(2);
		expect(askIn(adaHeard)).toMatchObject({ id: askId, snoozedUntil: until });
		expect(askIn(adaHeard).thread).toHaveLength(1);
		expect(askIn(benHeard)).toMatchObject({ id: askId });
		expect(askIn(benHeard)).not.toHaveProperty("snoozedUntil");
		adas.socket.close();
		bens.socket.close();
	});

	it("hears an agent's change to its person's own ask, on their own feed, with their snooze on it", async () => {
		const { ada } = sharing();
		const askId = await ask(ada);
		const until = inAnHour();
		await core().Asks_snooze(ada, { id: askId, owner: "ada", until });
		const own = await inbox(ada, {}, "own");
		const [first] = await own.until(1);

		if (first?.type !== "snapshot") {
			throw new Error("No snapshot.");
		}

		expect(find(first.snapshot.open, askId).snoozedUntil).toBe(until);
		await core().updateAsk(ada, { askId, message: "Red matches the brand." });
		const [, heard] = await own.until(2);
		expect(heard?.type).toBe("ask.updated");
		expect(askIn(heard)).toMatchObject({ id: askId, snoozedUntil: until });
		expect(askIn(heard).thread).toHaveLength(1);
		own.socket.close();
	});

	it("reads as its own person whatever their id holds: another script, or spaces around it", async () => {
		const space = crypto.randomUUID();
		const li: Caller = callerFor("李", space);
		const spaced: Caller = callerFor(" ada", space);
		const ada: Caller = callerFor("ada", space);
		const askId = await shared(space);
		const marks = { 李: minutes(60), " ada": minutes(61), ada: minutes(62) };
		await core().Asks_snooze(li, { id: askId, owner: SHARER, until: marks["李"] });
		await core().Asks_snooze(spaced, { id: askId, owner: SHARER, until: marks[" ada"] });
		// Ada's own snooze, which " ada", trimmed, would read as theirs.
		await core().Asks_snooze(ada, { id: askId, owner: SHARER, until: marks.ada });

		for (const [caller, until] of [
			[li, marks["李"]],
			[spaced, marks[" ada"]],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const socket = await inbox(caller);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const [first] = await socket.until(1);

			if (first?.type !== "snapshot") {
				throw new Error("No snapshot.");
			}

			expect(find(first.snapshot.open, askId).snoozedUntil, caller.actor.id).toBe(until);
			socket.socket.close();
		}
	});

	it("reads as the person its ticket was issued to, whatever the upgrade's headers say", async () => {
		const { space, ada, ben } = sharing();
		const askId = await shared(space);
		await core().Asks_snooze(ben, { id: askId, owner: SHARER, until: inAnHour() });
		const posing = await inbox(ada, { "Loopback-Reader": "ben" });
		const [first] = await posing.until(1);

		if (first?.type !== "snapshot") {
			throw new Error("No snapshot.");
		}

		expect(find(first.snapshot.open, askId)).not.toHaveProperty("snoozedUntil");
		posing.socket.close();
	});
});
