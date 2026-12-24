import { askPosition, cursorOf, isNewer, positionOf } from "@loopbacktools/contract";
import type { Ask, QuestionAsk, Snapshot } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import {
	ApiError,
	applyEvent,
	askKey,
	createLoopbackClient,
	initialInbox,
	mergeInboxes,
	PAGE_SIZE,
	pausedUntil,
} from "../src/index.ts";
import type { InboxState } from "../src/index.ts";
import { FakeSocket, fakeSockets, feedSocket, recording, ticketing, until } from "./fakes.ts";

const ask = (
	id: string,
	createdAt: string,
	status: Ask["status"] = "awaiting_human",
): QuestionAsk => ({
	kind: "question",
	prompt: { questions: [{ question: `Question ${id}?` }] },
	id,
	status,
	version: 1,
	waiting: false,
	raisedBy: { id: "ada" },
	owner: "ada",
	audience: { workspace: false, groups: [], canDecide: false },
	permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
	thread: [],
	createdAt,
	updatedAt: createdAt,
});

const closed = (id: string, closedAt: string): QuestionAsk => ({
	...ask(id, "2026-01-01", "closed"),
	closedAt,
});

describe("the inbox", () => {
	it("starts from a snapshot", () => {
		const state = applyEvent(initialInbox, {
			type: "snapshot",
			snapshot: { open: [ask("a", "2026-01-02")], recent: [ask("b", "2026-01-01", "closed")] },
		});

		expect(state.status).toBe("live");
		expect(state.open.map((item) => item.id)).toEqual(["a"]);
		expect(state.recent.map((item) => item.id)).toEqual(["b"]);
	});

	it("keeps open asks newest first, and moves closed ones to recent", () => {
		let state = applyEvent(initialInbox, { type: "snapshot", snapshot: { open: [], recent: [] } });
		state = applyEvent(state, { type: "ask.opened", ask: ask("old", "2026-01-01") });
		state = applyEvent(state, { type: "ask.opened", ask: ask("new", "2026-01-03") });
		state = applyEvent(state, {
			type: "ask.updated",
			ask: { ...ask("old", "2026-01-01"), waiting: true },
		});
		expect(state.open.map((item) => item.id)).toEqual(["new", "old"]);
		expect(state.open[1]).toMatchObject({ waiting: true });
		state = applyEvent(state, { type: "ask.updated", ask: ask("new", "2026-01-03", "closed") });
		expect(state.open.map((item) => item.id)).toEqual(["old"]);
		expect(state.recent.map((item) => item.id)).toEqual(["new"]);
	});

	it("keeps where each list carries on from the snapshot", () => {
		const state = applyEvent(initialInbox, {
			type: "snapshot",
			snapshot: { open: [], recent: [], nextOpen: "5_a", nextRecent: "4_b" },
		});

		expect(state.more).toEqual({ open: "5_a", recent: "4_b" });
		const ended = applyEvent(state, { type: "snapshot", snapshot: { open: [], recent: [] } });
		expect(ended.more).toEqual({});
	});

	it("keeps every closed ask it hears of", () => {
		let state = applyEvent(initialInbox, { type: "snapshot", snapshot: { open: [], recent: [] } });

		for (let index = 0; index <= PAGE_SIZE; index += 1) {
			state = applyEvent(state, {
				type: "ask.updated",
				ask: closed(`c${index}`, new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString()),
			});
		}

		expect(state.recent).toHaveLength(PAGE_SIZE + 1);
		expect(state.recent[0]?.id).toBe(`c${PAGE_SIZE}`);
	});

	it("keeps each list in the server's order: newest first by position, then the greater id", () => {
		const at = "2026-01-02T00:00:00.000Z";
		let state = applyEvent(initialInbox, { type: "snapshot", snapshot: { open: [], recent: [] } });

		for (const id of ["a", "c", "b"]) {
			state = applyEvent(state, { type: "ask.opened", ask: ask(id, at) });
			state = applyEvent(state, { type: "ask.updated", ask: closed(`${id}-closed`, at) });
		}

		// One closed with no close time of its own stands where it last changed, as the server has it.
		state = applyEvent(state, {
			type: "ask.updated",
			ask: { ...ask("d-closed", "2026-01-01T00:00:00.000Z", "closed"), updatedAt: at },
		});

		const inServerOrder = (list: "open" | "recent") =>
			state[list].toSorted((a, b) =>
				isNewer(askPosition(a, list), askPosition(b, list)) ? -1 : 1,
			);

		expect(state.open.map(({ id }) => id)).toEqual(["c", "b", "a"]);
		expect(state.recent.map(({ id }) => id)).toEqual([
			"d-closed",
			"c-closed",
			"b-closed",
			"a-closed",
		]);
		expect(state.open).toEqual(inServerOrder("open"));
		expect(state.recent).toEqual(inServerOrder("recent"));
	});

	it("keeps a snoozed ask among the open ones, with when it wakes, for the page to hide until then", () => {
		let state = applyEvent(initialInbox, {
			type: "snapshot",
			snapshot: { open: [ask("a", "2026-01-02")], recent: [] },
		});

		state = applyEvent(state, {
			type: "ask.updated",
			ask: { ...ask("a", "2026-01-02"), snoozedUntil: "2026-01-03T09:00:00.000Z" },
		});
		expect(state.open).toMatchObject([{ id: "a", snoozedUntil: "2026-01-03T09:00:00.000Z" }]);
	});

	it("leaves an ask the person archived out of recent, as the snapshot does, and puts it back where it closed once unarchived", () => {
		let state = applyEvent(initialInbox, {
			type: "snapshot",
			snapshot: {
				open: [],
				recent: [
					closed("newest", "2026-01-03T00:00:00.000Z"),
					closed("middle", "2026-01-02T00:00:00.000Z"),
					closed("oldest", "2026-01-01T00:00:00.000Z"),
				],
			},
		});

		state = applyEvent(state, {
			type: "ask.updated",
			ask: { ...closed("middle", "2026-01-02T00:00:00.000Z"), archivedAt: "2026-01-04" },
		});
		expect(state.recent.map((item) => item.id)).toEqual(["newest", "oldest"]);
		state = applyEvent(state, {
			type: "ask.updated",
			ask: closed("middle", "2026-01-02T00:00:00.000Z"),
		});
		expect(state.recent.map((item) => item.id)).toEqual(["newest", "middle", "oldest"]);
	});

	it("marks a dropped connection until the next snapshot", () => {
		const live = applyEvent(initialInbox, { type: "snapshot", snapshot: { open: [], recent: [] } });
		expect(applyEvent(live, { type: "disconnected" }).status).toBe("reconnecting");
		expect(applyEvent(initialInbox, { type: "disconnected" }).status).toBe("connecting");
	});

	it("says it has stopped, and by which refusal, keeping what it held", () => {
		const refusal = new ApiError({ status: 403, code: "not_a_member", message: "Not yours." });

		const live = applyEvent(initialInbox, {
			type: "snapshot",
			snapshot: { open: [ask("a", "2026-01-01T00:00:00.000Z")], recent: [] },
		});

		const stopped = applyEvent(live, { type: "stopped", refusal });
		expect(stopped).toEqual({ ...live, status: "stopped", refusal });
		// One that never had its lists has stopped as well: nothing is on its way.
		expect(applyEvent(initialInbox, { type: "stopped", refusal }).status).toBe("stopped");

		// Followed again, it is live from the next snapshot, with no refusal left.
		const again = applyEvent(stopped, {
			type: "snapshot",
			snapshot: { open: [], recent: [] },
		});

		expect(again.status).toBe("live");
		expect(again.refusal).toBeUndefined();
	});
});

/** A moment `ms` milliseconds into the epoch, as an ask's times are written. */
const at = (ms: number) => new Date(ms).toISOString();

/** An open question created at `created` and last changed at `updated`, in ms. */
const asked = (id: string, created: number, updated = created): QuestionAsk => ({
	...ask(id, at(created)),
	updatedAt: at(updated),
});

/** A feed's inbox once its snapshot has come. */
const feedOf = (snapshot: Snapshot): InboxState =>
	applyEvent(initialInbox, { type: "snapshot", snapshot });

const ids = (asks: ReadonlyArray<Ask>) => asks.map((item) => item.id);

describe("an inbox's two feeds", () => {
	it("merges both feeds into one inbox, newest first, each ask once", () => {
		const own = feedOf({ open: [asked("a", 3, 9), asked("c", 1)], recent: [] });
		const workspace = feedOf({ open: [asked("b", 2), asked("a", 3, 4)], recent: [] });
		const merged = mergeInboxes(own, workspace, {});
		expect(ids(merged.open)).toEqual(["a", "b", "c"]);
		expect(merged.open[0]?.updatedAt).toBe(at(9));
		// Whichever feed holds the later copy, it is the one shown.
		expect(mergeInboxes(workspace, own, {}).open[0]?.updatedAt).toBe(at(9));
	});

	it("shows an ask once it closes, wherever an older copy of it is", () => {
		const own = feedOf({ open: [], recent: [{ ...asked("a", 3, 9), status: "closed" }] });
		const workspace = feedOf({ open: [asked("a", 3, 4)], recent: [] });
		const merged = mergeInboxes(own, workspace, { open: { items: [asked("a", 3, 4)] } });
		expect(ids(merged.open)).toEqual([]);
		expect(ids(merged.recent)).toEqual(["a"]);
	});

	it("is live once both feeds are, and reconnecting while either is", () => {
		const own = feedOf({ open: [], recent: [] });
		const workspace = feedOf({ open: [], recent: [] });
		expect(mergeInboxes(own, initialInbox, {}).status).toBe("connecting");
		expect(mergeInboxes(own, workspace, {}).status).toBe("live");
		const dropped = applyEvent(own, { type: "disconnected" });
		expect(mergeInboxes(dropped, workspace, {}).status).toBe("reconnecting");
		const back = applyEvent(dropped, { type: "snapshot", snapshot: { open: [], recent: [] } });
		expect(mergeInboxes(back, workspace, {}).status).toBe("live");
	});

	it("has stopped once either feed has, with that feed's refusal", () => {
		const refusal = new ApiError({ status: 403, code: "not_a_member", message: "Not yours." });
		const own = feedOf({ open: [asked("a", 3, 9)], recent: [] });
		const stopped = applyEvent(initialInbox, { type: "stopped", refusal });
		const dropped = applyEvent(own, { type: "disconnected" });

		for (const merged of [
			mergeInboxes(own, stopped, {}),
			mergeInboxes(stopped, own, {}),
			mergeInboxes(dropped, stopped, {}),
		]) {
			expect(merged).toMatchObject({ status: "stopped", refusal });
			expect(ids(merged.open)).toEqual(["a"]);
		}

		expect(mergeInboxes(own, own, {})).not.toHaveProperty("refusal");
	});

	it("pages on from the newer of the feeds' cursors", () => {
		const own = feedOf({ open: [], recent: [], nextOpen: "9_a" });
		const workspace = feedOf({ open: [], recent: [], nextOpen: "7_b", nextRecent: "5_c" });
		expect(mergeInboxes(own, workspace, {}).more).toEqual({ open: "9_a", recent: "5_c" });
		expect(mergeInboxes(workspace, own, {}).more?.open).toBe("9_a");
		const ended = feedOf({ open: [], recent: [] });
		expect(mergeInboxes(ended, workspace, {}).more?.open).toBe("7_b");
		expect(mergeInboxes(ended, ended, {}).more).toEqual({});
	});

	it("pages on from a loaded page's cursor, and no further once one ends the list", () => {
		const own = feedOf({ open: [asked("a", 10)], recent: [], nextOpen: "10_a" });
		const workspace = feedOf({ open: [], recent: [] });
		const loaded = { items: [asked("b", 8)], nextBefore: "8_b" };
		const merged = mergeInboxes(own, workspace, { open: loaded });
		expect(ids(merged.open)).toEqual(["a", "b"]);
		expect(merged.more?.open).toBe("8_b");
		expect(mergeInboxes(own, workspace, { open: { items: [] } }).more?.open).toBeUndefined();
	});
});

/** A client following both feeds, its sockets open and each feed's snapshot heard. */
const following = async (
	snapshots: { readonly own: Snapshot; readonly workspace: Snapshot },
	pages: (url: URL) => Response | Promise<Response>,
) => {
	FakeSocket.opened.length = 0;

	const { calls, fetch } = recording({
		"POST /api/v1/events/tickets": ticketing(),
		"GET /api/v1/asks": pages,
	});

	const client = createLoopbackClient({
		baseUrl: "https://lb.test",
		token: "secret",
		fetch,
		WebSocket: fakeSockets,
	});

	const stop = client.inbox.subscribe(() => undefined);
	await until(() => FakeSocket.opened.length === 2);
	feedSocket("own")?.receive({ type: "snapshot", snapshot: snapshots.own });
	feedSocket("workspace")?.receive({ type: "snapshot", snapshot: snapshots.workspace });
	await until(() => client.inbox.getSnapshot().status === "live");

	return { client, calls, stop };
};

/** A closed question, closed at `closed`, in ms. */
const shut = (id: string, closedAtMs: number): QuestionAsk => ({
	...asked(id, closedAtMs - 100, closedAtMs),
	status: "closed",
	closedAt: at(closedAtMs),
});

const owned = (owner: string, theirAsk: QuestionAsk): QuestionAsk => ({ ...theirAsk, owner });

const owners = (asks: ReadonlyArray<Ask>) => asks.map((item) => `${item.owner}/${item.id}`);

/** Bo's ask, as one shared with the person reaches them on their workspace feed. */
const his = (theirs: QuestionAsk): Ask => ({ ...theirs, owner: "bo" });

/** The server's pages, by the cursor each is asked for before. */
interface PagesBefore {
	readonly [before: string]: { items: Array<Ask>; nextBefore?: string };
}

describe("what an inbox heard past where its lists stop", () => {
	it("keeps what a feed heard past each list's stop, by key, and nothing a list shows", () => {
		const own = feedOf({
			open: [asked("a", 10), asked("z", 5)],
			recent: [shut("b", 20), shut("y", 3)],
			nextOpen: "10_a",
			nextRecent: "20_b",
		});

		const workspace = feedOf({ open: [his(asked("x", 4))], recent: [], nextOpen: "9_c" });
		const merged = mergeInboxes(own, workspace, {});
		expect(ids(merged.open)).toEqual(["a"]);
		expect(ids(merged.recent)).toEqual(["b"]);

		expect([...merged.heard.keys()].toSorted()).toEqual(
			[askKey(asked("z", 5)), askKey(shut("y", 3)), askKey(his(asked("x", 4)))].toSorted(),
		);
		expect(merged.heard.get(askKey(his(asked("x", 4))))).toEqual(his(asked("x", 4)));
		// A feed lists all it heard: nothing is past a stop of its own.
		expect(own.heard.size).toBe(0);
		expect(initialInbox.heard.size).toBe(0);
	});
});

describe("an inbox's pages, through the client", () => {
	it("folds a loaded page in and carries on from it", async () => {
		const full = Array.from({ length: 50 }, (_, index) => asked(`p${index}`, 98 - index));

		const { client, calls, stop } = await following(
			{
				own: { open: [asked("a", 100)], recent: [], nextOpen: "99_a" },
				workspace: { open: [], recent: [], nextOpen: "70_b" },
			},
			() => Response.json({ items: full, nextBefore: "49_p49" }),
		);

		expect(client.inbox.getSnapshot().more?.open).toBe("99_a");
		await client.more("open");
		expect(calls.at(-1)?.url).toBe("https://lb.test/api/v1/asks?open=true&before=99_a&limit=50");
		await until(() => client.inbox.getSnapshot().open.length === 51);
		expect(ids(client.inbox.getSnapshot().open)).toEqual(["a", ...ids(full)]);
		expect(client.inbox.getSnapshot().more?.open).toBe("49_p49");
		stop();
	});

	it("asks on while a page comes back short with more to come, until a page's worth has come", async () => {
		// The server stopped looking past asks it left out: nothing to show down to 80, then one down
		// to 60, then the rest of a page's worth.
		const rest = Array.from({ length: 49 }, (_, index) => asked(`r${index}`, 59 - index));

		const pages: PagesBefore = {
			"99_a": { items: [], nextBefore: "80_" },
			"80_": { items: [asked("b", 70)], nextBefore: "60_x" },
			"60_x": { items: rest, nextBefore: "11_r48" },
		};

		const { client, calls, stop } = await following(
			{
				own: { open: [asked("a", 100)], recent: [], nextOpen: "99_a" },
				workspace: { open: [], recent: [] },
			},
			(url) => Response.json(pages[url.searchParams.get("before") ?? ""] ?? { items: [] }),
		);

		await client.more("open");
		expect(calls.filter((call) => call.url.includes("/asks")).map((call) => call.url)).toEqual([
			"https://lb.test/api/v1/asks?open=true&before=99_a&limit=50",
			"https://lb.test/api/v1/asks?open=true&before=80_&limit=50",
			"https://lb.test/api/v1/asks?open=true&before=60_x&limit=50",
		]);
		await until(() => client.inbox.getSnapshot().open.length === 51);
		expect(ids(client.inbox.getSnapshot().open)).toEqual(["a", "b", ...ids(rest)]);
		expect(client.inbox.getSnapshot().more?.open).toBe("11_r48");
		stop();
	});

	it("shows once, in its place, an ask changed live past the loaded page, once a page holds it", async () => {
		const { client, stop } = await following(
			{
				own: { open: [asked("a", 10)], recent: [], nextOpen: "10_a" },
				workspace: { open: [], recent: [] },
			},
			() => Response.json({ items: [asked("y", 7), asked("z", 5, 5), asked("x", 4)] }),
		);

		// An agent answers on z, which is past the page the inbox holds, and then on a, which isn't.
		feedSocket("own")?.receive({ type: "ask.updated", ask: asked("z", 5, 12) });
		feedSocket("own")?.receive({ type: "ask.updated", ask: asked("a", 10, 13) });
		await until(() => client.inbox.getSnapshot().open[0]?.updatedAt === at(13));
		// z waits for the page that holds it, so the list never skips what lies between.
		expect(ids(client.inbox.getSnapshot().open)).toEqual(["a"]);
		expect(client.inbox.getSnapshot().more?.open).toBe("10_a");
		await client.more("open");
		await until(() => client.inbox.getSnapshot().open.length === 4);
		const { open, more } = client.inbox.getSnapshot();
		expect(ids(open)).toEqual(["a", "y", "z", "x"]);
		// The copy heard live is newer than the page's, and is the one shown.
		expect(open[2]?.updatedAt).toBe(at(12));
		expect(more).toEqual({});
		stop();
	});

	it("keeps an ask a feed heard past the open list's stop in what it heard, until a page holds it", async () => {
		const { client, stop } = await following(
			{
				own: { open: [asked("a", 10)], recent: [], nextOpen: "10_a" },
				workspace: { open: [], recent: [] },
			},
			() => Response.json({ items: [asked("z", 5, 5)] }),
		);

		// An agent answers on z, past the open list's stop: the list leaves it out, and the inbox
		// keeps it by its key, as the feed heard it.
		const z = asked("z", 5, 12);
		feedSocket("own")?.receive({ type: "ask.updated", ask: z });
		await until(() => client.inbox.getSnapshot().heard.has(askKey(z)));
		expect(ids(client.inbox.getSnapshot().open)).toEqual(["a"]);
		expect(client.inbox.getSnapshot().heard.get(askKey(z))).toEqual(z);
		// Once a page holds it, the list shows it, the copy heard live, and it is heard past no stop.
		await client.more("open");
		await until(() => client.inbox.getSnapshot().open.length === 2);
		expect(client.inbox.getSnapshot().open[1]).toEqual(z);
		expect(client.inbox.getSnapshot().heard.size).toBe(0);
		stop();
	});

	it("lets go of its pages when a feed starts afresh, and of a page that no longer carries on", async () => {
		const { promise: held, resolve: release } = Promise.withResolvers<void>();

		let pages = 0;

		const { client, stop } = await following(
			{
				own: { open: [asked("a", 10)], recent: [], nextOpen: "10_a" },
				workspace: { open: [], recent: [] },
			},
			async () => {
				pages += 1;

				if (pages === 2) {
					await held;
				}

				return Response.json({ items: [asked(`p${pages}`, 8)] });
			},
		);

		await client.more("open");
		await until(() => client.inbox.getSnapshot().open.length === 2);
		// The own feed reconnects, and its snapshot starts the lists afresh.
		feedSocket("own")?.receive({
			type: "snapshot",
			snapshot: { open: [asked("b", 12)], recent: [], nextOpen: "12_b" },
		});
		await until(() => ids(client.inbox.getSnapshot().open).join() === "b");
		expect(client.inbox.getSnapshot().more?.open).toBe("12_b");

		// A page asked for from there lands once the lists have started afresh from elsewhere.
		const loading = client.more("open");
		await until(() => pages === 2);
		feedSocket("own")?.receive({
			type: "snapshot",
			snapshot: { open: [asked("c", 14)], recent: [], nextOpen: "14_c" },
		});
		await until(() => ids(client.inbox.getSnapshot().open).join() === "c");
		release();
		await loading;
		await new Promise((resolve) => {
			setTimeout(resolve, 50);
		});
		expect(ids(client.inbox.getSnapshot().open)).toEqual(["c"]);
		expect(client.inbox.getSnapshot().more?.open).toBe("14_c");
		stop();
	});

	it("shows each list in order down to where it carries on, and pages on with none skipped", async () => {
		// Each store's asks, interleaved in time: the workspace's fall between the person's own.
		const own = {
			open: [20, 16, 12, 8, 4].map((ms) => asked(`o${ms}`, ms)),
			recent: [530, 526, 522, 518, 514].map((ms) => shut(`o${ms}`, ms)),
		};

		const workspace = {
			open: [19, 18, 17, 15, 14, 13, 11, 10, 9].map((ms) => asked(`w${ms}`, ms)),
			recent: [529, 528, 527, 525, 524, 523, 521, 520, 519].map((ms) => shut(`w${ms}`, ms)),
		};

		type List = "open" | "recent";

		/** Every ask of a list, in the order the server keeps it. */
		const every = (list: List) =>
			[...own[list], ...workspace[list]].toSorted((a, b) =>
				isNewer(askPosition(a, list), askPosition(b, list)) ? -1 : 1,
			);

		/** A page of `asks`, newest first, of `size`, and where it carries on when it does. */
		const pageOf = (asks: ReadonlyArray<Ask>, list: List, size: number) => {
			const items = asks.slice(0, size);
			const last = items.at(-1);

			return asks.length > size && last !== undefined
				? { items, next: cursorOf(askPosition(last, list)) }
				: { items, next: undefined };
		};

		/** A store's first frame: a page of three of each list. */
		const firstOf = (store: typeof own): Snapshot => {
			const open = pageOf(store.open, "open", 3);
			const recent = pageOf(store.recent, "recent", 3);

			const lists = { open: open.items, recent: recent.items };
			const opens = open.next === undefined ? lists : { ...lists, nextOpen: open.next };

			return recent.next === undefined ? opens : { ...opens, nextRecent: recent.next };
		};

		const { client, stop } = await following(
			{ own: firstOf(own), workspace: firstOf(workspace) },
			// The server's page of both stores merged: the five asks before the cursor.
			(url) => {
				const list: List = url.searchParams.get("open") === "true" ? "open" : "recent";
				const before = positionOf(url.searchParams.get("before") ?? "");

				const past = every(list).filter(
					(item) => before !== undefined && isNewer(before, askPosition(item, list)),
				);

				const { items, next } = pageOf(past, list, 5);

				return Response.json(next === undefined ? { items } : { items, nextBefore: next });
			},
		);

		/** What each list must show: every ask down to where it carries on, each once. */
		const shown = (list: List, state: InboxState = client.inbox.getSnapshot()) => {
			const end = state.more?.[list];
			const position = end === undefined ? undefined : positionOf(end);

			const expected = every(list).filter(
				(item) => position === undefined || !isNewer(position, askPosition(item, list)),
			);

			expect(ids(state[list]), list).toEqual(ids(expected));
		};

		// The first frames stop at the workspace's third ask: nothing of the person's past it shows.
		expect(client.inbox.getSnapshot().more).toEqual({ open: "17_w17", recent: "527_w527" });
		expect(ids(client.inbox.getSnapshot().open)).toEqual(["o20", "w19", "w18", "w17"]);
		shown("open");
		shown("recent");
		// One call of `more` loads the rest of each list, two pages of five: each comes back short of
		// a page's worth with more to come, so the client asks on. Every state on the way skips none.
		const states: Array<InboxState> = [];
		const watching = client.inbox.subscribe(() => states.push(client.inbox.getSnapshot()));
		await client.more("open");
		await client.more("recent");
		await until(() => Object.keys(client.inbox.getSnapshot().more ?? {}).length === 0);
		watching();
		expect(states.length).toBeGreaterThanOrEqual(4);

		for (const state of states) {
			shown("open", state);
			shown("recent", state);
		}

		const { open, recent, more } = client.inbox.getSnapshot();
		expect(ids(open)).toEqual(ids(every("open")));
		expect(ids(recent)).toEqual(ids(every("recent")));
		expect(more).toEqual({});
		stop();
	});

	it("leaves an ask archived from a loaded page out of recent, and shows it again once unarchived", async () => {
		const { client, stop } = await following(
			{
				own: { open: [], recent: [shut("a", 500)], nextRecent: "500_a" },
				workspace: { open: [], recent: [] },
			},
			() => Response.json({ items: [shut("b", 400), shut("c", 300)] }),
		);

		await client.more("recent");
		await until(() => ids(client.inbox.getSnapshot().recent).join() === "a,b,c");
		// Archiving leaves its `updatedAt` as it was, so only `archivedAt` tells the page's copy apart.
		feedSocket("own")?.receive({
			type: "ask.updated",
			ask: { ...shut("b", 400), archivedAt: at(600) },
		});
		await until(() => ids(client.inbox.getSnapshot().recent).join() === "a,c");
		feedSocket("own")?.receive({ type: "ask.updated", ask: shut("b", 400) });
		await until(() => ids(client.inbox.getSnapshot().recent).join() === "a,b,c");
		expect(client.inbox.getSnapshot().recent[1]).not.toHaveProperty("archivedAt");
		stop();
	});

	it("keeps two owners' asks with one id apart", async () => {
		const adas = owned("ada", asked("a", 300));
		const bos = owned("bo", asked("a", 200));
		const own = feedOf({ open: [adas], recent: [] });
		const workspace = feedOf({ open: [bos], recent: [] });
		expect(owners(mergeInboxes(own, workspace, {}).open)).toEqual(["ada/a", "bo/a"]);

		// A change to bo's "a" replaces his alone, and leaves ada's as it was.
		const changed = applyEvent(workspace, {
			type: "ask.updated",
			ask: { ...bos, updatedAt: at(400) },
		});

		const merged = mergeInboxes(own, changed, {}).open;
		expect(owners(merged)).toEqual(["ada/a", "bo/a"]);
		expect(merged.map((item) => item.updatedAt)).toEqual([at(300), at(400)]);

		// A sharee's workspace feed holds both: the change still reaches bo's alone.
		const shared = applyEvent(feedOf({ open: [adas, bos], recent: [] }), {
			type: "ask.updated",
			ask: { ...bos, updatedAt: at(400) },
		});

		expect(shared.open.map((item) => `${item.owner}/${item.updatedAt}`)).toEqual([
			`ada/${at(300)}`,
			`bo/${at(400)}`,
		]);

		// One archived from a loaded page leaves only its own.
		const shutAt = (openAsk: QuestionAsk, closedAtMs: number): Ask => ({
			...openAsk,
			status: "closed",
			updatedAt: at(closedAtMs),
			closedAt: at(closedAtMs),
		});

		const { client, stop } = await following(
			{
				own: { open: [], recent: [], nextRecent: "500_z" },
				workspace: { open: [], recent: [] },
			},
			() => Response.json({ items: [shutAt(adas, 400), shutAt(bos, 300)] }),
		);

		await client.more("recent");
		await until(() => client.inbox.getSnapshot().recent.length === 2);
		feedSocket("workspace")?.receive({
			type: "ask.updated",
			ask: { ...shutAt(bos, 300), archivedAt: at(600) },
		});
		await until(() => client.inbox.getSnapshot().recent.length === 1);
		expect(owners(client.inbox.getSnapshot().recent)).toEqual(["ada/a"]);
		stop();
	});

	it("drops an ask the server removes, wherever it was", async () => {
		const { client, stop } = await following(
			{
				own: { open: [], recent: [] },
				workspace: {
					open: [his(asked("o", 30))],
					recent: [his(shut("r", 500))],
					nextOpen: "30_o",
				},
			},
			() => Response.json({ items: [his(asked("p", 20))] }),
		);

		await client.more("open");
		await until(() => ids(client.inbox.getSnapshot().open).join() === "o,p");
		expect(ids(client.inbox.getSnapshot().recent)).toEqual(["r"]);

		// Bo unshares the open ask the feed holds, the closed one, and the one a loaded page holds.
		for (const askId of ["o", "r", "p"]) {
			feedSocket("workspace")?.receive({ type: "ask.removed", askId, owner: "bo" });
		}

		await until(() => {
			const { open, recent } = client.inbox.getSnapshot();

			return open.length === 0 && recent.length === 0;
		});
		stop();
	});

	it("drops only the ask the server removes, by its owner and id", async () => {
		const adas: Ask = { ...asked("a", 300), owner: "ada" };
		const bos = his(asked("a", 200));
		const held = feedOf({ open: [adas, bos], recent: [{ ...shut("a", 500), owner: "ada" }] });
		const removed = applyEvent(held, { type: "ask.removed", askId: "a", owner: "bo" });
		expect(owners(removed.open)).toEqual(["ada/a"]);
		expect(owners(removed.recent)).toEqual(["ada/a"]);

		// So does a loaded page.
		const { client, stop } = await following(
			{
				own: { open: [], recent: [] },
				workspace: { open: [], recent: [], nextOpen: "400_z" },
			},
			() => Response.json({ items: [adas, bos] }),
		);

		await client.more("open");
		await until(() => client.inbox.getSnapshot().open.length === 2);
		feedSocket("workspace")?.receive({ type: "ask.removed", askId: "a", owner: "bo" });
		await until(() => client.inbox.getSnapshot().open.length === 1);
		expect(owners(client.inbox.getSnapshot().open)).toEqual(["ada/a"]);
		stop();
	});

	it("lets go of a removed group's asks, loaded pages included, when the workspace feed starts again", async () => {
		const { client, stop } = await following(
			{
				own: { open: [], recent: [] },
				workspace: { open: [his(asked("o", 30))], recent: [], nextOpen: "30_o" },
			},
			() => Response.json({ items: [his(asked("p", 20))], nextBefore: "20_p" }),
		);

		await client.more("open");
		await until(() => ids(client.inbox.getSnapshot().open).join() === "o,p");
		expect(client.inbox.getSnapshot().more?.open).toBe("20_p");
		// The group they saw both by is removed: the workspace feed is closed, and reconnects.
		feedSocket("workspace")?.drop();
		await until(() => client.inbox.getSnapshot().status === "reconnecting");
		await until(() => FakeSocket.opened.length === 3);
		const again = FakeSocket.opened[2];
		expect(again?.protocols[1]).toMatch(/^loopback\.ticket\.workspace\.pass\d+$/);
		// Its first frame lacks them, and starts the lists afresh.
		again?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		await until(() => client.inbox.getSnapshot().status === "live");
		expect(client.inbox.getSnapshot()).toMatchObject({ open: [], recent: [], more: {} });
		stop();
	});

	it("loads nothing when a list has no more", async () => {
		const { client, calls, stop } = await following(
			{ own: { open: [], recent: [] }, workspace: { open: [], recent: [] } },
			() => Response.json({ items: [] }),
		);

		await client.more("recent");
		expect(calls.filter((call) => call.url.includes("/asks"))).toEqual([]);
		stop();
	});
});

describe("whose asks are paused", () => {
	const ends = "2026-12-07T00:00:00.000Z";
	const before = Date.parse(ends) - 1;
	const snapshot = { type: "snapshot", snapshot: { open: [], recent: [] } } as const;

	it("is as the feed last said, until the pause ends by itself, and no one's after a snapshot", () => {
		const started = applyEvent(initialInbox, snapshot);
		expect(pausedUntil(started, "ada", before)).toBeUndefined();
		const paused = applyEvent(started, { type: "paused", owner: "ada", until: ends });
		expect(pausedUntil(paused, "ada", before)).toBe(ends);
		expect(pausedUntil(paused, "bo", before)).toBeUndefined();
		expect(pausedUntil(paused, "ada", Date.parse(ends))).toBeUndefined();
		// Said while the socket was down, and gone: the next snapshot starts afresh.
		expect(pausedUntil(applyEvent(paused, { type: "disconnected" }), "ada", before)).toBe(ends);
		expect(pausedUntil(applyEvent(paused, snapshot), "ada", before)).toBeUndefined();
		// And what it says of whose are is whole.
		const said = applyEvent(paused, { ...snapshot, paused: [{ owner: "bo", until: ends }] });
		expect(pausedUntil(said, "ada", before)).toBeUndefined();
		expect(pausedUntil(said, "bo", before)).toBe(ends);
		const resumed = applyEvent(paused, { type: "paused", owner: "ada" });
		expect(pausedUntil(resumed, "ada", before)).toBeUndefined();
	});

	it("is the person's own from their feed, and everyone else's from the workspace's", () => {
		const own = applyEvent(initialInbox, { type: "paused", owner: "ada", until: ends });
		const workspace = applyEvent(initialInbox, { type: "paused", owner: "bo", until: ends });
		const merged = mergeInboxes(own, workspace, {});
		expect(pausedUntil(merged, "ada", before)).toBe(ends);
		expect(pausedUntil(merged, "bo", before)).toBe(ends);
		expect(pausedUntil(merged, "cy", before)).toBeUndefined();
	});
});
