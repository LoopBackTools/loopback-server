import { SOCKET_LASTS_HEADER } from "@loopbacktools/contract";
import type { Peer } from "@loopbacktools/contract/room";
import type { Ask } from "@loopbacktools/contract/schema";
import { Effect, Fiber, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/index.ts";
import type { FeedEvent, InboxState, RoomConnection } from "../src/index.ts";
import { FakeSocket, fakeSockets, recording } from "./fakes.ts";

/**
 * A socket ends as the credential it was opened with runs out. Its ticket's answer says how long that
 * is, and the client has the next one open before then, so a feed hears each change once and a room
 * stays open. The sockets are the test's, and so are the seconds each lasts, which are few: one with
 * less than a minute left is followed halfway.
 */

/** The close code of a socket the server ends as its credential runs out. */
const ENDED = 4002;

const ask = (id: string): Ask => ({
	kind: "question",
	prompt: {
		questions: [{ question: "Tabs or spaces?", options: [{ label: "Tabs" }, { label: "Spaces" }] }],
	},
	id,
	status: "awaiting_human",
	version: 1,
	waiting: true,
	raisedBy: { id: "ada" },
	owner: "ada",
	audience: { workspace: false, groups: [], canDecide: false },
	permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
	thread: [],
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
});

const opened = (id: string) => ({ type: "ask.opened" as const, ask: ask(id) });

const snapshot = (...ids: ReadonlyArray<string>) => ({
	type: "snapshot" as const,
	snapshot: { open: ids.map(ask), recent: [] },
});

/**
 * What a ticket's answer is: how many seconds its socket lasts, as a number or as its header writes
 * them, none for no end, or a refusal.
 */
type Issued = number | string | undefined | Response;

/**
 * A server whose nth ticket, for each path that issues them, is the nth of `issued`, and the last of
 * them from then on. A ticket is named by its path's feed, or `room`, and its turn, from 1.
 */
const serverOf = (issued: ReadonlyArray<Issued>) => {
	const turns = new Map<string, number>();

	const issue = (name: string) => {
		const turn = (turns.get(name) ?? 0) + 1;
		turns.set(name, turn);
		const given = issued[Math.min(turn, issued.length) - 1];

		// oxlint-disable-next-line @nkzw/no-instanceof -- a refusal is given as the response it is
		if (given instanceof Response) {
			return given.clone();
		}

		return Response.json(
			{ ticket: `${name}.${turn}`, expiresAt: "2026-01-01T00:01:00.000Z" },
			given === undefined
				? { status: 201 }
				: { status: 201, headers: { [SOCKET_LASTS_HEADER]: String(given) } },
		);
	};

	const { fetch } = recording({
		"POST /api/v1/events/tickets": (url) => issue(url.searchParams.get("feed") ?? ""),
		"POST /api/v1/asks/thread-1/room": () => issue("room"),
		"GET /api/v1/asks": () => Response.json({ items: [ask("older")] }),
	});

	return {
		client: make({ baseUrl: "https://lb.test", token: "t", fetch, WebSocket: fakeSockets }),
		asked: (name: string) => turns.get(name) ?? 0,
	};
};

/** The socket opened with a path's nth ticket, once it is. */
const socketOf = async (name: string, turn: number) => {
	const offered = `loopback.ticket.${name}.${turn}`;
	const found = () => FakeSocket.opened.find(({ protocols }) => protocols[1] === offered);
	await expect.poll(found, { timeout: 4000, interval: 5 }).toBeDefined();
	const socket = found();

	if (socket === undefined) {
		throw new Error(`No socket for ${offered}.`);
	}

	return socket;
};

const pause = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/** What each test leaves running, which its end stops. */
const running: Array<() => void> = [];

beforeEach(() => {
	FakeSocket.opened.length = 0;
});

afterEach(() => {
	for (const stop of running.splice(0)) {
		stop();
	}
});

/** An event's type, and the ask it tells of. */
const nameOf = (event: FeedEvent) =>
	event.type === "ask.opened" || event.type === "ask.updated"
		? `${event.type} ${event.ask.id}`
		: event.type;

/** Follows a client's events, keeping those of the person's own feed, each as its type and its ask. */
const following = ({ client }: ReturnType<typeof serverOf>) => {
	const heard: Array<string> = [];

	const fiber = Effect.runFork(
		Stream.runForEach(client.events, (event) =>
			Effect.sync(() => {
				if (event.feed === "own") {
					heard.push(nameOf(event));
				}
			}),
		),
	);

	running.push(() => {
		Effect.runFork(Fiber.interrupt(fiber));
	});

	return heard;
};

describe("a feed whose socket is about to end", () => {
	it.each([
		["for 30 days, longer than a timer waits", 30 * 24 * 60 * 60],
		["until 2286", 8_200_000_000],
		["for more seconds than a number writes without an exponent", "1000000000000000000000"],
		["for a time written with an exponent, which isn't whole seconds", "1e+21"],
	])(
		"stays live on the one socket, asking for no other, while its credential lasts %s",
		async (_, lasts) => {
			const server = serverOf([lasts]);
			const heard = following(server);
			const first = await socketOf("own", 1);
			first.receive(snapshot());
			await pause(500);
			first.receive(opened("a"));

			await expect.poll(() => heard.at(-1)).toBe("ask.opened a");
			expect(heard).toEqual(["snapshot", "ask.opened a"]);
			expect(server.asked("own")).toBe(1);
			expect(first.readyState).toBe(FakeSocket.OPEN);
		},
	);

	it("hears each change once and in order, with the next socket open before the one in use ends, and starts nothing afresh", async () => {
		const server = serverOf([2, undefined]);
		const heard = following(server);
		const first = await socketOf("own", 1);
		first.receive(snapshot());
		first.receive(opened("a"));

		const second = await socketOf("own", 2);
		expect(first.readyState).toBe(FakeSocket.OPEN);
		second.receive(snapshot("a"));
		// While both are open the server sends each change to both, and each comes when it does.
		first.receive(opened("b"));
		second.receive(opened("b"));
		second.receive(opened("c"));
		first.receive(opened("c"));
		// The one in use has ended before this change, so only the next is sent it.
		second.receive(opened("d"));
		first.closeWith(ENDED);
		second.receive(opened("e"));

		await expect.poll(() => heard.at(-1)).toBe("ask.opened e");
		expect(heard).toEqual([
			"snapshot",
			...["a", "b", "c", "d", "e"].map((id) => `ask.opened ${id}`),
		]);
		expect(server.asked("own")).toBe(2);
	});

	it("keeps what more pages were loaded as the next socket takes over", async () => {
		const { client } = serverOf([2, undefined]);
		const states: Array<InboxState> = [];

		const fiber = Effect.runFork(
			Stream.runForEach(client.inbox, (state) => Effect.sync(() => states.push(state))),
		);

		running.push(() => {
			Effect.runFork(Fiber.interrupt(fiber));
		});
		const first = await socketOf("own", 1);
		const others = await socketOf("workspace", 1);
		others.receive(snapshot());

		first.receive({
			type: "snapshot",
			snapshot: { open: [ask("a")], recent: [], nextOpen: "1767225600000.a" },
		});
		const openNow = () => states.at(-1)?.open.map(({ id }) => id);
		await expect.poll(openNow).toEqual(["a"]);
		await Effect.runPromise(client.more("open"));
		await expect.poll(openNow).toContain("older");

		const [second, othersNext] = await Promise.all([socketOf("own", 2), socketOf("workspace", 2)]);
		othersNext.receive(snapshot());
		second.receive({
			type: "snapshot",
			snapshot: { open: [ask("a")], recent: [], nextOpen: "1767225600000.a" },
		});
		first.closeWith(ENDED);
		others.closeWith(ENDED);
		second.receive(opened("b"));
		await expect.poll(openNow).toContain("b");
		expect(openNow()).toContain("older");
		expect(new Set(states.slice(2).map(({ status }) => status))).toEqual(new Set(["live"]));
	});

	it.each([
		["is lost", 1006],
		["is closed to start afresh", 4001],
		["is closed for new code", 1012],
	])(
		"hears everything as it stands from the next socket when the one in use %s",
		async (_, code) => {
			const heard = following(serverOf([2, undefined]));
			const first = await socketOf("own", 1);
			first.receive(snapshot());
			const second = await socketOf("own", 2);
			second.receive(snapshot("a"));
			second.receive(opened("b"));
			first.closeWith(code);
			await expect.poll(() => heard).toEqual(["snapshot", "snapshot", "ask.opened b"]);
		},
	);

	it("hears everything as it stands from a next socket that only began once the one in use had ended", async () => {
		const heard = following(serverOf([1, undefined]));
		const first = await socketOf("own", 1);
		first.receive(snapshot());
		const second = await socketOf("own", 2);
		await pause(1000);
		second.receive(snapshot("a"));
		first.closeWith(ENDED);
		await expect.poll(() => heard).toEqual(["snapshot", "snapshot"]);
	});

	it("is heard until it ends when no next one can be opened, and then connects again", async () => {
		const refused = Response.json({ code: "core.starting", message: "Wait." }, { status: 503 });
		const server = serverOf([2, refused, undefined]);
		const heard = following(server);
		const first = await socketOf("own", 1);
		first.receive(snapshot());
		await expect.poll(() => server.asked("own"), { timeout: 4000 }).toBe(2);
		first.receive(opened("a"));
		await pause(300);
		expect(server.asked("own")).toBe(2);
		first.closeWith(ENDED);

		const second = await socketOf("own", 3);
		second.receive(snapshot("a"));
		await expect
			.poll(() => heard)
			.toEqual(["snapshot", "ask.opened a", "disconnected", "snapshot"]);
	});

	it("lets go of a next socket that would end no later, as its credential wasn't renewed, and tries no other", async () => {
		// The second, asked for a second later, has a second left, as the first has.
		const server = serverOf([2, 1, undefined]);
		const heard = following(server);
		const first = await socketOf("own", 1);
		first.receive(snapshot());
		const second = await socketOf("own", 2);
		await expect.poll(() => second.closed).toBe(true);
		first.receive(opened("a"));
		await pause(700);
		expect(server.asked("own")).toBe(2);
		expect(heard).toEqual(["snapshot", "ask.opened a"]);
		first.closeWith(ENDED);
		await socketOf("own", 3);
		expect(heard).toEqual(["snapshot", "ask.opened a", "disconnected"]);
	});
});

describe("a room whose socket is about to end", () => {
	const sam: Peer = {
		id: "sam",
		name: "Sam",
		kind: "person",
		tone: 0,
		canEdit: true,
		clients: ["c1"],
	};

	const at = { block: 0, version: 1, rev: 3 };
	const thread = { id: "thread-1", owner: "ada" };

	/** The test's room, and each state it has moved to. */
	const join = ({ client }: ReturnType<typeof serverOf>, revs = () => [{ at }]) => {
		const room: RoomConnection = client.room(thread, { revs });
		const states: Array<string> = [];
		room.onState(({ status }) => states.push(status));
		running.push(() => room.close());

		return { room, states };
	};

	const admit = (socket: FakeSocket, client: string) => {
		socket.receive({ v: 1, t: "admitted", client, you: "sam", peers: [sam] });
	};

	it("moves to the next as it is admitted on it, says there what it holds by then, closes the one before, and stays open throughout", async () => {
		let rev = 3;
		const { room, states } = join(serverOf([2, undefined]), () => [{ at: { ...at, rev } }]);
		const first = await socketOf("room", 1);
		admit(first, "c1");
		const second = await socketOf("room", 2);
		expect([room.client(), first.closed]).toEqual(["c1", false]);

		rev = 9;
		admit(second, "c2");
		expect([room.client(), first.closed]).toEqual(["c2", true]);
		expect(second.sent).toEqual([
			JSON.stringify({ v: 1, t: "hello", docs: [{ at: { ...at, rev: 9 } }] }),
		]);

		room.send({ v: 1, t: "pointer", at, x: 1, y: 2 });
		expect([first.sent, second.sent].map(({ length }) => length)).toEqual([1, 2]);
		first.receive({ v: 1, t: "peers", peers: [] });
		expect(room.peers()).toEqual([sam]);
		first.closeWith(1000);
		await pause(50);
		expect(states).toEqual(["open"]);
	});

	it("stays on the one in use until it ends when no next one can be opened, and then connects again", async () => {
		const refused = Response.json({ code: "core.starting", message: "Wait." }, { status: 503 });
		const server = serverOf([2, refused, undefined]);
		const { room, states } = join(server);
		const first = await socketOf("room", 1);
		admit(first, "c1");
		await expect.poll(() => server.asked("room"), { timeout: 4000 }).toBe(2);
		await pause(50);
		expect([room.client(), room.state().status]).toEqual(["c1", "open"]);

		first.closeWith(ENDED);
		const second = await socketOf("room", 3);
		admit(second, "c2");
		expect(states).toEqual(["open", "connecting", "open"]);
	});
});
