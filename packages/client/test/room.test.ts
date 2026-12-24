import { decodeClientFrame } from "@loopbacktools/contract/room";
import type { Peer, PointerOut, ServerFrame, SourceAt } from "@loopbacktools/contract/room";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ApiError, make } from "../src/index.ts";
import type { RoomConnection } from "../src/index.ts";
import { FakeSocket, fakeSockets, recording, ticketing } from "./fakes.ts";

/**
 * A thread's room, as the client joins it: a pass from `POST /asks/{id}/room?owner=`, the event
 * socket opened with it, and `hello` once the room admits it, again on every reconnect, with what
 * the caller's documents say then. These sockets are the test's; the room the server runs is met
 * through the edge in the server's `test/edge/room-client.test.ts`.
 */

const thread = { id: "thread-1", owner: "ada" };

const ROOM_ROUTE = "POST /api/v1/asks/thread-1/room";

const at: SourceAt = { block: 0, version: 1, rev: 3 };

const sam: Peer = {
	id: "sam",
	name: "Sam",
	kind: "person",
	tone: 0,
	canEdit: true,
	clients: ["c1"],
};

const bo: Peer = { id: "bo", name: "Bo", kind: "person", tone: 1, canEdit: false, clients: ["c9"] };

/** A room's pass, refused with `status`, and asking to wait `retryAfter` seconds when given. */
const refusal = (status: number, code: string, retryAfter?: number) =>
	Response.json(
		{ code, message: `Refused with ${status}.` },
		retryAfter === undefined
			? { status }
			: { status, headers: { "Retry-After": String(retryAfter) } },
	);

/**
 * A server issuing a room's passes, answering each request with the next of `answers`, a pass for
 * each left out and for every request past them, and keeping when each request came.
 */
const roomServer = (answers: ReadonlyArray<Response | undefined> = []) => {
	const issue = ticketing();
	const asked: Array<number> = [];

	const server = recording({
		[ROOM_ROUTE]: (url) => {
			const answer = answers[asked.length];
			asked.push(Date.now());

			return answer ?? issue(url);
		},
	});

	return { ...server, asked };
};

const clientOf = (fetch: typeof globalThis.fetch) =>
	make({ baseUrl: "https://lb.test", token: "secret", fetch, WebSocket: fakeSockets });

/** The socket opened `nth`, from 0, once it is: a reconnect can wait for seconds. */
const opened = async (nth: number) => {
	await expect.poll(() => FakeSocket.opened.length, { timeout: 4000 }).toBeGreaterThan(nth);
	const socket = FakeSocket.opened[nth];

	if (socket === undefined) {
		throw new Error(`No socket ${nth}.`);
	}

	return socket;
};

/** What a socket sent, each frame as the room decodes it. */
const sentOn = (socket: FakeSocket) => socket.sent.map((data) => decodeClientFrame(data));

const hello = (...revs: ReadonlyArray<number>) => ({
	v: 1,
	t: "hello",
	docs: revs.map((rev) => ({ at: { ...at, rev } })),
});

/** The room admits `socket` as `client`, with Sam and whoever else is given in the room. */
const admit = (socket: FakeSocket, client: string, peers: ReadonlyArray<Peer> = [sam]) => {
	socket.receive({ v: 1, t: "admitted", client, you: "sam", peers: [...peers] });
};

/** Relays the last frame `from` sent to `to`, as the room does, saying who sent it. */
const relay = (from: FakeSocket, to: FakeSocket, by: string, client: string) => {
	const sent: unknown = JSON.parse(from.sent.at(-1) ?? "null");
	expect(sent).toMatchObject({ v: 1, t: "pointer" });
	to.receive({ ...Object(sent), by, client });
};

/** Waits as long as a reconnect would have taken, and more, so a test can say none came. */
const pastAReconnect = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 1200);
	});

/** Every room a test joined, which each test's end closes. */
const joined: Array<RoomConnection> = [];

/**
 * A room the test joins as Sam, holding one document at `at` unless `revs` says otherwise: kept, so
 * a test that fails before it closes its room leaves none reconnecting into the tests after it.
 */
const join = (fetch: typeof globalThis.fetch, revs = () => [{ at }]): RoomConnection => {
	const room = clientOf(fetch).room(thread, { revs });
	joined.push(room);

	return room;
};

afterEach(() => {
	for (const room of joined.splice(0)) {
		room.close();
	}
});

describe("a thread's room", () => {
	it("asks for a pass into the thread's room, opens the event socket with it, and once admitted says hello with the documents it holds", async () => {
		FakeSocket.opened.length = 0;
		const { calls, fetch } = roomServer();
		const room = join(fetch);
		expect(room.state()).toEqual({ status: "connecting" });
		const socket = await opened(0);

		expect(calls.map(({ url, init }) => [url, init?.method])).toEqual([
			["https://lb.test/api/v1/asks/thread-1/room?owner=ada", "POST"],
		]);

		expect(new Headers(calls[0]?.init?.headers).get("Authorization")).toBe("Bearer secret");
		expect(socket.url).toBe("wss://lb.test/api/v1/events");
		expect(socket.protocols).toEqual(["loopback.v1", "loopback.ticket.none.pass1"]);
		expect([room.client(), room.you(), room.peers()]).toEqual([undefined, undefined, []]);
		expect(socket.sent).toEqual([]);

		admit(socket, "c1");
		expect([room.client(), room.you(), room.peers()]).toEqual(["c1", "sam", [sam]]);
		expect(room.state()).toEqual({ status: "open" });
		expect(sentOn(socket)).toEqual([hello(3)]);
		room.close();
	});

	it("hears each frame by its type until it stops listening, keeps who is in the room, and passes over a frame it can't read", async () => {
		FakeSocket.opened.length = 0;
		const room = join(roomServer().fetch);
		const socket = await opened(0);
		const pointers: Array<ServerFrame> = [];
		const everyone: Array<ReadonlyArray<Peer>> = [];
		const stop = room.on("pointer", (frame) => pointers.push(frame));
		room.on("peers", (frame) => everyone.push(frame.peers));
		room.on("admitted", (frame) => everyone.push(frame.peers));
		admit(socket, "c1");

		const pointer: PointerOut = { v: 1, t: "pointer", at, x: 4, y: 2, by: "bo", client: "c9" };

		socket.dispatchEvent(new MessageEvent("message", { data: "{not json" }));
		socket.receive({ v: 1, t: "dance" });
		socket.receive({ v: 1, t: "pointer", at: { ...at }, x: 4, y: 2 });
		socket.receive({ v: 2, t: "peers", peers: [] });
		socket.receive({ ...pointer, at: { ...at } });
		socket.receive({ v: 1, t: "peers", peers: [{ ...sam }, { ...bo, clients: ["c9"] }] });
		expect(pointers).toEqual([pointer]);
		expect(everyone).toEqual([[sam], [sam, bo]]);
		expect(room.peers()).toEqual([sam, bo]);

		stop();
		socket.receive({ ...pointer, at: { ...at }, x: 5 });
		expect(pointers).toEqual([pointer]);
		room.close();
	});

	it("sends what it is given as it is, so two connections hear each other's pointer through the room", async () => {
		FakeSocket.opened.length = 0;
		const samRoom = join(roomServer().fetch);
		const samSocket = await opened(0);
		const boRoom = join(roomServer().fetch);
		const boSocket = await opened(1);
		admit(samSocket, "c1", [sam, bo]);
		admit(boSocket, "c9", [sam, bo]);
		const heardBySam: Array<ServerFrame> = [];
		const heardByBo: Array<ServerFrame> = [];
		samRoom.on("pointer", (frame) => heardBySam.push(frame));
		boRoom.on("pointer", (frame) => heardByBo.push(frame));

		samRoom.send({ v: 1, t: "pointer", at, x: 1, y: 2, saying: "Here?" });
		relay(samSocket, boSocket, "sam", "c1");
		boRoom.send({ v: 1, t: "pointer", at, gone: true });
		relay(boSocket, samSocket, "bo", "c9");

		expect(heardByBo).toEqual([
			{ v: 1, t: "pointer", at, x: 1, y: 2, saying: "Here?", by: "sam", client: "c1" },
		]);

		expect(heardBySam).toEqual([{ v: 1, t: "pointer", at, gone: true, by: "bo", client: "c9" }]);
		samRoom.close();
		boRoom.close();
	});

	it("reconnects a socket that drops, with a fresh pass, says hello with what revs says now, and is a new client, dropping what it is sent meanwhile", async () => {
		FakeSocket.opened.length = 0;
		const { calls, fetch } = roomServer();
		let rev = 3;
		const room = join(fetch, () => [{ at: { ...at, rev } }]);
		const first = await opened(0);
		admit(first, "c1");
		expect(sentOn(first)).toEqual([hello(3)]);

		rev = 9;
		first.closeWith(1006);
		expect(room.client()).toBeUndefined();
		await expect.poll(() => room.state()).toEqual({ status: "connecting" });
		room.send({ v: 1, t: "pointer", at, x: 1, y: 1 });
		room.send({ v: 1, t: "edit", at, changes: [{ from: 0, to: 0, insert: "a" }], says: "Typed" });

		const second = await opened(1);
		expect(calls).toHaveLength(2);
		expect(second.protocols).toEqual(["loopback.v1", "loopback.ticket.none.pass2"]);
		admit(second, "c2");
		expect(room.client()).toBe("c2");
		expect(room.state()).toEqual({ status: "open" });
		// Said once the room admitted it, with the revision its document is at now; what was sent
		// while it was away went nowhere.
		expect(sentOn(second)).toEqual([hello(9)]);
		expect(sentOn(first)).toEqual([hello(3)]);
		room.close();
	});

	it("reconnects onto new code when the room closes with 1012", async () => {
		FakeSocket.opened.length = 0;
		const { calls, fetch } = roomServer();
		const room = join(fetch);
		const first = await opened(0);
		admit(first, "c1");
		first.closeWith(1012);
		const second = await opened(1);
		expect(calls).toHaveLength(2);
		admit(second, "c2");
		expect(sentOn(second)).toEqual([hello(3)]);
		expect(room.client()).toBe("c2");
		room.close();
	});

	it("after a 4001, reconnects only through a fresh pass, and waits as long as a refused one asks", async () => {
		FakeSocket.opened.length = 0;
		// The second pass is refused for two seconds, longer than any backoff it would wait otherwise.
		const { asked, fetch } = roomServer([undefined, refusal(503, "core.starting", 2)]);
		const room = join(fetch);
		const first = await opened(0);
		admit(first, "c1");
		first.closeWith(4001);
		await expect.poll(() => asked).toHaveLength(2);
		expect(FakeSocket.opened).toHaveLength(1);

		const second = await opened(1);
		expect(asked).toHaveLength(3);
		expect(second.protocols).toEqual(["loopback.v1", "loopback.ticket.none.pass2"]);
		expect((asked[2] ?? 0) - (asked[1] ?? 0)).toBeGreaterThanOrEqual(1950);
		admit(second, "c2");
		expect(sentOn(second)).toEqual([hello(3)]);
		room.close();
	}, 10_000);

	it.each([
		[401, "auth.unauthorized"],
		[429, "rate_limited"],
	])(
		"after a 4001, asks for a fresh pass again once one is refused with %i, never sooner than it asks",
		async (status, code) => {
			FakeSocket.opened.length = 0;
			const { asked, fetch } = roomServer([undefined, refusal(status, code, 2)]);
			const room = join(fetch);
			const first = await opened(0);
			admit(first, "c1");
			first.closeWith(4001);
			await expect.poll(() => asked).toHaveLength(2);
			expect(room.state()).toEqual({ status: "connecting" });

			const second = await opened(1);
			expect(asked).toHaveLength(3);
			expect(second.protocols).toEqual(["loopback.v1", "loopback.ticket.none.pass2"]);
			expect((asked[2] ?? 0) - (asked[1] ?? 0)).toBeGreaterThanOrEqual(1950);
			admit(second, "c2");
			expect(room.state()).toEqual({ status: "open" });
			room.close();
		},
		10_000,
	);

	it("ends once six passes in a row are refused with 401, as no fresh credential will do", async () => {
		vi.useFakeTimers();
		onTestFinished(() => void vi.useRealTimers());
		FakeSocket.opened.length = 0;

		const { asked, fetch } = roomServer(
			Array.from({ length: 20 }, () => refusal(401, "auth.unauthorized")),
		);

		const room = join(fetch);
		await vi.advanceTimersByTimeAsync(5000);
		expect(room.state()).toEqual({ status: "connecting" });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(room.state()).toMatchObject({
			status: "ended",
			reason: "refused",
			error: { status: 401, code: "auth.unauthorized" },
		});
		expect(asked).toHaveLength(6);
	});

	it("reconnects with a fresh pass when the room closes with 1001, as it goes away", async () => {
		FakeSocket.opened.length = 0;
		const { calls, fetch } = roomServer();
		const room = join(fetch);
		const first = await opened(0);
		admit(first, "c1");
		first.closeWith(1001);
		await expect.poll(() => room.state()).toEqual({ status: "connecting" });
		const second = await opened(1);
		expect(calls).toHaveLength(2);
		admit(second, "c2");
		expect(room.state()).toEqual({ status: "open" });
		expect(sentOn(second)).toEqual([hello(3)]);
		room.close();
	});

	it.each([
		[403, "reply.not_a_person", "the credential isn't the person's"],
		[404, "not_found", "no thread: the person may no longer see it"],
		[409, "ask.closed", "a closed thread: it has no room"],
		[410, "gone", "a room that's gone"],
		[422, "reply.invalid", "a ticket no wait would make valid"],
	])(
		"ends, asking for no more passes, once one is refused with %i %s, for %s",
		async (status, code) => {
			FakeSocket.opened.length = 0;
			const { asked, fetch } = roomServer([undefined, refusal(status, code)]);
			const room = join(fetch);
			const states: Array<string> = [];
			room.onState((state) => states.push(state.status));
			const first = await opened(0);
			admit(first, "c1");
			first.closeWith(4001);
			await expect.poll(() => room.state().status).toBe("ended");
			const state = room.state();

			expect(state).toMatchObject({ status: "ended", reason: "refused", error: { status, code } });

			expect(state.status === "ended" && state.reason === "refused" && state.error).toBeInstanceOf(
				ApiError,
			);

			expect(states).toEqual(["open", "connecting", "ended"]);
			expect(room.client()).toBeUndefined();
			await pastAReconnect();
			expect(asked).toHaveLength(2);
			expect(FakeSocket.opened).toHaveLength(1);
		},
	);

	it("ends when the room closes with 1000, as its thread has closed, and doesn't reconnect", async () => {
		FakeSocket.opened.length = 0;
		const { asked, fetch } = roomServer();
		const room = join(fetch);
		const first = await opened(0);
		admit(first, "c1");
		first.closeWith(1000);
		await expect.poll(() => room.state()).toEqual({ status: "ended", reason: "finished" });
		await pastAReconnect();
		expect(asked).toHaveLength(1);
		expect(FakeSocket.opened).toHaveLength(1);
	});

	it("closes its socket when closed, hears nothing more, and doesn't reconnect", async () => {
		FakeSocket.opened.length = 0;
		const { asked, fetch } = roomServer();
		const room = join(fetch);
		const pointers: Array<ServerFrame> = [];
		room.on("pointer", (frame) => pointers.push(frame));
		const first = await opened(0);
		admit(first, "c1");
		room.close();
		expect(room.state()).toEqual({ status: "ended", reason: "closed" });
		await expect.poll(() => first.closed).toBe(true);
		first.receive({ v: 1, t: "pointer", at, x: 1, y: 1, by: "bo", client: "c9" });
		first.closeWith(1006);
		room.send({ v: 1, t: "pointer", at, x: 1, y: 1 });
		await pastAReconnect();
		expect(pointers).toEqual([]);
		expect(sentOn(first)).toEqual([hello(3)]);
		expect(asked).toHaveLength(1);
		expect(FakeSocket.opened).toHaveLength(1);
		expect(room.state()).toEqual({ status: "ended", reason: "closed" });
	});
});

/**
 * What the platform is given to report from now, as a page's `reportError` takes an uncaught error.
 */
const reporting = () => {
	const reported: Array<string> = [];

	vi.stubGlobal("reportError", (error: Error) => {
		reported.push(error.message);
	});

	return reported;
};

describe("a thread's room, with a caller's function that throws", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reconnects after a drop though a watcher throws as it moves, and hands a frame to every listener though one throws", async () => {
		FakeSocket.opened.length = 0;
		const reported = reporting();
		const { asked, fetch } = roomServer();
		const room = join(fetch);
		const pointers: Array<ServerFrame> = [];

		room.onState((state) => {
			if (state.status === "connecting") {
				throw new Error("watcher bug");
			}
		});

		room.on("pointer", () => {
			throw new Error("listener bug");
		});

		room.on("pointer", (frame) => pointers.push(frame));
		const first = await opened(0);
		admit(first, "c1");
		first.receive({ v: 1, t: "pointer", at, x: 1, y: 1, by: "bo", client: "c9" });
		expect(pointers).toHaveLength(1);

		first.closeWith(1006);
		const second = await opened(1);
		expect(asked).toHaveLength(2);
		admit(second, "c2");
		expect(room.state()).toEqual({ status: "open" });
		expect(sentOn(second)).toEqual([hello(3)]);
		expect(reported).toEqual(["listener bug", "watcher bug"]);
		room.close();
	});

	it("is admitted though the caller's `revs` throws, saying a hello that names no document, and reports the throw", async () => {
		FakeSocket.opened.length = 0;
		const reported = reporting();
		const { fetch } = roomServer();
		let asked = 0;

		const room = join(fetch, () => {
			asked += 1;

			if (asked === 1) {
				throw new Error("revs bug");
			}

			return [{ at }];
		});

		const heard: Array<ServerFrame> = [];
		room.on("admitted", (frame) => heard.push(frame));
		const first = await opened(0);
		admit(first, "c1", [sam, bo]);

		expect(room.state()).toEqual({ status: "open" });
		expect(sentOn(first)).toEqual([hello()]);
		expect(heard.map((frame) => frame.t)).toEqual(["admitted"]);
		expect(room.peers()).toEqual([sam, bo]);
		expect(reported).toEqual(["revs bug"]);
		room.close();
	});

	it("closes its socket and connects no more when closed, though a watcher throws as it ends", async () => {
		FakeSocket.opened.length = 0;
		const reported = reporting();
		const { asked, fetch } = roomServer();
		const room = join(fetch);

		room.onState((state) => {
			if (state.status === "ended") {
				throw new Error("watcher bug");
			}
		});

		const first = await opened(0);
		admit(first, "c1");
		room.close();
		expect(room.state()).toEqual({ status: "ended", reason: "closed" });
		expect(room.client()).toBeUndefined();
		await expect.poll(() => first.closed).toBe(true);
		first.closeWith(1006);
		await pastAReconnect();
		expect(asked).toHaveLength(1);
		expect(FakeSocket.opened).toHaveLength(1);
		expect(reported).toEqual(["watcher bug"]);
	});
});
