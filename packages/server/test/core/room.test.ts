import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Peer, ServerFrame } from "@loopbacktools/contract/room";
import { ADMIT_HEADER } from "../../src/core/domain/room.ts";
import { holdRoomSocket, releaseRoomSocket } from "./room-clock.ts";
import { admit, AT, freshRoom, HZ, open, settled } from "./room-helpers.ts";

/**
 * A room relays its peers' pointers and selections and keeps who is in it from its sockets alone.
 * Each socket here is opened as the room's parent will open one: a request with the admit header
 * and an upgrade, through the room's stub.
 */

const peersOf = (frame: ServerFrame): ReadonlyArray<Peer> =>
	frame.t === "peers" || frame.t === "admitted" ? frame.peers : [];

const hearsPeers = (count: number) => (frame: ServerFrame) =>
	frame.t === "peers" && frame.peers.length === count;

describe("a room's admission", () => {
	it("tells an admitted socket who it is, and who is there", async () => {
		const a = await open(freshRoom(), admit("ann", false));

		expect(a.admitted.you).toBe("ann");
		expect(a.admitted.client).toMatch(/\S/);
		expect(a.admitted.peers).toEqual([
			{
				id: "ann",
				name: "ANN",
				kind: "person",
				tone: 0,
				canEdit: false,
				clients: [a.admitted.client],
			},
		]);
		expect(a.frames[0]?.t).toBe("admitted");
	});

	it("tells an admitted socket the rate its pointers and selections are held to, as its admit says", async () => {
		const room = freshRoom();

		expect((await open(room, admit("ann"))).admitted.hz).toBe(HZ);
		expect((await open(room, admit("bob", true, 20))).admitted.hz).toBe(20);
	});

	it("gives a second person the next tone, and tells the first", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		expect(peersOf(b.admitted).map((peer) => [peer.id, peer.tone])).toEqual([
			["ann", 0],
			["bob", 1],
		]);

		const told = await a.heard(hearsPeers(2));
		expect(peersOf(told).map((peer) => [peer.id, peer.tone])).toEqual([
			["ann", 0],
			["bob", 1],
		]);
	});

	it("gives someone who comes in once another has left the lowest tone no one holds", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		await open(room, admit("cy"));

		b.socket.close(1000, "bye");
		await a.heard(
			(frame) =>
				frame.t === "peers" &&
				frame.peers.length === 2 &&
				frame.peers.every((peer) => peer.id !== "bob"),
		);
		const d = await open(room, admit("dee"));

		expect(peersOf(d.admitted).map((peer) => [peer.id, peer.tone])).toEqual([
			["ann", 0],
			["dee", 1],
			["cy", 2],
		]);
	});

	it("keeps one peer, with two clients, for a person's two sockets", async () => {
		const room = freshRoom();
		const a1 = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const a2 = await open(room, admit("ann"));

		const ann = peersOf(a2.admitted).find((peer) => peer.id === "ann");
		expect(peersOf(a2.admitted)).toHaveLength(2);
		expect(ann?.tone).toBe(0);
		expect(ann?.clients).toEqual([a1.admitted.client, a2.admitted.client].toSorted());
		expect(a2.admitted.client).not.toBe(a1.admitted.client);

		const told = await b.heard((frame) =>
			peersOf(frame).some((peer) => peer.id === "ann" && peer.clients.length === 2),
		);

		expect(peersOf(told).find((peer) => peer.id === "bob")?.tone).toBe(1);
	});

	it("lists peers by tone and then by id, as several hold one tone once the palette's eight are taken", async () => {
		const room = freshRoom();

		for (const id of ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"]) {
			// oxlint-disable-next-line no-await-in-loop -- each is admitted before the next, so each takes the next tone
			await open(room, admit(id));
		}

		// Admitted in an order that is neither theirs by id nor its reverse.
		await open(room, admit("q"));
		await open(room, admit("a"));
		const last = await open(room, admit("z"));

		expect(peersOf(last.admitted).map((peer) => `${peer.id}:${peer.tone}`)).toEqual([
			"a:0",
			"p0:0",
			"q:0",
			"z:0",
			"p1:1",
			"p2:2",
			"p3:3",
			"p4:4",
			"p5:5",
			"p6:6",
			"p7:7",
		]);
	});

	it("answers 403 without the admit header, and 426 without an upgrade", async () => {
		const room = freshRoom();

		expect((await room.fetch("https://room/", { headers: { Upgrade: "websocket" } })).status).toBe(
			403,
		);
		expect(
			(
				await room.fetch("https://room/", {
					headers: { [ADMIT_HEADER]: JSON.stringify(admit("ann")) },
				})
			).status,
		).toBe(426);
	});
});

describe("a room's relay", () => {
	it("relays a pointer to the others, and not to its sender", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, x: 3, y: 4, saying: "hi" }));

		const heard = await b.heard((frame) => frame.t === "pointer");
		expect(heard).toEqual({
			v: 1,
			t: "pointer",
			at: AT,
			x: 3,
			y: 4,
			saying: "hi",
			by: "ann",
			client: a.admitted.client,
		});

		await settled(a);
		expect(a.frames.some((frame) => frame.t === "pointer")).toBe(false);
	});

	it("relays a selection the same way", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(
			JSON.stringify({ v: 1, t: "select", at: AT, targets: [{ kind: "box", id: "x" }], caret: 2 }),
		);

		expect(await b.heard((frame) => frame.t === "select")).toEqual({
			v: 1,
			t: "select",
			at: AT,
			targets: [{ kind: "box", id: "x" }],
			caret: 2,
			by: "ann",
			client: a.admitted.client,
		});

		await settled(a);
		expect(a.frames.some((frame) => frame.t === "select")).toBe(false);
	});

	it("relays what a pointer is over and whether it drags, as sent", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const over = { target: { kind: "arrow", from: "a", to: "b", nth: 1 }, x: 0.25, y: 0.75 };
		const dragging = { v: 1, t: "pointer", at: AT, x: 3, y: 4, over, dragging: true };
		const dropped = { ...dragging, x: 5, dragging: false };

		a.socket.send(JSON.stringify(dragging));
		a.socket.send(JSON.stringify(dropped));
		await settled(a);
		await settled(b);

		expect(b.frames.filter((frame) => frame.t === "pointer")).toEqual([
			{ ...dragging, by: "ann", client: a.admitted.client },
			{ ...dropped, by: "ann", client: a.admitted.client },
		]);
	});

	it("relays a selection with no caret with none", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(
			JSON.stringify({ v: 1, t: "select", at: AT, targets: [{ kind: "box", id: "x" }] }),
		);

		expect(await b.heard((frame) => frame.t === "select")).toEqual({
			v: 1,
			t: "select",
			at: AT,
			targets: [{ kind: "box", id: "x" }],
			by: "ann",
			client: a.admitted.client,
		});
	});

	it("refuses a binary message as invalid, though it holds a pointer, and relays it to no one", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(
			new TextEncoder().encode(JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 2 })),
		);

		expect(await a.heard((frame) => frame.t === "refused")).toEqual({
			v: 1,
			t: "refused",
			reason: "invalid",
		});
		await settled(b);
		expect(b.frames.some((frame) => frame.t === "pointer")).toBe(false);
	});

	it("relays a pointer that has gone", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, gone: true }));

		expect(await b.heard((frame) => frame.t === "pointer")).toEqual({
			v: 1,
			t: "pointer",
			at: AT,
			gone: true,
			by: "ann",
			client: a.admitted.client,
		});
	});

	it("carries nothing a client added beyond the frame's own fields", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(
			JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 2, by: "bob", extra: "smuggled" }),
		);

		const heard = await b.heard((frame) => frame.t === "pointer");
		expect(heard).toEqual({
			v: 1,
			t: "pointer",
			at: AT,
			x: 1,
			y: 2,
			by: "ann",
			client: a.admitted.client,
		});
	});

	it("refuses a saying of 141 characters, and relays nothing", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(
			JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 2, saying: "x".repeat(141) }),
		);

		expect(await a.heard((frame) => frame.t === "refused")).toEqual({
			v: 1,
			t: "refused",
			reason: "invalid",
		});

		await settled(a);
		await settled(b);
		expect(b.frames.some((frame) => frame.t === "pointer")).toBe(false);
	});
});

/** The code a socket's Close is answered with, or that none came within a second of listening. */
const answered = (socket: WebSocket) =>
	Promise.race([
		new Promise<number>((resolve) => {
			socket.addEventListener("close", (event) => resolve(event.code));
		}),
		new Promise<"unanswered">((resolve) => {
			setTimeout(() => resolve("unanswered"), 1000);
		}),
	]);

describe("a room as its sockets close", () => {
	it("tells the others when a person's only socket closes", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.close(1000, "bye");

		const told = await b.heard((frame) => frame.t === "peers" && frame.peers.length === 1);
		expect(peersOf(told).map((peer) => peer.id)).toEqual(["bob"]);
	});

	it("keeps a person with one client when one of two tabs closes", async () => {
		const room = freshRoom();
		const a1 = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const a2 = await open(room, admit("ann"));
		await b.heard((frame) => peersOf(frame).some((peer) => peer.clients.length === 2));

		a2.socket.close(1000, "bye");

		const told = await b.heard((frame) =>
			peersOf(frame).some((peer) => peer.id === "ann" && peer.clients.length === 1),
		);

		expect(peersOf(told)).toHaveLength(2);
		expect(peersOf(told).find((peer) => peer.id === "ann")?.clients).toEqual([a1.admitted.client]);
	});

	it("answers a client that closes its socket with no code with a Close of 1000, and one that closes with 4000 with 4000", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const ann = answered(a.socket);
		const bob = answered(b.socket);

		// A Close with no code arrives as 1005, which no endpoint may send back.
		a.socket.close();
		b.socket.close(4000, "The client's own.");

		expect(await ann).toBe(1000);
		expect(await bob).toBe(4000);
	});

	it("stores no peer or presence, only its documents and agents", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 2 }));
		await b.heard((frame) => frame.t === "pointer");
		a.socket.close(1000, "bye");
		await b.heard((frame) => frame.t === "peers" && frame.peers.length === 1);

		const tables = await runInDurableObject(room, (_instance, state) => {
			const names = state.storage.sql
				.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
				.toArray()
				.map((row) => row.name)
				.filter((name) => !/^(_cf_|sqlite_)/.test(name));

			return names.map((name) => ({
				name,
				rows: state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`).one().n,
			}));
		});

		expect(tables.toSorted((x, y) => x.name.localeCompare(y.name))).toEqual([
			{ name: "agents", rows: 0 },
			{ name: "documents", rows: 0 },
			{ name: "frozen", rows: 0 },
			{ name: "updates", rows: 0 },
		]);
	});
});

/** When a socket closes: with what code, and why. */
const closingWhy = (socket: WebSocket) =>
	new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
		socket.addEventListener("close", (event) =>
			resolve({ code: event.code, reason: event.reason }),
		);
	});

const pointerAt = (x: number) => JSON.stringify({ v: 1, t: "pointer", at: AT, x, y: 0 });

const selecting = (id: string) =>
	JSON.stringify({ v: 1, t: "select", at: AT, targets: [{ kind: "box", id }] });

const relayed = (frames: ReadonlyArray<ServerFrame>, t: "pointer" | "select") =>
	frames.filter((frame) => frame.t === t);

describe("a room's frame rate", () => {
	it("relays a second's worth of a socket's pointers at once and drops the rest, while its selections still relay, and relays its pointers again once they refill", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		const sentAt = Date.now();

		for (let x = 0; x < 2 * HZ; x += 1) {
			a.socket.send(pointerAt(x));
		}

		for (let nth = 0; nth < HZ; nth += 1) {
			a.socket.send(selecting(`box-${nth}`));
		}

		await settled(a);
		await settled(b);
		const elapsedMs = Date.now() - sentAt;

		const burst = relayed(b.frames, "pointer").map((frame) =>
			frame.t === "pointer" && "x" in frame ? frame.x : -1,
		);

		// A second's worth at once, and no more than the bucket refilled while they came: HZ tokens a
		// second, by wall clock.
		expect(burst.slice(0, HZ)).toEqual(Array.from({ length: HZ }, (_each, x) => x));
		expect(burst.length).toBeLessThanOrEqual(HZ + Math.ceil((elapsedMs * HZ) / 1000) + 1);
		expect(relayed(b.frames, "select")).toHaveLength(HZ);

		// Three tenths of a second refill three pointers' worth at 10 a second.
		await new Promise((resolve) => {
			setTimeout(resolve, 300);
		});
		a.frames.length = 0;
		b.frames.length = 0;
		a.socket.send(pointerAt(100));
		a.socket.send(pointerAt(101));
		await settled(a);
		await settled(b);

		expect(
			relayed(b.frames, "pointer").map((frame) =>
				frame.t === "pointer" && "x" in frame ? frame.x : -1,
			),
		).toEqual([100, 101]);
	});

	it("relays a pointer that has gone though its socket's pointers ran out, so no dead pointer stays drawn", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		const sentAt = Date.now();

		for (let x = 0; x < 2 * HZ; x += 1) {
			a.socket.send(pointerAt(x));
		}

		a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, gone: true }));
		await settled(a);
		await settled(b);
		const elapsedMs = Date.now() - sentAt;

		expect(relayed(b.frames, "pointer").length).toBeLessThanOrEqual(
			HZ + Math.ceil((elapsedMs * HZ) / 1000) + 2,
		);
		expect(relayed(b.frames, "pointer").at(-1)).toEqual({
			v: 1,
			t: "pointer",
			at: AT,
			gone: true,
			by: "ann",
			client: a.admitted.client,
		});
	});

	/**
	 * The rate the flooding socket is admitted at: low, so its flood, four times that and one more,
	 * goes out within the room's one-second window on a slow machine too, as Free's rate didn't on two
	 * CPUs.
	 */
	const FLOODING_HZ = 2;

	it("counts a pointer that has gone toward closing a socket that floods", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann", true, FLOODING_HZ));
		const why = closingWhy(a.socket);

		for (let nth = 0; nth <= 4 * FLOODING_HZ; nth += 1) {
			a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, gone: true }));
		}

		expect(await why).toEqual({ code: 1008, reason: "This socket sent too many frames." });
	});

	it("answers every hello of a burst past its rate, as a hello takes no token, and closes with 1008 a socket whose hellos in one second come to more than four times its rate", async () => {
		const room = freshRoom();
		await room.open([{ version: AT.version, block: AT.block, source: "a --> b" }]);
		// Someone who may only see the thread: each hello ahead of the room draws the whole source.
		const a = await open(room, admit("ann", false));
		const why = closingWhy(a.socket);
		const ahead = JSON.stringify({ v: 1, t: "hello", docs: [{ at: { ...AT, rev: 5 } }] });
		const sources = () => a.frames.filter((frame) => frame.t === "source").length;

		// Its hellos are counted as of one moment, held, so all of them fall in one second's window,
		// however long the waits between the batches take on a busy machine.
		holdRoomSocket(a.admitted.client, Date.now());

		try {
			// One hello after admission catches the socket up, as it always did.
			a.socket.send(ahead);
			await expect.poll(sources).toBe(1);

			// More than a second's worth are each answered: a hello has no bucket, and a canvas may resync.
			for (let nth = 1; nth < 2 * HZ; nth += 1) {
				a.socket.send(ahead);
			}

			await expect.poll(sources).toBe(2 * HZ);

			for (let nth = 2 * HZ; nth <= 4 * HZ; nth += 1) {
				a.socket.send(ahead);
			}

			expect(await why).toEqual({ code: 1008, reason: "This socket sent too many frames." });
			expect(sources()).toBe(4 * HZ);
		} finally {
			releaseRoomSocket(a.admitted.client);
		}
	});

	it(
		"applies 200 edits sent back to back after its pointers ran out, and keeps the socket open",
		{ timeout: 30_000 },
		async () => {
			const room = freshRoom();
			await room.open([{ version: AT.version, block: AT.block, source: "" }]);
			const a = await open(room, admit("ann"));
			const b = await open(room, admit("bob"));
			let closed = false;
			void closingWhy(a.socket).then(() => {
				closed = true;
			});

			for (let x = 0; x < 2 * HZ; x += 1) {
				a.socket.send(pointerAt(x));
			}

			for (let rev = 0; rev < 200; rev += 1) {
				a.socket.send(
					JSON.stringify({
						v: 1,
						t: "edit",
						at: { ...AT, rev },
						changes: [{ from: rev, to: rev, insert: "x" }],
						says: "typed",
					}),
				);
			}

			await b.heard((frame) => frame.t === "edited" && frame.at.rev === 200, 15_000);
			await settled(a);

			expect(await room.documents()).toEqual([
				{ version: AT.version, block: AT.block, rev: 200, source: "x".repeat(200) },
			]);
			expect(closed).toBe(false);
		},
	);

	it("closes with 1008 a socket whose pointers and selections in one second come to more than four times its rate, and no other", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const why = closingWhy(a.socket);
		let bClosed = false;
		void closingWhy(b.socket).then(() => {
			bClosed = true;
		});

		for (let nth = 0; nth < 2 * HZ; nth += 1) {
			a.socket.send(pointerAt(nth));
			a.socket.send(selecting(`box-${nth}`));
		}

		a.socket.send(pointerAt(4 * HZ));

		expect(await why).toEqual({ code: 1008, reason: "This socket sent too many frames." });
		await b.heard((frame) => frame.t === "peers" && frame.peers.length === 1);
		await settled(b);
		expect(bClosed).toBe(false);
	});
});
